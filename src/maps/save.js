import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { loadConfig } from '../config.js';
import { runWithRetry, saveFailureArtifacts } from '../run-utils.js';
import { waitForBodyIncludes } from './maps-ui.js';
import { appendBenchmark } from '../storage/benchmark.js';

// The left-rail 已儲存 button is on every page and carries the same text, so
// these stay inside the detail panel. Unscoped, a results page passed for a
// place page and its results were never opened.
export const detailActionSelectors = [
  'button[aria-label^="儲存"]',
  'button[aria-label*="儲存"]',
  'button:has-text("儲存")',
  'button:has-text("已儲存")',
  'button[aria-label^="Save"]',
  'button[aria-label*="Save"]',
  'button:has-text("Save")',
  'button:has-text("Saved")',
].map((selector) => `div[role="main"] ${selector}`);

export const resultLinkSelector = 'div[role="feed"] a[href*="/maps/place"]';
const signInControls = ['a:has-text("Sign in")', 'button:has-text("Sign in")', 'a:has-text("登入")', 'button:has-text("登入")'];

// County list names (苗栗, 彰化…) always appear in the place address, so the
// dialog wait must anchor on dialog roles — a free-text or role="button"
// matcher fires before the menu renders and the row click races it.
// The saved-list editor that sits behind the dialog has its own 「新增清單說明」
// field and 「完成」 button, and :has-text matches substrings — so a bare
// button:has-text("新增清單") fires on that page. A run that never opened the
// dialog clicked one and created an empty 「未命名清單」 in the account. Scope
// every create-list anchor to the dialog, and match its text exactly.
export function newListSelectors() {
  return ['div[role="menu"]', 'div[role="dialog"]'].flatMap((root) => [
    `${root} div[role="menuitem"]:text-is("新增清單")`,
    `${root} button:text-is("新增清單")`,
    `${root} div[role="menuitem"]:text-is("New list")`,
    `${root} button:text-is("New list")`,
  ]);
}

// 完成/Done are page chrome too, so the dialog is recognised by its list rows
// or its create-list entry — never by a button the page behind it also has.
export function saveDialogWaitSelectors(listName) {
  return [
    `div[role="menuitemradio"]:has-text("${listName}")`,
    `div[role="menuitemcheckbox"]:has-text("${listName}")`,
    `div[role="checkbox"]:has-text("${listName}")`,
    ...newListSelectors(),
  ];
}

// Right after an unsave, Google can serve the save dialog with a stale
// checked row for a place that is no longer saved (eventual consistency).
// The detail chip (儲存 vs 已儲存) has never been observed stale, so
// "already saved" requires both independent facts to agree; on disagreement
// the caller falls through to click-and-verify, which settles it honestly.
export function listAlreadySavedVerified({ rowChecked, chipAlreadySaved }) {
  return Boolean(rowChecked && chipAlreadySaved);
}

