# Part 2 handoff: Community Groups in the hub

Built to Cristian's brief and the three scope decisions of Dec 10, 2026. Nothing has been committed, pushed or deployed;
the working tree is ready for review.

## Changed files

| File | What changed |
|---|---|
| `gas/Code.gs` | 8 new `Cg*` tabs (lazy) and a per-column cell cap (`CELL_MAX`, 20,000 for guide page text). AREAS `community_groups` is now `built`. 15 new actions (`cgOverview`, `cgGetGroup`, `cgListHouseholds`, `cgPlace`, `cgUpdatePlacement`, `cgSaveGuest`, `cgDeleteGuest`, `cgSaveGroup`, `cgArchiveGroup`, `cgSaveMember`, `cgRemoveMember`, `cgListGuide`, `cgSaveGuide`, `cgDeleteGuide`, `cgAdmin`). New `setupCommunityGroups()` and `importCommunityGroups()`. A Part 2 block in `runTests()` and Cg cleanup in `cleanupTestData_()`. No existing action changed behaviour. |
| `index.html` | 5 new views (groups, group, guide, guide page, groups admin) and 5 new sheets (group, assignment, guest, guide item, people picker). |
| `app.js` | Routes `#groups`, `#group/{id}`, `#guide`, `#guide/{id}`, `#groups-admin`; the Community Groups Home tile; all screens and sheets; a safe Markdown reader built with createElement; `?mock=1` fixtures and personas. |
| `styles.css` | A "Part 2: Community Groups" block that reuses the hub tokens (cards, pills, chips, seg, sheets). |
| `sw.js` | Cache version bumped to `trinity_hub_shell_v2`. It is still shell-only and network-only for the API. |
| `docs/api.md` | New "Part 2: Community Groups" section: tabs, permissions, shapes, actions, log rows, setup/import, routes, mock switches, test cases. |
| `CLAUDE.md` | Repo layout (cg-reference, handoffs) and the Part 1-only line updated. Part 2 rules added. |
| `docs/cg-handoff.md` | This file. |

There are no new origins, fonts or CDNs. The CSP is untouched. localStorage keys are unchanged (`trinity_hub_v1_` prefix).

## The three scope decisions, where they live

1. **No interactive lessons.** There are no lesson, quiz or progress screens, actions or tabs (a test checks this).
   - The old lessons' readable content (title, sub, body, order) is imported as read-only **guide pages** (`CgGuide`, kind `page`) in Community Groups › Guide.
   - Quiz questions, lesson minutes and lesson progress are **not imported**. The import logs how many quiz sets and progress rows it dropped.
2. **Admin status ≠ group membership.** Roles (`elder`, `group_leader`) only open the area. A person is in a group only when an elder assigns them in **Groups admin › Leaders**, which creates a `CgMembers` row.
   - Granting a role, creating a group, and the import never create a membership.
   - "My group" appears only for groups you are assigned to.
   - An elder in no group sees every group in admin view, with the group's own name and an "Admin view" eyebrow.
   - An elder may also lead a group or be a plain participant (team role "Member").
   - The server computes `mine` / `label`, so the phone cannot fake it.
3. **Groups are managed in the app.**
   - Elders add groups (name, meets, area) with + in Groups admin, and edit them from there. A group's own leader can edit its details too.
   - **Remove group** asks for confirmation, then archives the group (soft delete). People, families, assignments, placements and guests are all kept.
   - Removed groups are listed in Groups admin with **Restore**.
   - There is no fixed group list or count. New groups start empty.

## Redeploy round (in this order)

1. Open the hub's Apps Script project. Paste the new `gas/Code.gs` over the old one and save.
2. Run **`setupCommunityGroups`**. It creates the 8 `Cg*` tabs in the hub Sheet and is safe to run again.
3. Set the old Sheet's ID: **Project Settings › Script properties › Add script property**.
   - Property: **`CG_IMPORT_SHEET_ID`**.
   - Value: the ID from the old Community Groups Sheet's URL (`/spreadsheets/d/<ID>/edit`).
   - Your Google account must be able to open that Sheet. The ID is never stored in the repo.
4. Run **`importCommunityGroups`**. Read the execution log: there is one summary line per tab, plus any ATTENTION lines (see below). It is safe to run again.
5. Run **`runTests()`**. It should end with `N/N tests passed`. If anything fails, send me the FAIL lines.
6. **Deploy › Manage deployments › Edit › Version: New version › Deploy.**
7. Push the front end (index.html, app.js, styles.css, sw.js) to GitHub Pages as usual. The new `sw.js` version makes phones pick it up.

## Mapping leaders after the import (how Cristian sets people up)

The import does **not** create People rows, roles or group assignments, and it does not copy the old sign-in codes. Old
leaders are listed in the new **`CgLegacyLeaders`** tab as a checklist: name, old group, old team role, whether they were an
admin, and a note. For each person:

1. **Add the person**: Me › People and roles › + (name and email). They sign in with the hub's emailed code.
2. **Set the role**: tick **Group leader** for a leader, support person or connector, or **Elder** for an elder. The role only
   opens Community Groups; it does not put anyone in a group.
3. **Assign the group**: Community Groups › Admin › **Leaders** › **+**. Pick the person, the group and their role in it
   (Leader, Support, Connector, or Member for a plain participant).
   - Group leaders with no group yet are listed at the top of that screen.
   - A person assigned without an area role gets a "No area role" pill, because they can't open the area until step 2 is done.

Elders who don't belong to a group need only step 1 and the Elder role (no assignment).

## What the import does with the old data (please sanity-check)

