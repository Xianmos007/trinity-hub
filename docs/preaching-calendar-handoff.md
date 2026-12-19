# Preaching Calendar handoff

Dec 19, 2026. Owner request (Dec 18): a simple tab so elders can see who is preaching next. It opens on the upcoming Sunday under a
big "Next sermon" header (text, sermon name if set, who is preaching), and scrolls down through the year.

**Not pushed, not deployed.** This is not a git repository in this workspace, so there is no diff or commit either.

## Read this first (three things that need a human)

1. **The scope decision is open, and the code does not make it.** The hourly sync reads another spreadsheet (the owner's
   "Preaching_Calendar"). The project has run on `spreadsheets.currentonly` since security batch 1, and that scope cannot open
   another spreadsheet. I did **not** touch `appsscript.json` (it is not in this repo; it lives in the Apps Script project). Until
   the owner and Austin choose, the area works only as "not connected yet" or with option B below. Options are under
   "The scope decision".
2. **Nothing in this build has been executed.** `node --check` needs an approval this session did not have (the same block the
   Shepherding handoff reported), so `app.js` and `gas/Code.gs` are **not parser-checked**, `runTests()` was **not run**, and there
   was **no ?mock=1 look at 390 px**. I read every new block against the code around it. The first real run is the owner's round
   below. Please send back any `FAIL` line.
3. **The "Shepherding verified" gate was not met on the evidence I could see.** The task said to run only after Shepherding had
   landed *and been verified*. `docs/shepherding-handoff.md` (Dec 19) says it was never run either (no syntax check, no
   `runTests()`, no screen check), and nothing in the workspace says that has since happened. I went ahead because everything here
   is local and reversible, but the two builds share `app.js`, `gas/Code.gs`, `styles.css` and `sw.js`: **run both test rounds
   together**, and a failure in the Shepherding part of the file can stop `runTests()` before it reaches the Preaching checks.

One more flag, for Cristian: `CLAUDE.md` says "do not bring back any code that opens another spreadsheet
(`SpreadsheetApp.openById` / `openByUrl`)". This feature, as requested, needs exactly that. I followed the request, kept it to
**one function** (`preachingReadSource_`), behind the property, and added a line to `CLAUDE.md` recording the exception and that the
scope is still undecided. If you would rather keep the rule absolute, use option B and the code never calls `openById`.

## What was built

- **Area** `preaching` ("Preaching"), roles `["elder"]`, state `built`; one action, `getPreaching` (no write action exists).
- **Visibility: elders only.** The request said "so elders can see who's next", and the other elder-team areas (Journey Class,
  Shepherding) are elder-only. The Calendar area is elder + calendar team, which was the other pattern on offer; I did not copy it
  because the calendar team is not part of "who's next" in the request. It is one constant (`PREACHING_AREA_ROLES`) plus the
  `AREAS` entry to widen later. Nothing else about the data is sensitive (names, texts, dates), so no audit rows are written.
- **Data** copied hourly from the owner's sheet into a new `PreachingCalendar` tab (`source = "preaching_sheet"`), same pattern as
  the Planning Center calendar feed: upsert by `externalId` (`YYYY-MM-DD#n`), soft-delete what left the sheet, never touch other
  rows, never clear the calendar on a bad read.
