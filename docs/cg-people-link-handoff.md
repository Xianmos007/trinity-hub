# Community Groups: people linking and family roles (handoff)

Built Dec 16, 2026 from the approved design consult (`build-cg-people-link-consult.log`): **both stop points in one build**.
Nothing was committed, pushed or deployed. **Nothing was executed either** (see "What I could not run or verify").

This file is published with the repo (GitHub Pages serves `docs/`), so it uses placeholders instead of real names:
"Person A", "Person B" and "Family P" stand for the people you named for the test. Substitute the real ones on your phone.

## Changed files

| File | What changed |
|---|---|
| `gas/Code.gs` | **Needs pasting and a new deployment version.** `personId` trailing column on `CgHouseholdPeople`; new `cgLinkHouseholdPerson` (elder) and `cgSetFamilyRole` (elder + the group's leader); `cgCanAssign_`, `CG_ASSIGN_TEAM_ROLES = ['leader']`, `CG_MEMBER_MAX_PER_HOUR = 10`, new message constants; account-create path pulled out of `savePerson_` into `personIdentity_` / `emailTaken_` / `createPerson_` (savePerson behaves as before); `teamRole` on every group-screen person, `id` + `linked` on the manage path only; `canAssignRoles` in the group summary; editor functions `linkCgPeopleByEmail(dryRun)` and `linkCgPeopleByEmailApply()`; new `runTests()` cases. |
| `app.js` | Team badges in the family list, role sheet (Leader / Support / Connector / Member / None), "Link to hub account" picker (elders), mock handlers for both actions plus fixture ids / links. |
| `index.html` | New `cgRoleSheet` section (static markup, no people data). CSP unchanged. |
| `styles.css` | Small additions for the tappable name, badge and role segments (existing colour variables only, so light and dark both follow the theme). |
| `sw.js` | `CACHE` bumped to `trinity_hub_shell_v6`. Still shell-only; API still network-only. |
| `docs/api.md` | Tab column, actions, permissions, `canAssignRoles` and the new person fields, `rate-limited` row, log actions, `cgSetFamilyRole` rules, the refresh rule, `linkCgPeopleByEmail`, tests, mock mode. |
| `CLAUDE.md` | Community Groups rule reworded for leader delegation (as approved), plus this handoff in the file list. |
| `docs/cg-people-link-handoff.md` | This file. |

## What was built

**Stop point 1 (elder)**
- `CgHouseholdPeople.personId`: a pointer to a `People.id`, or blank. No migration step: the next Community Groups call adds the column to the existing tab. Linking never changes email, roles or devices and never creates a membership.
- `cgLinkHouseholdPerson {householdPersonId, personId | ""}`: elders link or unlink by hand (for Person A, whose hub email differs from the church list). Refuses children, removed people and inactive accounts.
- `cgSetFamilyRole {groupId, householdPersonId, teamRole}`: role from the family list. The email and name for a new account always come from the church list on the server; the request has no email field. Children (flag, or age under 18) are refused for everyone, elders included. No email, a shared email, an inactive account and a same-name unlinked account are refused (elders are sent to the link picker for the last one). A new account gets only `group_leader`; an existing account only ever gains `group_leader`. Writes go People, then link, then `CgMembers`.
- UI: tap an adult's name in a family card to open the role sheet; the badge next to a name shows the team role (only for a linked, active account with a live membership in that group). Elders also see Link / Unlink in the sheet.

**Stop point 2 (leader delegation)**
- `cgCanAssign_`: elder, or the group's own leader (`CG_ASSIGN_TEAM_ROLES`). A leader may set support / connector / member / none for adults placed in their own group. A leader may not assign `leader`, touch a leader's row, their own row or an elder's row, use an inactive account, create an account when the duplicate-name check fires, or use `cgLinkHouseholdPerson`. Support and connectors cannot assign.
- Rate limit: non-elders get 10 new `CgMembers` rows per hour (removed rows count; changing an existing role does not); `rate-limited` with `retryAfterSec`.
- `canAssignRoles` in the group summary drives the UI (presentation only; the server enforces everything).
- `CLAUDE.md` rule reworded as approved.

**One-time linker:** `linkCgPeopleByEmail(dryRun)`. It links a live adult only when the email is on exactly one live adult row and exactly one active `People` row has it. It never creates accounts. Logging is counts only. Run from the editor with no argument it is a **dry run**; `linkCgPeopleByEmailApply()` is the real run (the editor's Run button cannot pass an argument).

Security batch 1 rules are unchanged: members stay read-only, `cgCanManage_`, `withLock_` + `updateRow_` / `safeCell_` on every write, the `__test__` reservation, no names or emails in logs.

## Cristian's backend round (in this order)

1. Paste `gas/Code.gs` into the Apps Script editor (replace the whole file) and save. No new Apps Script service, so `appsscript.json` needs no change.
2. Project Settings › Script properties › add `ALLOW_TESTS` = `true`.
3. Run `runTests()` and read the execution log. Everything should be `PASS`; paste any `FAIL` lines back to me. (Expect the new cases to be named `cg link:` and `cg role:`.)
4. **Delete** the `ALLOW_TESTS` property.
5. Deploy › Manage deployments › Edit › Version: **New version** › Deploy. (Needed before the phone can use the new actions.)
6. Optional, once the family list looks right:
   1. Run `linkCgPeopleByEmail` (no argument = dry run). Read the log line: counts only (`wouldLink`, `sharedEmail`, `noAccount`, …). Nothing is written.
   2. If the counts look sensible, run `linkCgPeopleByEmailApply`. It links only the unambiguous matches. Everything else stays for an elder to link by hand.
7. Push the front end (`app.js`, `index.html`, `styles.css`, `sw.js`, docs) when you are ready; phones pick up the new shell because `CACHE` changed.

## 3-step phone test

You are an elder, so the elder path covers everything below. Open Community Groups, then the group that holds the families.

1. **Link Person A.** Open Family A's card, tap Person A's name. The role sheet opens with "Not linked to a hub account yet". Tap **Link to hub account**, search for their hub account, tap **Link**. The sheet now says "Linked" and "Uses their linked hub account". Then pick **Support**. Check: a "Support" badge next to Person A, and nothing changed for them in Me › People and roles except the Group leader role if they had neither it nor Elder.
2. **Assign Person B from the family.** In the same family card tap Person B (no hub account yet), pick **Support**. Check: the toast says a hub account was made from the church list email; a "Support" badge appears; Me › People and roles has a new person with **only** the Group leader role; no email was sent (they sign in the normal way with that email). Tap Person B again and change to **Connector**, then back: the badge follows and there is still one account.
3. **Connector from Family P, and badge check.** Make sure Family P is placed in the group (Add people if not). Tap an adult in Family P, pick **Connector**. Check: badge appears. Also check a child's name is **not** tappable. As a last check, open the group as a plain member if you have one (a `member` sees the badges but no tap targets, phones or emails).

**Leader-side check (if you can):** sign in as the group's real leader on a phone. They should see the same sheet with **no Leader option and no Link controls**; assigning support / connector / member should work; trying Person A's own row, another leader or an elder should be refused with a message. Support and connector team members should not see tappable names at all. For a look without real accounts: `?mock=1&as=elder`, `?mock=1&as=leader` and `?mock=1&as=cgmember` (placeholder families; in Northside Alex Sample is pre-linked to "Group Member" and shows a Member badge).

## What I could not run or verify

- **Nothing was executed.** The shell in this session blocked running `node`, so I could not even syntax-check `gas/Code.gs` or `app.js`, and Apps Script is not available here. Everything was written by careful reading against the existing code. Treat the first `runTests()` as the real check: a syntax error would show up as the paste failing to save, or `runTests` not starting.
- **`runTests()` has not run.** The new cases (child refused, removed person / household not placed refused, no / shared email refused, existing email links, inactive refused, new account gets only `group_leader` and roles kept, membership written and updated not duplicated, link never creates a membership, plain member gets `teamRole` with no `id` or contacts, leader guardrails, support / connector refused, rate limit at 11, group they don't lead refused, name-duplicate refused for non-elders, logs without names or emails, and the linker dry / real run) are written but unproven. I tweaked one existing log check so it also ignores `householdPersonId=<uuid>` (a UUID can contain "555").
- **No 390px light / dark visual check.** The mock handlers and the role sheet are untested in a browser. The segment control for five roles wraps onto two rows at 390px by design; I have not seen how it looks.
- **Real church-list behaviour is unknown.** Shared family emails and same-name accounts will make some rows need an elder to link by hand; the dry run's counts will tell you how many.
- `linkCgPeopleByEmail` and `cgSetFamilyRole` count a shared email slightly differently, as the consult specified: the linker counts adults only, the action counts every live person on the list (children included).
- **Heads-up (not changed):** the repo root is published too, and `build-cg-people-link-consult.log` / `build-cg-people-link-prompt.txt` mention real first names. Consider moving them out of the published branch (they are not under `docs/`, so the CLAUDE.md `docs/` rule did not cover them).
