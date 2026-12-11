#!/usr/bin/env node
// Attach many notes in ONE browser session: open the saved list, scroll it to the end once so every place
// is loaded, then write each note into its exact place's note field (same nearest-ancestor targeting as
// attachNote) and verify all of them from a freshly opened list.
// Usage: node scripts/notes-batch.js "<list name>" <notes.tsv>   (each line: <place name>\t<note>)
// Prints <place>\t<status> per place; status: attached | not_verified | not_found | has_other_note | error: ...
// A place whose note already equals the given text counts as written, so a rerun is safe.
import fs from 'node:fs';
import { chromium } from 'playwright';
import { loadConfig } from '../src/config.js';
import { openSavedList, noteVerified } from '../src/maps/note.js';
import { NOTE_TEXTAREA, MAPS_LOCALE, selectExactNoteTextarea } from '../src/maps/maps-ui.js';

const [listName, notesFile] = process.argv.slice(2);
if (!listName || !notesFile) {
  console.error('Usage: node scripts/notes-batch.js "<list name>" <notes.tsv>');
  process.exit(2);
}
const items = fs.readFileSync(notesFile, 'utf8').split('\n').filter((l) => l.includes('\t'))
  .map((l) => { const [name, ...rest] = l.split('\t'); return { name: name.trim(), note: rest.join('\t').trim() }; });
const noteOf = Object.fromEntries(items.map((x) => [x.name, x.note]));

const config = loadConfig();
if (!config.profile) throw new Error('GOOGLE_MAPS_PROFILE not set');
const ctx = await chromium.launchPersistentContext(config.profile, {
  headless: config.headless, viewport: { width: 1400, height: 1100 }, locale: MAPS_LOCALE,
  args: ['--no-sandbox', '--disable-dev-shm-usage', `--lang=${MAPS_LOCALE}`, '--window-size=1400,1100'],
});
const page = await ctx.newPage();
page.setDefaultTimeout(15000);

// The list pane loads places in pages of ~20 as it scrolls; scroll to the end until it stops growing.
const openFullList = async () => {
  await openSavedList(page, listName);
  let last = -1; let stable = 0;
  while (stable < 3) {
    const height = await page.evaluate(() => {
      for (let p = document.querySelector('textarea'); p; p = p.parentElement) {
        if (p.scrollHeight > p.clientHeight && /(auto|scroll)/.test(getComputedStyle(p).overflowY)) {
          p.scrollTo(0, p.scrollHeight);
          return p.scrollHeight;
        }
      }
      return -1;
    });
    await page.waitForTimeout(900);
    stable = height === last ? stable + 1 : 0;
    last = height;
  }
};
// A place with no note hides its field behind an "Add note" button. Open the one whose shallowest
// ancestor names the place (same rule as note.js clickPlaceAddNoteButton): never a sibling's.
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
const find = async (name) => {
  const criteria = { expectedName: name, targetList: listName, threshold: 8 };
  let sel = await selectExactNoteTextarea(page, criteria);
  if (!sel.best?.accepted && await clickAddNote(name)) {
    await page.waitForTimeout(800);
    sel = await selectExactNoteTextarea(page, criteria);
  }
  return sel.best?.accepted ? sel.best : null;
};

const status = {};
try {
  await openFullList();
  for (const { name, note } of items) {
    try {
      const best = await find(name);
      if (!best) status[name] = 'not_found';
      else if (best.value && best.value.trim() !== note) status[name] = 'has_other_note';
      else {
        if (!best.value) {
          await page.locator(NOTE_TEXTAREA).nth(best.i).click({ force: true });
          await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
          await page.keyboard.insertText(note);
          await page.keyboard.press('Tab');
          await page.waitForTimeout(1200);
        }
        status[name] = 'written';
      }
    } catch (error) {
      status[name] = `error: ${error.message.split('\n')[0]}`;
    }
    console.error(`${name}\t${status[name]}`);
  }

  await openFullList();
  for (const name of Object.keys(status).filter((n) => status[n] === 'written')) {
    const best = await find(name).catch(() => null);
    status[name] = best && noteVerified(best.value, noteOf[name].split('\n')[0].slice(0, 20)) ? 'attached' : 'not_verified';
  }
} finally {
  await ctx.close();
}
const results = items.map(({ name }) => [name, status[name] || 'not_found']);
console.log(results.map((r) => r.join('\t')).join('\n'));
if (results.some(([, s]) => s !== 'attached')) process.exit(1);