// Selecting a radio row closes the menu immediately, so the row's aria-checked
// read-back goes stale. Selection still has to come from read-back state: the
// row itself while the menu is open, otherwise the 已儲存於「清單」 banner on
// the refreshed detail panel — the bare address (苗栗縣…) or an error dialog
// echoing the typed list name must not count.
export function listSelectionVerified({ rowVisible, ariaChecked, bodyText, listName }) {
  if (rowVisible) return ariaChecked === 'true';
  return bodyText.includes(`已儲存於「${listName}」`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function withMapsLanguage(url) {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('google.') || parsed.hostname === 'maps.app.goo.gl') {
      parsed.searchParams.set('hl', 'zh-TW');
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

async function firstVisible(page, selectors, timeout = 2500) {
  const deadline = Date.now() + timeout;
  for (const selector of selectors) {
    const remaining = Math.max(300, deadline - Date.now());
    const loc = page.locator(selector).first();
    if (await loc.isVisible({ timeout: remaining }).catch(() => false)) return { selector, loc };
  }
  return null;
}

export async function clickFirst(page, selectors, label, timeout = 2500, options = {}) {
  const found = await firstVisible(page, selectors, timeout);
  if (!found) return null;
  await found.loc.click({ timeout: 8000, ...options });
  console.error(`clicked ${label}: ${found.selector}`);
  await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
  return found.selector;
}

export async function getBody(page) {
  return await page.locator('body').innerText({ timeout: 15000 }).catch(() => '');
}

export async function waitForAny(page, selectors, label, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const found = await firstVisible(page, selectors, 700);
    if (found) return found;
    await sleep(250);
  }
  console.error(`timeout waiting for ${label}`);
  return null;
}

// An expired session is bounced to accounts.google.com, where nothing matches
// an a/button reading 登入 — the page IS the sign-in, so the control lookup
// comes back false and the run reads as an ordinary failure. The URL says it
// plainly, and the LINE bot's session-expired reply and admin alert both hang
// off this flag.
export function signInRequired({ url = '', signInControlVisible = false } = {}) {
  return Boolean(signInControlVisible) || /^https:\/\/accounts\.google\.com\//.test(url);
}

async function signInShown(page) {
  const signInControlVisible = await page.locator(signInControls.join(', ')).first().isVisible({ timeout: 2000 }).catch(() => false);
  return signInRequired({ url: page.url(), signInControlVisible });
}

export async function readResults(page) {
  return page.locator(resultLinkSelector).evaluateAll((links) => links.map((a) => ({
    name: a.getAttribute('aria-label') || '',
    text: (a.closest('div[role="article"]') || a).innerText,
    href: a.href,
  })));
}

// The one result that can be the expected place, or null when none or several
// different places can. A sponsored result repeats a place with the same id.
export function pickResult(results, expectedName) {
  const matches = results.filter((r) => r.name.includes(expectedName));
  const exact = matches.filter((r) => r.name === expectedName);
  const pool = exact.length ? exact : matches;
  const ids = new Set(pool.map((r) => r.href.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/)?.[1] || r.href));
  return ids.size === 1 ? pool[0] : null;
}

// Loaded by its own URL: clicking opens the place beside the results, where the
// first heading is still 「結果」.
export async function openResult(page, result) {
  await runWithRetry(() => page.goto(withMapsLanguage(result.href), { waitUntil: 'domcontentloaded', timeout: 60000 }), { retries: 1 });
  await waitForAny(page, detailActionSelectors, 'place detail from results', 20000);
}

export function isMissingBrowserError(error) {
  return /Executable doesn'?t exist|playwright install|please run the following command/i.test(error?.message || '');
}

// An empty expectedName must fail explicitly: body.includes('') is always
// true, which would silently disable the confirmation check for URL-only saves.
export function placeFound(body, expectedName, expectedAddress = '') {
  if (!expectedName) return false;
  return body.includes(expectedName) && (!expectedAddress || body.includes(expectedAddress));
}

// Checked BEFORE the save button is clicked: once clicked, whatever place the
// page shows is in the list. A search that lands on a neighbour is the case
// this stops (2026-09-28: a /gmap run saved 韓灶 HANJIP for 台灣Twozzim嘉義店).
// The detail panel's h1 is the judge: a results page lists the expected name
// too, and a body-text check let one through to a save click. Only the name
// gates; the address Maps shows (postcode, 里) rarely matches a caption's.
export function saveRefusal({ heading = '', expectedName = '' } = {}) {
  if (expectedName && heading.includes(expectedName)) return '';
  return 'expected-name-not-on-page';
}

// Maps prefixes the postcode and inserts the 里; captions leave both out.
export function normalizeAddress(address = '') {
  return address.replace(/\s+/g, '').replace(/^\d{3,6}/, '').replace(/臺/g, '台')
    .replace(/(?<=[區鄉鎮市])[^區鄉鎮市路街道段巷弄號]{1,4}[里村]/, '');
}

// Same street address, different name: usually the shop renamed or the post
// uses a longer name than Maps. A floor in either address means a mall or a
// food court, where one street address holds many shops — never retry there.
export function sameStreetAddress(a = '', b = '') {
  if (!a || !b || /\d+\s*(樓|[Ff]\b)|B\d|地下/.test(`${a} ${b}`)) return false;
  return normalizeAddress(a) === normalizeAddress(b);
}

// waitFor rejects on timeout. Turning that into a boolean is what keeps a
// drifted dialog a RESULT rather than an exception — the caller can then say
// which step failed and what it may have left behind.
export async function becameVisible(locator, timeout) {
  return locator.waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false);
}

// Clicking 「新增清單」 can change the account even when the save then fails:
// Google has been observed creating an empty 「未命名清單」 immediately instead
// of asking for a name (logs/failures/2026-08-17T12-46-08). A failed create is
// therefore not "nothing happened" — say so, so the stray list can be removed.
export function strayListLikely({ newListClicked = false, listCreated = false } = {}) {
  return Boolean(newListClicked && !listCreated);
}

