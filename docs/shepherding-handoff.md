# Shepherding handoff (Part 3: migration from the old Claude-side page)

Dec 18, 2026 (first run, stopped without a handoff) · Dec 19, 2026 (this run: assessed, completed, handed off).

Owner decisions this build follows: **fresh start, no old data** · look and work like the old page apart from necessary
interface changes · **elder-only** · **demo data only** until the final subdomain and the Planning Center switch-on · hub
sign-in replaces the old name dropdown.

## Verdict on the earlier run: salvageable, kept

Nothing was started over. The Dec 18 run had written almost all of the backend and front end; it was missing the stylesheet,
the docs, and the handoff. I read all of it against the reference and the project rules and found no reason to rewrite.

## What was already there (Dec 18)

- **gas/Code.gs**: the Sh* tab headers (`TABS`, `LAZY_TABS`), the `shepherding` area (`AREAS`, state `built`), the five
  actions in `ACTIONS` (`shepherdingGet`, `shSetCare`, `shSaveNote`, `shSavePrayer`, `shSetInvite`), `SH_AREA_ROLES` /
  `SH_CAPS`, the rotation port (`shComputeWeek_`, `shCareOf_`, `shDue_`, `shTurnSun_`), the bundle, the `ShAudit` trail,
  `setupShepherding`, `seedShepherdingDemo` / `purgeShepherdingDemo`, the Planning Center roster sync and push-back (off),
  `setupShepherdingPcSync`, and about 60 `runTests()` checks (`sh:` / `sh pc:` / `sh demo:` / `sh audit:` / `sh sessions:`).
- **app.js**: route `#shepherding/{tab}`, the four tabs, family cards and every action, the 90 s quiet refresh, the mock
  persona and fixtures (`mockSh*`, same made-up families as the seed), Home tile and area routing, state reset on sign-out.
- **index.html**: `#viewShepherding` section with the demo banner and skeleton, the `i-shepherding` icon.
- **sw.js**: cache bumped to v7.

## What I finished (Dec 19)

1. **styles.css**: the whole Shepherding stylesheet was missing (every `sh-*` class was unstyled). Added, scoped to
   `#viewShepherding`, using the old page's own palette, light and dark, chips, stripes, meter, tabs, buttons, segmented
   controls; reduced-motion and high-contrast rules.
2. **sw.js**: bumped to **v8** (v7 never shipped without its stylesheet).
3. **docs/api.md**: added the full Shepherding section (tabs, settings keys, rotation, bundle shape, every action, audit,
   sessions, Planning Center switches, setup) and corrected the stale "Shepherding is soon / untouched" lines, the action
   allowlist, the area list, the routes and the Home-tile note.
4. **CLAUDE.md**: replaced the old "no shepherding or private care data anywhere" rule with the elder-only, demo-only rule
   (and the audit rule, the three Planning Center switches, and the new handoff link).
5. **docs/spec.md**: areas table (Built), Part 1 rule note, permissions bullet, Sheet tabs bullet, Part 10 note.
6. Read through the backend, front end, mock and tests against the reference and the checklist (below). No code defects found
   that needed changing.
