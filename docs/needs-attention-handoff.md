# "Needs attention" handoff (Shepherding, Dec 20, 2026)

A short list at the top of Shepherding › Follow-ups & prayer of the families and Journey candidates the elders are losing
track of. Elder-only, demo data only, no new tab, no new Sheet table or column, no score, no AI, no sync.

## What it does

Each row: name, a plain-language reason, who last touched them and when. Tapping a family opens that family's card (on All
families, search narrowed to the name); tapping a Journey person opens the Journey Class tab. One row per family / person; the
reason furthest past its limit leads and the others follow as "Also: …". Most overdue first, at most 25 shown with the true
count. Empty state: "Nobody is drifting. Every family has been touched recently."

| Reason | Flagged when |
|---|---|
| No contact | no reached mark, care note or prayer note for 6 weeks. Never-touched families get 6 weeks of grace from `createdAt` |
| Claimed, not reached | claimed this round, not marked reached after 2 weeks |
| Follow-up open | follow-up flag still open after 2 weeks |
| Journey stalled | same pipeline stage for 30+ days |

Full rules (clocks, tie-breaks, shape): docs/api.md › Shepherding › Needs attention.

## Decisions and approximations (please read)

- **Journey stage-entry time.** The invitation row's `updatedAt` is rewritten on every stage change, so for invited / coming it
  is exact. A person **never invited** has no invitation row: I used `ShCandidates.createdAt` (when the sync or seed added
  them). After the first real roster sync every uninvited person will therefore read "Not invited" for as many days as the
  sync has been running, so expect a long list on day 31 until elders work through it. No column was added.
- **"Not now" never counts as stalled** (it is a resting answer). Say so if you want it to.
- **"Most urgent" = furthest past its own limit**, not a fixed order; ties go follow-up, then claimed, then quiet.
- **A claim is not a touch**; a follow-up flag with a note creates a note, which is.
- **Whole days, approximately.** Ages are floored whole days; a timestamp near a limit can flip a few hours either way.
- **Demo seed was changed:** four demo families and two demo Journey people now have backdated timestamps (60 / 45 / 35 days)
  so the list has content: Demo Family 03, 04, 11, 17 and Demo Attender One, Two. All still clearly fake.
- Reads are audited as before; the `shepherding.get` row's detail is now `families=N; attention=M` (counts only).

## Changed files

`gas/Code.gs` (shAttention_, bundle, audit detail, demo seed, runTests), `app.js` (block on the Follow-ups tab, mock fixture),
`styles.css`, `sw.js` (cache v10), `docs/api.md`, `docs/needs-attention-handoff.md`, `CLAUDE.md` (one sentence). Nothing pushed
or deployed.

## Verification (honest status)

- **Not run.** This session could not run `node` (needs an approval that was not granted), so neither `gas/Code.gs` nor
  `app.js` has been parser-checked, `runTests()` has not been executed, and `?mock=1` has not been looked at on a screen at
  390 px light or dark. The new styles reuse the existing `--sh-*` variables but are unseen.
- New `runTests()` checks (all `sh attention:` / `sh demo:`): grace window and "never contacted"; each touch type counts and
  the newest wins; no-contact; claimed; follow-up; Journey (not invited, invited, coming, not now); dedupe and most-urgent
  with "also"; sort; no text in the list or audit; cap at 25 with the true total; group leader / no role / signed-out get
  nothing and nothing is audited; demo seed flags 4 families and 2 candidates. If any FAIL line appears, send it to me; most
  likely cause is a typo the parser would have caught.

## Owner steps

1. Apps Script: paste the new `gas/Code.gs`, save.
2. Set Script Property `ALLOW_TESTS` = `true`, run `runTests()`, read the log (look for FAIL), then **delete `ALLOW_TESTS`**.
3. Deploy › Manage deployments › Edit › Version: **New version** › Deploy.
4. To see the demo list: if demo data is already seeded, run `purgeShepherdingDemo()` then `seedShepherdingDemo()` (existing
   demo rows keep their old timestamps and would show nothing flagged).
5. Push the front end (index.html unchanged; app.js, styles.css, sw.js, docs) when you are happy.
6. Phone test (as an elder): (a) Shepherding › Follow-ups & prayer: "Needs attention 6" with Demo Family 03, 11, 17, 04 and the
   two Demo Attenders, each with a reason and "Last touched by …". (b) Tap Demo Family 03: All families opens with that card
   open. On Demo Family 11 (never contacted) tap "I'll reach out" › "Mark reached", then return to Follow-ups & prayer: it
   drops off. (Claiming alone does not clear it; only a reached mark, care note or prayer note does.) (c) Tap a Journey row: the Journey Class tab opens.
   (Optional: `?mock=1&att=empty` for the empty state.)
7. Check `ShAudit`: the open row reads `families=27; attention=6`, no names or text.