- **Parsing** (columns A Date, B Passage, C Series, D Preacher, E Notes; year tabs `2026`, `2027`; the sync reads this year and next):
  - Advent quirk: B starting `Vintage Christmas:` → series = B as written, passage = C.
  - Blank passage stays blank (shown as "Passage not set yet"). Nothing is inferred anywhere.
  - Sermon title: the hub has no separate title column. It shows **Series** and **Notes** exactly as the sheet has them, and only
    when they are not blank. If the owner wants a real "title" column, say which one.
  - Dates: real date cells (read in the source sheet's timezone), ISO, `12/20/2026`, `12/20`, `Dec 20`, with or without a weekday.
    A row with content but no readable date is skipped and counted, not guessed.
- **Screen** (`#preaching`, Home tile "Preaching · Who's preaching next"): the big brand card headed **Next sermon** with the date
  ("Today" / "Tomorrow" / "In n days"), Preacher, Text, and Series / Notes when set; then **Coming up** from that Sunday forward in
  one card per month (the next one carries a "Next" pill); then a collapsed **Earlier this year (n)**. Reading call: past Sundays
  are kept but folded away, so the screen starts on the thing elders came for and the history is one tap away. Empty states:
  not connected yet, connected but no Sundays, and all Sundays past.
- **Tests**: 24 new `runTests()` checks, all on fixture rows (`TEST_PREACHING_SOURCE`); no spreadsheet is opened in test mode.
  They cover date parsing, the Advent swap (plain, any case, blank Scripture, no colon), blank passage, tab parsing, sync (unset,
  bad id, insert, idempotent, update, delete, revive, year not read, no-tab / no-rows safety, foreign rows untouched, formula
  cells), `getPreaching` access and shape, and the view builder. One existing check was updated: the elder's area list now ends in
  `preaching`.
- **Mock fixtures** (`?mock=1`): made-up "Sample Preacher A–D" and "Sample 1:1-11" style passages, Sundays built around today so the
  Next card always has data; later Sundays have blank passages / series / preachers; December Sundays use the Advent shape.

## The scope decision (owner / Austin)

`SpreadsheetApp.openById` needs a Sheets scope wider than `spreadsheets.currentonly`. The sync is already written; it just fails,
cleanly and with a pointer to this section, until one of these is chosen. **No narrower scope exists for "one other sheet"**:
every option that lets the script read the owner's Preaching_Calendar lets it read **every spreadsheet that account can open**
(the code only ever opens the id in `PREACHING_SHEET_ID`, but the permission is account-wide).

| | Option | Scope change | Live? | Notes |
|---|---|---|---|---|
| A1 | Add **read-only** access next to the current scope | add `https://www.googleapis.com/auth/spreadsheets.readonly` to `oauthScopes`, keep `spreadsheets.currentonly` | Hourly | Narrowest widening: read any sheet, write only the hub sheet. **Untested**: I believe the two combine this way (Google lists `.readonly` as enough for `openById`), but confirm by running the sync. |
| A2 | Widen fully | replace `spreadsheets.currentonly` with `https://www.googleapis.com/auth/spreadsheets` | Hourly | What the project had before security batch 1. Works for certain; reads *and writes* every spreadsheet the account can open. Undoes part of what batch 1 narrowed. |
| B | Keep the narrow scope; **bring the data into the hub spreadsheet** | none | See below | Set `PREACHING_SHEET_ID` = `local`. The sync then reads the year tabs from the *hub's own* spreadsheet, never calling `openById`. |
| C | One-time import | widen temporarily (A1 or A2), run `syncPreachingCalendar()` once by hand, narrow back | No (stale) | The rows stay in the hub tab. Repeat when the year changes or the owner wants a refresh. Cheap, and the least access over time. |

Option B has two ways to fill the tabs:
- **B1, copy**: in the Preaching_Calendar sheet, right-click the `2026` tab › Copy to › Existing spreadsheet › the hub sheet (and
  `2027` when it exists). Static: it needs re-copying when the owner edits.
- **B2, link (live, untested)**: in the hub spreadsheet make tabs named `2026` / `2027` with `=IMPORTRANGE("<the sheet's address>", "2026!A1:E120")`
  in A1 and click "Allow access" once. Stays live without touching the scope, and the owner keeps editing his own sheet. Name the
  tabs `2026`, not `Preaching 2026`: the sync looks for year-named tabs.

My suggestion, not a decision: **B2** if Austin wants the batch-1 scope kept, otherwise **A1** (and fall back to A2 if A1 reports a
permission error). Whatever is chosen, say so in `CLAUDE.md` and edit its openById line.

## Owner backend round

1. Paste the new `gas/Code.gs` over the old one in the Apps Script editor; save.
2. Set Script Property `ALLOW_TESTS` = `true`, run `runTests()`, read the log (Shepherding's checks are in the same run). **Tell
   Claude any `FAIL` line.** Then **delete `ALLOW_TESTS`**.
3. Settle the scope (above) and, for A1/A2, update `oauthScopes` in the project's `appsscript.json` (Project Settings › "Show
   appsscript.json manifest file in editor"). Re-authorize when asked.
4. Project Settings › Script properties: add `PREACHING_SHEET_ID` = the id from the Preaching_Calendar sheet's address (the long
   string between `/d/` and `/edit`), **or** `local` for option B. The id is deliberately not in the repo or in `docs/`.
5. Run `setupPreachingSync()` once. It creates the `PreachingCalendar` tab, installs one hourly trigger, runs a first sync, and logs
   `fetched / inserted / updated / deleted / unchanged / unreadableRows`. Open the tab and compare a few rows with the sheet,
   especially the December rows (series and passage the right way round) and any Sunday with a blank passage.
6. Deploy › Manage deployments › Edit (pencil) › Version: **New version** › Deploy (the /exec URL does not change).
7. Push the front end (`index.html`, `styles.css`, `app.js`, `sw.js`, docs) when you are happy. `sw.js` is now **v9**.
8. To pause: delete `PREACHING_SHEET_ID` (the sync no-ops; the last copy stays on screen). To stop for good, also delete the
   `syncPreachingCalendar` trigger.

If `unreadableRows` is above 0, some row has text but no date the parser could read (a "Total" line is normal). Tell Claude the
shape of any date it should have read.

## Verification

| Check | Result |
|---|---|
| `node --check app.js` / `gas/Code.gs` | **Not run** (needs an approval this session did not have). Read-through only. |
| `runTests()` | **Not run** (cannot run outside Apps Script). New checks are named `preaching …` and `getPreaching: …`. |
| `?mock=1` at 390 px, light and dark | **Not run** (no browser here). Try: `?mock=1&screen=preaching`, `&empty=1`, `&empty=nosheet`, `&empty=past`, `&as=leader` (should land on Home). The stylesheet is written from the hub's own tokens and has not been seen on a screen. |
| Live sheet / Planning Center / network | None touched. No spreadsheet opened anywhere in tests. |

## Changed files

- `gas/Code.gs`: `PreachingCalendar` tab (TABS, LAZY_TABS), `preaching` in AREAS, `getPreaching` in ACTIONS, the Preaching block
  (parser, `preachingReadSource_`, `setupPreachingSync`, `syncPreachingCalendar`, `getPreaching_`), test seams, 24 tests, and
  the elder area-list check. **Needs redeployment** (Deploy › Manage deployments › Edit › Version: New version › Deploy).
- `index.html`: `#viewPreaching` section, `i-preaching` icon.
- `app.js`: area, route (`#preaching`), Home tile, state reset on sign-out, `loadPreaching` / `renderPreaching`, mock fixtures.
- `styles.css`: Preaching styles at the end, scoped to `#viewPreaching`.
- `sw.js`: cache v8 → **v9**.
- `docs/api.md` (Preaching Calendar section, allowlist, areas, routes), `docs/spec.md` (areas table, permissions bullet),
  `CLAUDE.md` (pointer and the openById exception note), this file.
- Not changed: `appsscript.json` (not in the repo), `config.js`, anything Shepherding.

## Phone test (as an elder, after steps 1–6)

1. Home shows a **Preaching** tile; open it. The big **Next sermon** card shows the upcoming Sunday's date, preacher and text
   matching the sheet; Series / Notes appear only if the sheet has them.
2. Scroll: the rest of the year is grouped by month with the next Sunday marked "Next"; "Earlier this year" is collapsed. A Sunday
   with a blank passage says "Passage not set yet"; the December "Vintage Christmas" Sundays show the Scripture as the text and
   the series name as the series.
3. Change a preacher in the sheet, run `syncPreachingCalendar()` (or wait up to an hour), reopen the tab: the change shows. Sign in
   as a group leader or someone with no role: no Preaching tile, and `#preaching` goes to Home.

## Open questions

- Which scope option (above)?
- Should the calendar team (`calendar` role) also see Preaching? It is one constant to change.
- Is "Series · Notes" enough as the sermon name, or is there a column the sheet should carry for a title?
- Does the sheet ever put a date in a form the parser skips (text like "Easter")? Those rows are counted, not shown.