These are my inferences from the old app's front end (`docs/cg-reference/cg-leaders-index.html`). Its Apps Script and
Sheet layout were not in the repo. The import therefore matches tabs and columns **by header name** and logs anything it
skips. After the first run, check the log and the new tabs:

- **Tabs.** I expected one tab (or one `collection` value) each for `groups`, `leaders`, `pool`, `placements`, `guests`,
  `materials`, `lessons`, `progress` and `config`.
  - Close variants also work: People/Families/Households for the pool, Files/Resources for materials, Guide for lessons, Settings for config.
  - Columns can be flat, or an `id` column plus a JSON `data` column.
  - Any other tab is logged as "not a Community Groups collection".
- **Groups**: `name`, `meets`, `area`, `order`.
- **Pool = the church list from Planning Center.**
  - Each entry is a family (`kind: family`, `last`, `people: [{name, kid, age, phone, email}]`) or a person (`status`, `own`, `adultChild`, `from`).
  - In the hub this list is **import-only**: there is no live Planning Center sync for it. Re-run `importCommunityGroups` to refresh it from the old Sheet; edits to families happen there or in Planning Center.
- **Placements.** Assumed to be keyed by the family's pool id (`placements[poolId] = {groupId, status, by, at}`), so one family is in one group. I assumed `by` is the old leader id; the hub shows the old leader's name as "Added by".
  - Statuses `committed` / `reached` / `notnow` are kept. Anything else becomes `reached`.
  - If the old data had a family in two groups, only the first is imported and the second is counted as skipped.
- **Guests**: `groupId`, `name`, `contact`, `area`, `sunday`, `usher`, `note`, `status` (`new` / `reached` / `came`), `by`, `at`.
- **Materials**: `title`, `note`, `url`, `featured`. Entries that were **uploaded files** (`assetId`, no https link) can't come over, because the hub has no uploads.
  - They are imported with an empty link and shown **to elders only**, marked "Needs a link".
  - Share each file from Google Drive, then tap Edit in Guide and paste the link.
- **Lessons**: only `title`, `sub`, `body` and `order` are kept, as guide pages. `quiz`, `minutes` and `progress` are dropped and counted in the log.
- **Leaders → `CgLegacyLeaders` only.** Fields: `name`, `groupId`, `teamRole` (leader / support / connector), `isAdmin`.
  - `code` / `pin` / `ownerOnly` / `active` are read but never copied; the log says so.
  - **Ambiguity:** in the old app a person could be an admin *and* sit in a group. The hub can't tell whether that admin really belongs to the group, so no membership is created. The row's note starts "Ambiguous", and the log has an ATTENTION line with the count. Assign only the ones who really belong.
- **Config**: not imported (the hub has its own Settings).
- **Re-runs.**
  - Rows are matched by the old id.
  - A row you've changed in the hub (for example, a renamed group or an edited guest) is kept. The log calls these "kept".
  - Anything archived, removed or deleted in the hub is never brought back.

## Hub-consistent replacements (things that couldn't migrate as they were)

| Old app | Hub |
|---|---|
| Name + sign-in code, per-device remember | Hub emailed-code sign-in and device tokens (unchanged) |
| Lessons with quizzes and progress | Read-only guide pages (text only) |
| File uploads for materials | Drive / https links ("Needs a link" for old uploads) |
| Pool synced from Planning Center People | Church list filled by the import; refresh by re-running it |
| Admin flag on a leader | Elder role (People and roles). Group membership is assigned separately |

## Verification results (honest)

- **`runTests()`: not run.** It needs the Apps Script editor and the live Sheet, which I can't reach from here. The new Part
  2 cases are listed in `docs/api.md` › Tests. Please run it in step 5 above and send me any FAIL lines.
- **Syntax / unit checks: not run.** This shell wasn't allowed to run `node` (even `node --check` needed approval and
  wasn't available), so neither `app.js` nor `Code.gs` has been parsed by a tool. I checked them by careful reading
  only: every helper the new code calls exists with the signature used, braces and callbacks were re-read, and no
  reserved words are used as names.
- **`?mock=1` at 390 px, light and dark: not checked visually.** There is no browser in this environment. The screens
  use only existing hub classes and tokens plus a small CSS block, but **I have not seen them rendered**. Please open the
  URLs below on your phone, or in a desktop browser at 390 px, in both themes before deploying:
  - `?mock=1&screen=groups` (Lead Elder: no My group, admin view of every group)
  - `?mock=1&screen=groups&as=elder2` (an elder who leads Riverside)
  - `?mock=1&screen=group&as=leader` (Northside as its leader: team, families by status, contact links)
  - `?mock=1&screen=group` (the same group as an elder: "Admin view" eyebrow)
  - `?mock=1&screen=guide`, `?mock=1&screen=guidepage`, `?mock=1&screen=groups-admin`
  - `?mock=1&screen=groups&as=calendar` (group leader with no group yet)
  - add `&theme=dark` to each

## Phone test checklist (after the redeploy)

1. **Membership is separate.** Sign in as yourself (an elder in no group).
   - Community Groups shows no My group, but every imported group.
   - Opening a group says "Admin view" with the group's name.
   - In Admin › Leaders, assign yourself to one group as Member. Back on Community Groups, only that group now shows as My group.
2. **Leader flow.** Add a test person (Group leader role) in People and roles and assign them to a group. On a second phone, sign in as them:
   - They see only their group.
   - They can add a family from Add people and change its status.
   - They can log a new guest.
   - They can't see Admin.
3. **Groups and the guide.**
   - In Admin › Groups, add a group: it's empty and you're not in it.
   - Edit its name, then Remove it (confirm). It moves to Removed groups, and nobody was deleted. Restore it.
   - Open Guide and read an imported page.
   - If any material says "Needs a link", paste a Drive link via Edit.
