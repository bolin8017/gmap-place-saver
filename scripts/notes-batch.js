#!/usr/bin/env node
// Attach many notes in ONE browser session: open the saved list once, write each note into its exact
// place's note field (same nearest-ancestor targeting as attachNote), then re-open the list and verify.
// Usage: node scripts/notes-batch.js "<list name>" <notes.tsv>   (each line: <place name>\t<note>)
// Prints <place>\t<status> per place; status: attached | not_verified | not_found | has_other_note | error: ...
// A place whose note already equals the given text counts as written, so a rerun is safe.
import fs from 'node:fs';
import { chromium } from 'playwright';
import { loadConfig } from '../src/config.js';
import { openSavedList, findExactNoteInList, noteVerified } from '../src/maps/note.js';
import { NOTE_TEXTAREA, MAPS_LOCALE } from '../src/maps/maps-ui.js';

const [listName, notesFile] = process.argv.slice(2);
if (!listName || !notesFile) {
  console.error('Usage: node scripts/notes-batch.js "<list name>" <notes.tsv>');
  process.exit(2);
}
const items = fs.readFileSync(notesFile, 'utf8').split('\n').filter((l) => l.includes('\t'))
  .map((l) => { const [name, ...rest] = l.split('\t'); return { name: name.trim(), note: rest.join('\t').trim() }; });

const config = loadConfig();
if (!config.profile) throw new Error('GOOGLE_MAPS_PROFILE not set');
const ctx = await chromium.launchPersistentContext(config.profile, {
  headless: config.headless, viewport: { width: 1400, height: 1100 }, locale: MAPS_LOCALE,
  args: ['--no-sandbox', '--disable-dev-shm-usage', `--lang=${MAPS_LOCALE}`, '--window-size=1400,1100'],
});
const page = await ctx.newPage();
page.setDefaultTimeout(15000);

const toTop = () => page.evaluate(() => {
  for (let p = document.querySelector('textarea'); p; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight && /(auto|scroll)/.test(getComputedStyle(p).overflowY)) { p.scrollTo(0, 0); return; }
  }
});
// Same shallowest-ancestor rule as note.js clickPlaceAddNoteButton: never open a sibling's note.
const clickAddNote = (name) => page.evaluate((nm) => {
  const txt = (n) => (n?.innerText || n?.textContent || '').trim();
  let best = null; let bestDepth = Infinity;
  for (const b of document.querySelectorAll('button')) {
    if (!/新增附註|附註|Add note|Note/i.test(`${b.getAttribute('aria-label') || ''} ${txt(b)}`)) continue;
    for (let p = b, d = 0; p && d <= 8; d++, p = p.parentElement) {
      if (txt(p).includes(nm)) { if (d < bestDepth) { bestDepth = d; best = b; } break; }
    }
  }
  if (best) { best.scrollIntoView({ block: 'center' }); best.click(); return true; }
  return false;
}, name);
const locate = async (name) => {
  const criteria = { expectedName: name, targetList: listName, threshold: 8 };
  await toTop();
  await page.waitForTimeout(400);
  let sel = await findExactNoteInList(page, criteria);
  if (!sel.best?.accepted && await clickAddNote(name)) {
    await page.waitForTimeout(1000);
    sel = await findExactNoteInList(page, criteria);
  }
  return sel.best?.accepted ? sel.best : null;
};

const results = [];
try {
  await openSavedList(page, listName);
  for (const { name, note } of items) {
    try {
      const best = await locate(name);
      if (!best) { results.push([name, 'not_found']); continue; }
      if (best.value && best.value.trim() !== note) { results.push([name, 'has_other_note']); continue; }
      if (!best.value) {
        await page.locator(NOTE_TEXTAREA).nth(best.i).click({ force: true });
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await page.keyboard.insertText(note);
        await page.keyboard.press('Tab');
        await page.waitForTimeout(1500);
      }
      results.push([name, 'written']);
    } catch (error) {
      results.push([name, `error: ${error.message.split('\n')[0]}`]);
    }
    console.error(results.at(-1).join('\t'));
  }

  await openSavedList(page, listName);
  const noteOf = Object.fromEntries(items.map((x) => [x.name, x.note]));
  for (const row of results) {
    if (row[1] !== 'written') continue;
    const best = await locate(row[0]).catch(() => null);
    row[1] = best && noteVerified(best.value, noteOf[row[0]].split('\n')[0].slice(0, 20)) ? 'attached' : 'not_verified';
  }
} finally {
  await ctx.close();
}
console.log(results.map((r) => r.join('\t')).join('\n'));
if (results.some(([, s]) => s !== 'attached')) process.exit(1);
