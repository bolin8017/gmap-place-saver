# Comprehensive repo review — 2026-12-22

Quick pass: the riskiest subsystem only (`src/maps/`, which changes the
user's Google Maps account, plus its MCP entry point), dimensions 1–3.
Every finding was verified by re-reading the cited code. `[tested]` means the
real function was run against a local fake page with a throwaway browser
profile, never against a live account. Severity: **H** = user-visible breakage
or data loss on realistic input, **M** = silent misbehavior or broken
contract, **L** = edge case or hygiene.

Baseline on 9420c4f: `npm test` green (189 tests), CI green on Node 22/24/26,
`npm audit` reports 0 vulnerabilities, no open PR or issue. The LINE bot has
been paused since 2026-12-05 and was not reviewed.

## Cross-cutting themes

1. **#48 fixed the wrong-place click in `savePlace` only.** The same gap is
   still open in `unsavePlace`, where the click removes something.
2. **Substring matching decides which row or note is acted on.** Lists, notes
   and headings are matched with "contains", and the first match wins even
   when several match.
3. **The result fields can disagree with what happened.** A save that landed
   is reported as failed, and a removal from the wrong place is reported as
   a plain failure that does not say something was removed.

## Findings

### maps — src/maps/

- **maps-1 (H) `[tested]`** — `src/maps/unsave.js:76,80,96` —
  `placeFoundLikely` is computed before the click but only read afterwards, in
  `assessUnsaveSuccess`. Scenario: `placeUrl` is a search URL that opens a
  neighbouring shop which is in the same list. The run opens that shop's
  dialog and unchecks the list, so the wrong place is removed. Reproduced: the
  page showed another shop, `listUnchecked` came back true and the list entry
  was gone; the result said only `successLikely: false`. Fix: gate on the
  detail panel's h1 with `saveRefusal` before the click, as `savePlace` does.
- **maps-2 (H) `[tested]`** — `src/maps/save.js:133,272,457`,
  `src/maps/unsave.js:76,128` — success requires the page to contain
  `expectedAddress` verbatim, but Maps adds the postcode and 里, and
  `resolvePlace` hands over the caption's address
  (`src/resolve/wrapper.js:107`). Scenario: right shop, right list, verified
  selection, and the call still returns `successLikely: false`, exit 1 and
  MCP `isError`. Reproduced; the same save without `expectedAddress`
  succeeds. Also seen in real use: of the 30 `save_place` calls made in October,
  all after the #48 gate shipped, 2 ended this way (both on 2026-10-06). The July–September
  runs are not counted, because they predate the name gate. Fix: let the h1
  name gate decide the place, and report the address comparison as its own
  field instead of folding it into success.
- **maps-3 (M) `[tested]`** — `src/maps/save.js:351-353`,
  `src/maps/unsave.js:87-89` — the list row is found with
  `:has-text("<list>")`, a substring match, and `.first()` wins. Scenario:
  the account has 「彰化甜點」 listed above 「彰化」; saving to 「彰化」 puts the
  place in 「彰化甜點」. Reproduced both ways: if the menu closes on click the
  run reports failure, and if it stays open it reports success. README
  promises "Saves go only to the exact matching regional list". Capped at M
  because no two lists in the current region configs collide; other lists in
  the account were not checked. Same class as maps-4 of 2026-07-22, which was
  fixed in `note.js` only. Fix: match the row's name exactly; read a live
  row's text first, since it may carry more than the name.
- **maps-4 (M) `[tested]`** — `src/maps/maps-ui.js:20,39,73` — every card
  containing `expectedName` scores 12 against a threshold of 8, and a tie goes
  to the first one. Scenario: one list holds two branches of a chain and
  `expectedName` is the bare chain name; `attach_note` with `overwrite`, or
  `clear_note`, changes the first branch's note. Reproduced on the ranking
  function: both candidates `accepted`, equal score. A read-only look at a live
  list confirmed that a card shows no address to tell branches apart. Fix: refuse when more than one place is
  accepted at the top score.
- **maps-5 (M) `[tested]`** — `src/maps/save.js:10-19,226,247`,
  `src/resolve/candidate.js` — **Corrected while fixing.** The first draft
  said only the `placeQuery` branch opens a matching search result. A live
  read showed that neither does: the left-rail 已儲存 button is on every page
  and matches the unscoped save-button selectors, so a results page counts as
  a place page. For the same reason `resolvePlace` returned the query text as
  the place name when a text query had several results. Scenario:
  the search shows a results page that lists the expected shop; the run
  refuses with "The page is not the expected place; do not retry". Nothing is
  saved, so this fails safely, but the place was one click away. Reproduced.
  Fix: scope the selectors to the detail panel and open the matching
  result in both branches, with the h1 gate still deciding afterwards.
- **maps-6 (L) `[tested]`** — `src/maps/save.js:274-303` — the refusal added
  in #48 returns before `signInVisible` is computed. Scenario: a session that
  is bounced to sign-in on load is reported as "not the expected place", with
  no hint to log in again. Reproduced on a local page; not observed live,
  where the bounce has so far come after the save click. Fix: compute
  `signInVisible` before refusing and return it.

- **maps-7 (M) `[tested]`** — `src/maps/note.js:128-136` — found while fixing
  maps-4. The list scroll targets an element that does not scroll, so only the
  first 20 places of a list are ever loaded. Scenario: `attach_note` or
  `clear_note` on the 21st place or later reports it as not found. Read live
  on a 164-place list: still 20 after three scrolls, all 164 once the list's
  own box was scrolled. Fix: scroll that box until the list stops growing.

### entry and docs

- **entry-1 (L) `[tested]`** — `mcp/server.js:37,56,109-111` — only the CLI
  calls `appendBenchmark`, so `benchmark_summary` never sees a call made
  through MCP. The live log was last written on 2026-09-29, although 30 MCP
  saves followed in October. Fix: record in the MCP handlers too.
- **docs-1 (L)** — `README.md:149-150` — the Hermes example uses Node
  v20.19.0, below the required >= 22. Fix: use a v22 or later path.
- **docs-2 (L)** — `README.md:192-197` — the CLI section omits `unsave`,
  which `bin/gmap-place.js` supports. Fix: add the line.
- **docs-3 (L)** — `README.md:204` — says a note needs the page title to
  confirm the place. `note.js` opens the saved list, not the place page, and
  never checks a title; `confirmExactPlaceDetail` (`maps-ui.js:76`) is only
  called from tests. Fix: describe the check that runs, and remove the unused
  helper.

### Dimensions

- **Data safety (3)** — maps-1, maps-3 and maps-4 above. Cache and history
  rewrites are atomic.
- **4–7** — not covered in this pass.

## Roadmap

One batch = one concern = one PR.

1. **`fix(unsave): refuse to remove a different place`** — maps-1. ~60 lines.
2. **`fix(maps): stop failing a save over address format`** — maps-2. ~60
   lines. After batch 1, since both change `unsave.js`.
3. **`fix(maps): match saved lists by their whole name`** — maps-3. ~60 lines. Needs one
   live read of a dialog row first.
4. **`fix(note): refuse when several places match`** — maps-4, maps-7, docs-3.
   ~100 lines.
5. **`fix(maps): open the matching search result`** — maps-5, maps-6. ~110
   lines.
6. **`fix(mcp): record benchmarks for MCP calls`** — entry-1. ~40 lines.
7. **`docs: correct the Node path and list unsave`** — docs-1, docs-2. ~5 lines.