// listSelected must be the VERIFIED aria-checked state, never the click attempt.
export function assessSaveSuccess({ placeFoundLikely, saveClicked, listSelected, signInVisible }) {
  return Boolean(placeFoundLikely && saveClicked && listSelected && !signInVisible);
}

export async function savePlace({
  placeUrl = '',
  placeQuery = '',
  listName,
  expectedName,
  expectedAddress = '',
  dryRun = false,
} = {}, {
  config = loadConfig(),
  // Injected so what gets clicked can be tested without a browser.
  launch = (dir, options) => chromium.launchPersistentContext(dir, options),
} = {}) {
  if (!config.profile) throw new Error('GOOGLE_MAPS_PROFILE not set');
  if (!dryRun && !listName) throw new Error('listName is required for save');
  // Without either one there is nothing to open: the run used to search Maps
  // for the empty string and then fail on whatever locator the blank page
  // lacked, naming nothing the caller could act on.
  if (!placeUrl && !placeQuery) throw new Error('placeUrl or placeQuery is required for save');
  expectedName = expectedName || placeQuery.split(/\s+/)[0] || placeQuery;
  // The save is only ever confirmed by finding this name on the page, and
  // placeFound rejects an empty one — so without it the run reports failure
  // however well it goes, after having changed the account anyway.
  if (!expectedName) throw new Error('savePlace requires expectedName, or a placeQuery to derive it from');

  const startNs = process.hrtime.bigint();
  const marks = [];
  const elapsedMs = () => Math.round(Number(process.hrtime.bigint() - startNs) / 1e6);
  const mark = (phase) => marks.push({ phase, ms: elapsedMs() });

  let context;
  try {
    context = await launch(config.profile, {
      headless: config.headless,
      viewport: { width: 1366, height: 900 },
      locale: 'zh-TW',
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--lang=zh-TW', '--window-size=1366,900'],
    });
  } catch (error) {
    if (isMissingBrowserError(error)) {
      throw new Error(`Playwright Chromium is not installed. Run: npx playwright install chromium\n(${error.message})`);
    }
    throw error;
  }

  let page = null;
  try {
    page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(15000);

    if (placeUrl) {
      await runWithRetry(() => page.goto(withMapsLanguage(placeUrl), { waitUntil: 'domcontentloaded', timeout: 60000 }), { retries: 1 });
      mark('goto-place-url');
    } else {
      await runWithRetry(() => page.goto('https://www.google.com/maps?hl=zh-TW', { waitUntil: 'domcontentloaded', timeout: 60000 }), { retries: 1 });
      mark('goto-maps');
      const searchBox = page.locator('input#searchboxinput, input[aria-label*="搜尋 Google 地圖"], input[aria-label*="Search Google Maps"], input[role="combobox"]').first();
      await searchBox.waitFor({ state: 'visible', timeout: 30000 });
      await searchBox.fill(placeQuery);
      await page.keyboard.press('Enter');
      mark('submitted-search');
    }

    await waitForAny(page, [...detailActionSelectors, resultLinkSelector, ...signInControls], 'search result or place detail', 25000);
    mark('search-result-visible');
    if (!(await firstVisible(page, detailActionSelectors, 700))) {
      // Results render in one batch shortly after the first link shows.
      await sleep(1000);
      const result = pickResult(await readResults(page), expectedName);
      if (result) {
        await openResult(page, result);
        mark('opened-search-result');
      }
    }

    const title = await page.title().catch(() => '');
    const currentUrl = page.url();
    // waitForAny fires on the first visible selector, often before the detail
    // panel finishes rendering — reading the body immediately makes
    // placeFoundLikely a flaky false negative. The panel's h1 is the place
    // name, so once it renders a matching name is already there; the short
    // grace after it replaces a flat 10 s wait that a wrong place always
    // sat out in full.
    const placeHeading = page.locator('div[role="main"] h1').first();
    await becameVisible(placeHeading, 10000);
    const bodyAfterSearch = expectedName
      ? await waitForBodyIncludes(page, expectedName, { timeout: 2000 })
      : await getBody(page);
    const placeFoundLikely = placeFound(bodyAfterSearch, expectedName, expectedAddress);
    const shownName = (await placeHeading.innerText({ timeout: 1000 }).catch(() => '')).trim();
    const refusal = saveRefusal({ heading: shownName, expectedName });

    if (refusal && !dryRun) {
      const shownAddress = (await page.locator('button[data-item-id="address"]').first()
        .getAttribute('aria-label', { timeout: 1000 }).catch(() => '') || '').replace(/^(地址|Address)[:：]\s*/, '').trim();
      const sameAddress = Boolean(shownName) && sameStreetAddress(shownAddress, expectedAddress);
      const signInVisible = await signInShown(page);
      mark('refused-before-save');
      return {
        placeQuery,
        placeUrl,
        listName,
        title,
        currentUrl,
        placeFoundLikely,
        refused: refusal,
        shownName,
        shownAddress,
        sameAddress,
        // Reopening the URL just checked lands on the place that was judged.
        ...(sameAddress ? { retryArgs: { placeUrl: page.url(), listName, expectedName: shownName, expectedAddress: shownAddress } } : {}),
        hint: signInVisible
          ? 'Nothing was saved. The Google session has expired; log in again.'
          : sameAddress
            ? 'Nothing was saved. Maps names this address differently; call save_place once with retryArgs unchanged.'
            : 'Nothing was saved. The page is not the expected place; do not retry, report shownName/shownAddress.',
        signInVisible,
        saveClicked: false,
        successLikely: false,
        elapsedMs: elapsedMs(),
        phaseMarks: marks,
      };
    }

    if (dryRun) {
      return {
        dryRun,
        placeQuery,
        placeUrl,
        listName,
        title,
        currentUrl,
        placeFoundLikely,
        elapsedMs: elapsedMs(),
        phaseMarks: marks,
      };
    }

    const chipAlreadySaved = await page.locator('div[role="main"] button[aria-label^="已儲存"]').first().isVisible().catch(() => false);
    let saveClicked = await clickFirst(page, detailActionSelectors, 'save/saved button', 6000);
    mark('save-click-attempted');

    if (!saveClicked) {
      const moreClicked = await clickFirst(page, [
        'button[aria-label*="更多"]',
        'button[aria-label*="More"]',
        'button:has-text("更多")',
        'button:has-text("More")',
      ], 'more button', 3000);
      if (moreClicked) {
        saveClicked = await clickFirst(page, [
          'div[role="menuitem"]:has-text("儲存")',
          'div[role="menuitem"]:has-text("Save")',
          'button:has-text("儲存")',
          'button:has-text("Save")',
        ], 'save menu item', 5000);
      }
    }

    // waitForAny reports a timeout by returning null. Ignoring that let a run
    // whose dialog never opened go on clicking whatever the page underneath
    // happened to offer.
    const saveDialogVisible = await waitForAny(page, saveDialogWaitSelectors(listName), 'save list dialog', 12000);
    mark('save-dialog-visible');

    let listClicked = false;
    let listAlreadySelected = false;
    let listSelected = false;
    let listCreated = false;
    let newListClicked = false;
    const listRowSelectors = [
      `div[role="menuitemradio"]:has-text("${listName}")`,
      `div[role="menuitemcheckbox"]:has-text("${listName}")`,
      `div[role="checkbox"]:has-text("${listName}")`,
    ];
    const clickableListRow = page.locator(listRowSelectors.join(', ')).first();
    if (saveDialogVisible && await clickableListRow.isVisible({ timeout: 8000 }).catch(() => false)) {
      const ariaCheckedBefore = await clickableListRow.getAttribute('aria-checked').catch(() => null);
      if (listAlreadySavedVerified({ rowChecked: ariaCheckedBefore === 'true', chipAlreadySaved })) {
        listAlreadySelected = true;
        listClicked = true;
        listSelected = true;
        console.error(`list already selected: ${listName} (chip agrees)`);
      } else {
        await clickableListRow.click({ timeout: 8000, force: true });
        listClicked = true;
        const deadline = Date.now() + 6000;
        while (!listSelected && Date.now() < deadline) {
          await sleep(400);
          const rowVisible = await clickableListRow.isVisible().catch(() => false);
          const ariaChecked = rowVisible ? await clickableListRow.getAttribute('aria-checked').catch(() => null) : null;
          const bodyText = rowVisible ? '' : await getBody(page);
          listSelected = listSelectionVerified({ rowVisible, ariaChecked, bodyText, listName });
        }
        console.error(`clicked save-dialog list row: ${listName} (verified=${listSelected})`);
      }
    }
    if (saveDialogVisible && !listClicked) {
      // The county list may simply not exist yet (lists are created lazily,
      // one per county on first save). "新增清單" in the save dialog both
      // creates the list and saves the place into it.
      newListClicked = Boolean(await clickFirst(page, newListSelectors(), 'new list button', 4000));
      // The name field is the one place this function used to report failure
      // by throwing. A drifted dialog then surfaced as an exception rather
      // than a result, which hid the fact that the click may already have
      // created a list — see strayListLikely above.
      const nameBox = page.locator('input[aria-label*="清單名稱"], input[aria-label*="List name"], div[role="dialog"] input[type="text"]').first();
      const nameBoxVisible = newListClicked && await becameVisible(nameBox, 8000);
      if (nameBoxVisible) {
        await nameBox.fill(listName);
        const createClicked = await clickFirst(page, [
          'button:has-text("建立")',
          'button:has-text("Create")',
        ], 'create list button', 5000);
        if (createClicked) {
          // Verified state, not the click: the 已儲存於「清單」 banner names
          // the exact list, which an error dialog echoing the typed name (or
          // the address, for county lists) can't produce. A false negative
          // here is safe: retrying the save finds the created list and takes
          // the listAlreadySelected path.
          const deadline = Date.now() + 6000;
          while (!listCreated && Date.now() < deadline) {
            await sleep(400);
            listCreated = listSelectionVerified({ rowVisible: false, ariaChecked: null, bodyText: await getBody(page), listName });
          }
          listClicked = true;
          listSelected = listCreated;
          console.error(`created new list and saved: ${listName} (verified=${listCreated})`);
        }
      } else if (newListClicked) {
        console.error(`create-list dialog never asked for a name; a stray 未命名清單 may now exist instead of ${listName}`);
      }
    }
    mark('list-selection-attempted');

    const doneClicked = await clickFirst(page, [
      'button:has-text("完成")',
      'button:has-text("Done")',
      'button[aria-label*="完成"]',
      'button[aria-label*="Done"]',
    ], 'done button', 4000);
    mark('done-click-attempted');

    await waitForAny(page, [
      'button:has-text("已儲存")',
      'button:has-text("Saved")',
      `text=${listName}`,
    ], 'saved state after dialog', 10000);
    mark('saved-state-checked');

    const finalBody = await getBody(page);
    const finalUrl = page.url();
    const finalTitle = await page.title().catch(() => '');
    const signInVisible = await signInShown(page);
    const savedIndicator = /已儲存|Saved/.test(finalBody);
    const listNameVisible = finalBody.includes(listName);

    return {
      placeQuery,
      placeUrl,
      listName,
      title,
      currentUrl,
      placeFoundLikely,
      saveClicked: Boolean(saveClicked),
      listClicked,
      listSelected,
      listAlreadySelected,
      listCreated,
      strayListLikely: strayListLikely({ newListClicked, listCreated }),
      doneClicked: Boolean(doneClicked),
      finalTitle,
      finalUrl,
      signInVisible,
      savedIndicator,
      listNameVisible,
      successLikely: assessSaveSuccess({ placeFoundLikely, saveClicked: Boolean(saveClicked), listSelected, signInVisible }),
      elapsedMs: elapsedMs(),
      phaseMarks: marks,
      privacySafeSnippet: (() => {
        const idx = finalBody.indexOf(expectedName);
        return idx >= 0 ? finalBody.slice(Math.max(0, idx - 120), idx + 240) : finalBody.slice(0, 500);
      })(),
    };
  } catch (error) {
    await saveFailureArtifacts(page, { label: 'save-place-to-list', dir: config.failureDir, error });
    throw error;
  } finally {
    await context.close();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  savePlace({
    placeUrl: process.env.PLACE_URL || '',
    placeQuery: process.env.PLACE_QUERY || '',
    listName: process.env.LIST_NAME,
    expectedName: process.env.EXPECTED_NAME,
    expectedAddress: process.env.EXPECTED_ADDRESS || '',
    dryRun: process.env.DRY_RUN === '1',
  }, {})
    .then(async (r) => {
      await appendBenchmark({
        kind: 'save_place', dryRun: Boolean(r.dryRun), placeQuery: r.placeQuery,
        placeUrl: r.placeUrl, listName: r.listName, placeFoundLikely: r.placeFoundLikely,
        saveClicked: r.saveClicked, listClicked: r.listClicked, savedIndicator: r.savedIndicator,
        listNameVisible: r.listNameVisible, successLikely: r.successLikely,
        elapsedMs: r.elapsedMs, at: new Date().toISOString(),
      }, {});
      console.log(JSON.stringify(r, null, 2));
    })
    .catch((e) => { console.error(e.message); process.exit(1); });
}
