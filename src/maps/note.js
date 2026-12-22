import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { loadConfig } from '../config.js';
import { runWithRetry, saveFailureArtifacts } from '../run-utils.js';
import { NOTE_FIELD, selectExactNoteTextarea } from './maps-ui.js';
import { writeSidecar } from '../storage/sidecar.js';

function isMissingBrowserError(error) {
  return /Executable doesn'?t exist|playwright install|please run the following command/i.test(error?.message || '');
}

export function buildNoteText({ sourceUrl = '', recommendationSummary = '', noteText = '' } = {}) {
  if (noteText) return noteText;
  const lines = [];
  if (sourceUrl) lines.push(`來源：${sourceUrl}`);
  if (recommendationSummary) lines.push(`推薦：${recommendationSummary}`);
  return lines.join('\n');
}

// A distinctive substring used to confirm the note actually persisted on the
// exact place after re-opening. Replaces the old hardcoded 小熊/明太子 check.
export function verificationMarker({ sourceUrl = '', recommendationSummary = '', noteText = '' }) {
  if (sourceUrl) return sourceUrl;
  if (noteText) return noteText.split('\n')[0].slice(0, 20);
  if (recommendationSummary) return recommendationSummary.slice(0, 12);
  return '';
}

// A sidecar record means the note text survived, but it is written for two
// very different reasons. Exact targeting not being provably safe is the
// design working — the note stayed local instead of landing on a sibling
// place. A crashed browser is not that. actionFailed only reads `ok`, so
// unless the crash says so there, the CLI exits 0 and MCP reports no error.
export function sidecarOutcome({ reason, sidecarFile, crashed = false } = {}) {
  return {
    ok: !crashed,
    noteStatus: crashed ? 'sidecar_after_error' : 'sidecar',
    reason,
    sidecarFile,
  };
}

// Decide what to do with the note field's current content BEFORE typing.
// Ctrl+A + type replaces the whole field, so a non-empty existing note is
// only overwritten when the caller explicitly opts in; previousText is always
// surfaced so the change can be undone.
export function planNoteWrite({ existingText = '', overwrite = false } = {}) {
  const previousText = existingText || '';
  if (previousText && !overwrite) return { action: 'preserve', previousText };
  return { action: 'write', previousText };
}

// The textarea may re-wrap whitespace, so compare with both sides normalized —
// a raw includes() false-negative writes a duplicate sidecar for a note that
// actually attached.
export function noteVerified(value, marker) {
  if (!marker) return false;
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  return norm(value).includes(norm(marker));
}

// A clear is confirmed only by reading the exact place's note field back empty.
// Not finding that field is not evidence: the list may not have loaded, and the
// best-ranked textarea may belong to a sibling place whose note must never be
// reported as this place's.
export function clearOutcome(verifySel) {
  const best = verifySel?.best;
  if (!best?.accepted) return { cleared: false, verifiedText: null };
  const verifiedText = best.value || '';
  return { cleared: verifiedText === '', verifiedText };
}

// Targets may be selector strings or Locator objects. Returns a target only
// when its click actually succeeded — a swallowed click error must not let the
// caller proceed against a panel that never opened.
async function clickFirstVisible(page, targets, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const target of targets) {
      const loc = typeof target === 'string' ? page.locator(target).first() : target;
      if (await loc.isVisible({ timeout: 400 }).catch(() => false)) {
        const clicked = await loc.click({ force: true, timeout: 5000 }).then(() => true).catch(() => false);
        if (clicked) return typeof target === 'string' ? target : 'exact-locator';
      }
    }
    await page.waitForTimeout(300);
  }
  return null;
}