7. Deleted `.scratch-shepherding/` (the reference HTML and the previous run's local Apps Script harness).

## Checklist status

| # | Item | Status |
|---|---|---|
| 1 | Four tabs, rotation, claim / reached / follow-up / note / prayer, wording and colours | Done; read against the reference line by line (see fidelity notes). Not run on a screen. |
| 2 | Elder-only on every action, server-side | Done: `requireSh_` = authenticate → `SH_AREA_ROLES` → `SH_CAPS[cap]`, before tabs are created or anything is read. Tested for group leader and no-role (nothing written, nothing audited). |
| 3 | Lazy tabs, `safeCell_`, canonical errors, soft deletes, `runTests`, api.md in lockstep | Done. Tabs created lazily after the elder check; every write goes through `appendRow_` / `updateRow_` → `safeCell_`; soft deletes on people, notes, prayers, families, candidates; tests cover all of it (not executed, see below). |
| 4 | Demo seed / purge, banner, no real data | Done. 27 "Demo Family NN" families, `555-01xx`, `@example.org`; banner while any demo family / demo attender exists; purge removes exactly `demo = TRUE` rows. The only real-looking strings in the repo are the Part 2 test names that were already there (untouched). |
| 5 | Planning Center sync built but OFF | Done. Two Script Properties, both unset: `SHEPHERDING_PC_SYNC_ENABLED`, `SHEPHERDING_PC_PUSH_ENABLED`. Off = no PC call at all (tested). Refuses while demo rows exist. |
| 6 | Care read/write logging, new-device email, session policy | Done. `ShAudit` row (actorId, time, ids, counts; never text) before every read and write. New-device email already existed for every sign-in (tested for an elder). Elder policy 30 d sliding / 90 d absolute, documented in api.md › Sessions. |
| 7 | CLAUDE.md / spec updated | Done. |
| 8 | sw.js bumped, mock fixtures | Done (v8; mock persona has 27 demo families, last week's list, notes, prayers, 6 attenders). |
| 9 | Syntax checks | **Not run**, see "What I could not run". |
| 10 | This handoff | This file. |

## Fidelity notes (what stayed identical)

- Header: ribbon "Treasure · Grow · Proclaim Christ", "Trinity", "Shepherding · **Elders**", the 1 Peter 5:2 line, tabs
  "This week", "Follow-ups & prayer" (red count badge), "All families", "Journey Class".
- Chips and colours: "Needs follow-up" (red), "Reached · {elder}" (green), "{elder} has it" (amber), "Open", "Prayer request ·
  {date}", "{n} note(s)", "Carried over", "This week"; stripe colours by status/flag; same light and dark palettes.
- Buttons and wording: "I’ll reach out", "Mark reached", "Release", "Undo reached", "Needs follow-up" → "Flag for follow-up" /
  "Cancel", "Follow-up done", "{elder} is reaching out this round.", "Save note", "Send to prayer team", all placeholders,
  hints, empty states and toasts ("Write the note first.", "Note saved. It goes to Elder Notes tomorrow morning.", …).
- Rotation: groups, anchor `2026-09-28`, 9 groups, 10 per week, weeks start Sunday, unclaimed carry over, only freed spots refill.
- Journey Class tab: summary counts, the "Since" note, filters, Not invited / Invited / Coming / Not now.

## Unavoidable differences from the old page

- **Who you are**: the "I’m [dropdown]" is now "I’m {your name}" from hub sign-in. The "Choose your name" gate and toasts are gone.
- **Fonts**: Montserrat and Merriweather are not self-hosted (the hub's CSP allows only `'self'` fonts and I could not fetch
  font files). The same stacks fall back to Helvetica / Georgia, so letterforms differ slightly. To match exactly, add the
  two woff2 families to `fonts/`, `@font-face` rules and the `sw.js` EXTRA list (see tools/fetch_fonts.py).
- **Phone column**: the hub is a 560 px phone layout with its own back bar and the demo banner above the old page's header.
  The old page's 900 px desktop width is not reproduced.
- **44 px touch targets** on buttons, tabs and cards (the old buttons were smaller); chips and copy buttons unchanged.
- **Live data, not a live database**: the old page used Claude's realtime `db`; the hub fetches one bundle, redraws from each
  write's reply, and quietly refreshes every 90 s and on return to the app (not while typing). Another elder's claim can take up
  to ~90 s to appear.
- **Rules now enforced on the server** (the old page did them only in the browser): a second elder cannot take a family someone
  already holds; only the claiming elder can release or mark reached; a note about a person from another family is ignored.
  The old page's "revive last round's claim on a new round's first write" bug is fixed.
- **Dates** use the hub's `Settings.timezone`, not each phone's clock; "Last reached" is stamped by the server.
- **Elder chips** on This week list the active elders in the hub (the old page used a hard-coded list of six first names).
  Two elders with the same first name show as "First L.".
- **Old history is not imported** (owner decision). "Recent prayer request" on a family card fills only from the Planning
  Center sync, which is off.

## What I could not run (be sure to read this)

This session's shell refused to run `node` (it needed an approval that was never granted), so **nothing was executed**:

- **No syntax check** of `app.js` or `gas/Code.gs` (`node --check` blocked), so they are not parser-verified. I read the
  entire Shepherding blocks in both files and the wiring points; they are complete and balanced as far as reading can tell,
  and every helper `app.js` calls exists. The earlier run's local harness would have run `runTests()` against an in-memory
  Sheet, but it needs `node` too, and I deleted it with the scratch folder as instructed.
- **`runTests()` was not run** (and cannot be outside Apps Script). The Shepherding suite exists and reads correctly; its
  first real run is the owner's round below.
- **No ?mock=1 visual check** at 390 px light/dark (no browser). The new stylesheet was written from the reference's CSS but
  has not been seen on a screen. Expect to tune spacing after the first look.
- **Nothing was pushed or deployed.** This is not a git repository in this workspace, so there is no diff or commit either.

## Owner backend round (when you are ready; no real data involved)

1. Open the Apps Script project, paste the new `gas/Code.gs` over the old one, save.
2. Set Script Property `ALLOW_TESTS` = `true`, run `runTests()`, read the log. Everything should pass; **tell Claude any
   FAIL line**, it is likely a typo that parsing would have caught. Then **delete `ALLOW_TESTS`**.
3. Run `setupShepherding()` (creates the 10 tabs; safe to repeat), then `seedShepherdingDemo()`.
4. Deploy › Manage deployments › Edit (pencil) › Version: **New version** › Deploy (the /exec URL does not change).
5. Push the front end (index.html, styles.css, app.js, sw.js, docs) to GitHub Pages when you are happy. Do not push
   `.scratch-shepherding` (already deleted).
6. Phone test (as an elder): (a) Home shows a Shepherding tile; open it: "Demo data" banner, four tabs, "27 families" style list
   with Carried over chips. (b) On a demo family tap "I’ll reach out" → "Mark reached", flag a follow-up (red badge on the tab),
   save a note, send a prayer request; on All families search "Demo" and filter Mine. (c) Sign in as a non-elder
   (group leader): no Shepherding tile, and `#shepherding` goes home.
7. Look in the `ShAudit` tab: one row per open and per action, with your id and no note text.
8. Optional Settings rows: `shepherding_anchor`, `shepherding_groups`, `shepherding_per_week`, `shepherding_start_week`.

## What remains before real data

1. **Final subdomain decision and move** (spec Part 10), so this is no longer on the shared GitHub Pages address.
2. **Confirm Planning Center details**: the People note category ids ("Elder Notes") and **how prayer requests should reach
   the prayer team** (the push files them as a note in the category you give; the old page said "added to the Prayer Request
   form", which may be a different route). The roster sync's field mapping (household, membership values, primary contact)
   was written against the documented People API and tested only on fixtures. **Check against Planning Center before switching
   on.** Neither has ever run live.
3. Run `purgeShepherdingDemo()` (the sync refuses while any demo row exists).
4. Set `SHEPHERDING_PC_SYNC_ENABLED=true` (plus `PC_APP_ID` / `PC_SECRET`, `SHEPHERDING_PC_MEMBER_VALUES` if members are not
   labelled "Member"), run `syncShepherdingPlanningCenter()` by hand, review the roster and group numbers; set the real
   `shepherding_anchor` / groups / per-week. Only then the push-back properties, then `setupShepherdingPcSync()` for the daily triggers.
5. **Decide who may open the Sheet.** Care notes live in `ShNotes` / `ShPrayer` / `ShCare` in plain text; the Sheet is private
   but anyone with edit access can read them, and the audit trail only covers use through the app.
6. **`ShAudit` growth**: every open of the screen, every 90 s quiet refresh while it stays open, and every action adds a row,
   and reads take the script lock. That is accurate care-read logging but noisy; consider a longer refresh interval, or
   logging a quiet refresh at most once an hour, and an audit viewer / retention rule (the trail is never purged).
7. Re-run `runTests()` after any further change, and a fresh phone check of an elder on a second device (new-device email).
8. Tell elders about the 30-day idle / 90-day absolute session limit (they re-verify by emailed code).