// Google Maps shows place notes (附註) inside the SAVED-LIST view, not on a bare
// /maps/place detail page. Open Maps in zh-TW, open the Saved panel, then the
// target list — every saved place then renders its own 附註 textarea.
export async function openSavedList(page, listName) {
  await runWithRetry(() => page.goto('https://www.google.com/maps?hl=zh-TW', { waitUntil: 'domcontentloaded', timeout: 60000 }), { retries: 1 });
  await page.waitForTimeout(1200);
  await clickFirstVisible(page, [
    'button[aria-label="已儲存"]',
    'button[aria-label*="已儲存"]',
    'button:has-text("已儲存")',
    'button[aria-label*="Saved"]',
    'button:has-text("Saved")',
  ], 10000);
  await page.waitForTimeout(1500);
  // Exact-text locators first: has-text() is a substring match, so 「彰化」
  // would also open 「彰化市」 and the note could land in the wrong list.
  // Locator objects also survive quotes in listName that break selector
  // strings. Substring selectors remain only as a last-resort fallback.
  await clickFirstVisible(page, [
    page.getByRole('button', { name: listName, exact: true }).first(),
    page.getByRole('link', { name: listName, exact: true }).first(),
    page.getByText(listName, { exact: true }).first(),
    `button:has-text("${listName}")`,
    `a:has-text("${listName}")`,
    `div[role="button"]:has-text("${listName}")`,
    `text=${listName}`,
  ], 10000);
  // Attached, not visible: the field of a place without a note stays hidden.
  await page.locator(NOTE_FIELD).first().waitFor({ state: 'attached', timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
}

// Load the whole list. Google adds cards only when the list's own scroll box
// reaches its end, so anything less leaves a place past the first 20 missing
// and lets a name look unique when another branch is further down.
async function loadWholeList(page) {
  const fields = page.locator(NOTE_FIELD);
  let count = await fields.count();
  while (count > 0) {
    await fields.last().evaluate((field) => {
      let box = field.parentElement;
      while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      if (box) box.scrollTop = box.scrollHeight;
    });
    const before = count;
    // The slowest load seen on a 164-place list took 1.8 s.
    const deadline = Date.now() + 4000;
    while (count === before && Date.now() < deadline) {
      await page.waitForTimeout(100);
      count = await fields.count();
    }
    if (count === before) return;
  }
}

// Surface the exact place's note textarea whether it is already open (has a
// note) or hidden behind its card's 新增附註 button (no note yet).
async function openPlaceNoteField(page, criteria) {
  await loadWholeList(page);
  const sel = await selectExactNoteTextarea(page, criteria);
  if (!sel.best?.accepted || sel.best.visible) return sel;
  const field = page.locator(NOTE_FIELD).nth(sel.best.i);
  await field.evaluate((el) => {
    // Four levels up is still this card; the next one is the whole list.
    for (let p = el, d = 0; p && d < 5; d++, p = p.parentElement) {
      const button = [...p.querySelectorAll('button')].find((b) => /附註/.test(`${b.getAttribute('aria-label') || ''} ${b.innerText}`));
      if (button) { button.scrollIntoView({ block: 'center' }); button.click(); return; }
    }
  });
  const opened = await field.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
  if (!opened) return { ...sel, best: { ...sel.best, accepted: false } };
  return selectExactNoteTextarea(page, criteria);
}

function noTargetReason(sel, { expectedName, targetList }) {
  return sel.ambiguous
    ? `several places in list "${targetList}" match "${expectedName}"; pass the exact name Maps shows`
    : `exact-place note field not found in list "${targetList}"`;
}

export async function attachNote(payload = {}, { config = loadConfig(), mode = 'safeAttachOrSidecar' } = {}) {
  const {
    expectedName,
    expectedAddress = '',
    listName,
    sourceUrl = '',
    recommendationSummary = '',
    noteText: noteOverride = '',
    negativeNames = [],
    threshold = 8,
    overwrite = false,
  } = payload;

  if (!config.profile) throw new Error('GOOGLE_MAPS_PROFILE not set');
  if (!expectedName) throw new Error('attachNote requires expectedName');
  if (!listName) throw new Error('attachNote requires listName (the place is opened via that saved list)');

  const noteText = buildNoteText({ sourceUrl, recommendationSummary, noteText: noteOverride });
  if (!noteText) throw new Error('attachNote requires sourceUrl, recommendationSummary, or noteText');

  const marker = verificationMarker({ sourceUrl, recommendationSummary, noteText });
  const criteria = { expectedName, expectedAddress, targetList: listName, negativeNames, threshold };

  const fallback = async (reason, extra = {}, { crashed = false } = {}) => {
    if (mode === 'safeAttachOrSidecar') {
      const { file } = await writeSidecar({
        sourceUrl,
        placeName: expectedName,
        address: expectedAddress,
        targetList: listName,
        recommendationSummary,
        noteText,
        status: 'sidecar',
        reason,
      }, { config });
      return { ...sidecarOutcome({ reason, sidecarFile: file, crashed }), ...extra };
    }
    return { ok: false, noteStatus: 'refused', reason, ...extra };
  };

  let context;
  try {
    context = await chromium.launchPersistentContext(config.profile, {
      headless: config.headless,
      viewport: { width: 1400, height: 1100 },
      locale: 'zh-TW',
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--lang=zh-TW', '--window-size=1400,1100'],
    });
  } catch (error) {
    if (isMissingBrowserError(error)) {
      throw new Error(`Playwright Chromium is not installed. Run: npx playwright install chromium\n(${error.message})`);
    }
    throw error;
  }

  let page = null;
  try {
    for (const p of context.pages()) await p.close().catch(() => {});
    page = await context.newPage();
    page.setDefaultTimeout(15000);

    await openSavedList(page, listName);
    const sel = await openPlaceNoteField(page, criteria);
    if (!sel.best?.accepted) {
      return await fallback(noTargetReason(sel, criteria), {
        ranked: (sel.ranked || []).slice(0, 3).map((r) => ({ i: r.i, score: r.score })),
      });
    }

    const plan = planNoteWrite({ existingText: sel.best.value, overwrite });
    if (plan.action === 'preserve') {
      return await fallback('existing note present (pass overwrite=true to replace it)', {
        previousText: plan.previousText,
      });
    }

    const textarea = page.locator(NOTE_FIELD).nth(sel.best.i);
    await textarea.click({ force: true });
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.type(noteText);
    await page.keyboard.press('Tab');
    await page.waitForTimeout(2500);

    // Re-open the list and verify the note persisted on the exact-place textarea.
    await openSavedList(page, listName);
    const verify = await openPlaceNoteField(page, criteria);
    const success = Boolean(verify.best?.accepted && noteVerified(verify.best.value, marker));
    if (!success) {
      return await fallback('note not verified on exact place after write', {
        selectedScore: sel.best.score,
        verifyScore: verify.best?.score ?? null,
        previousText: plan.previousText,
      });
    }

    return {
      ok: true,
      noteStatus: 'attached',
      exactPlaceConfirmed: true,
      selectedTextareaScore: sel.best.score,
      verifiedText: verify.best.value,
      previousText: plan.previousText,
      listName,
      url: page.url(),
    };
  } catch (error) {
    await saveFailureArtifacts(page, { label: 'attach-note', dir: config.failureDir, error });
    return await fallback(`exception: ${error.message}`, {}, { crashed: true });
  } finally {
    await context.close();
  }
}

// Clear the note on the EXACT saved place (same saved-list targeting + nearest-
// ancestor safety guard as attachNote). Returns the previous text so the caller
// can undo. Never clears a sibling place's note.
export async function clearNote(payload = {}, { config = loadConfig() } = {}) {
  const { expectedName, expectedAddress = '', listName, negativeNames = [], threshold = 8 } = payload;
  if (!config.profile) throw new Error('GOOGLE_MAPS_PROFILE not set');
  if (!expectedName) throw new Error('clearNote requires expectedName');
  if (!listName) throw new Error('clearNote requires listName (the place is opened via that saved list)');

  const criteria = { expectedName, expectedAddress, targetList: listName, negativeNames, threshold };

  let context;
  try {
    context = await chromium.launchPersistentContext(config.profile, {
      headless: config.headless,
      viewport: { width: 1400, height: 1100 },
      locale: 'zh-TW',
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--lang=zh-TW', '--window-size=1400,1100'],
    });
  } catch (error) {
    if (isMissingBrowserError(error)) {
      throw new Error(`Playwright Chromium is not installed. Run: npx playwright install chromium\n(${error.message})`);
    }
    throw error;
  }

  let page = null;
  try {
    for (const p of context.pages()) await p.close().catch(() => {});
    page = await context.newPage();
    page.setDefaultTimeout(15000);

    await openSavedList(page, listName);
    const sel = await openPlaceNoteField(page, criteria);
    if (!sel.best?.accepted) {
      return { ok: false, noteStatus: 'not_found', reason: noTargetReason(sel, criteria), listName };
    }
    const previousText = sel.best.value || '';
    if (!previousText) {
      return { ok: true, noteStatus: 'already_empty', previousText: '', listName };
    }

    const textarea = page.locator(NOTE_FIELD).nth(sel.best.i);
    await textarea.click({ force: true });
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Tab');
    await page.waitForTimeout(2500);

    // An empty note collapses back to a 新增附註 button; openPlaceNoteField
    // re-opens it, so the exact place's field can be read back empty (the same
    // read-back attachNote uses).
    await openSavedList(page, listName);
    const { cleared, verifiedText } = clearOutcome(await openPlaceNoteField(page, criteria));
    return {
      ok: cleared,
      noteStatus: cleared ? 'cleared' : 'clear_unverified',
      previousText,
      verifiedText,
      listName,
    };
  } catch (error) {
    await saveFailureArtifacts(page, { label: 'clear-note', dir: config.failureDir, error });
    throw error;
  } finally {
    await context.close();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  attachNote({
    expectedName: process.env.EXPECTED_NAME,
    expectedAddress: process.env.EXPECTED_ADDRESS || '',
    listName: process.env.LIST_NAME,
    sourceUrl: process.env.SOURCE_URL || '',
    recommendationSummary: process.env.RECOMMENDATION || '',
    noteText: process.env.NOTE_TEXT || '',
    negativeNames: (process.env.NEGATIVE_NAMES || '').split(',').map((s) => s.trim()).filter(Boolean),
    overwrite: process.env.OVERWRITE_NOTE === '1',
  }, { mode: process.env.NOTE_MODE || 'safeAttachOrSidecar' })
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
