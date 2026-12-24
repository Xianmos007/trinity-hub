# Trinity Hub

Phone web app (PWA) for Trinity's pastors, elders and teams. Static front end on GitHub Pages (main / root); Google Apps Script (gas/Code.gs) + private Google Sheet as the back end.

Read docs/spec.md before any work. Build strictly in the order of Part 8 and stop at every stop point for Cristian to test on his phone.

## Repo Layout
Root (/): index.html, styles.css, app.js, config.js, manifest.webmanifest, sw.js, icons/
Backend: gas/Code.gs
Docs & references: docs/spec.md, docs/api.md (maintain as single source of truth), docs/design-reference/ (7 screen HTML files unpacked from Cristian's design canvas export; scripts stripped and sample names made neutral in security batch 1, layout unchanged), docs/reference-styles.css, docs/cg-reference/ (retired: the old Community Groups app was replaced with a plain retirement note in security batch 1; never restore it), docs/*-handoff.md (stop-point handoffs; Part 2 = docs/cg-handoff.md; security batch 1 = docs/security-batch1-handoff.md; Journey Class = docs/journey-handoff.md; people linking = docs/cg-people-link-handoff.md; Shepherding = docs/shepherding-handoff.md)
Journey Class (Dec 11, 2026): elder-only, demo data only (made-up "Demo …" people, demo = TRUE) until the hub is on the church subdomain; no real names, phones, emails or notes in code, seed data, tests or docs. Capabilities live in JC_CAPS (widen there, server-side).
Shepherding (Dec 18–19, 2026; docs/shepherding-handoff.md): elder-only, demo data only, fresh start (no old data imported). Capabilities live in SH_CAPS; the four tabs (This week, Follow-ups & prayer, All families, Journey Class) keep the old page's wording and colours. Never promote Shepherding off demo data without Cristian.
Preaching Calendar (Dec 19, 2026; docs/preaching-calendar-handoff.md): elder-only, read-only (`getPreaching`; `PREACHING_AREA_ROLES`), an hourly sync of the owner's Preaching_Calendar Google Sheet into the PreachingCalendar tab, off until the Script Property PREACHING_SHEET_ID is set (the id never goes in code or docs/). It is the one place that opens another spreadsheet (`preachingReadSource_`), which the "no openById" rule below otherwise forbids: the owner asked for it explicitly, but the scope decision (widen / copy the tab in with PREACHING_SHEET_ID = "local" / one-time import) is still open and appsscript.json has not been widened. Do not widen the scope or add any other openById/openByUrl without Cristian.
GitHub Pages publishes the whole branch, docs/ included: never add scripts, endpoints, real names or other PII to anything under docs/.

## Non-Negotiable Rules
- Static files never hold people, emails, roles, or project data (config.js with API and APP_NAME is safe to commit).
- Every gas/Code.gs action except requestCode and verifyCode authenticates the device token, joins People to verify active === TRUE, and checks server-side role/project permissions. Never rely on hiding UI.
- Never use Math.random() or crypto.getRandomValues() in Apps Script; use the Utilities.getUuid() + SHA-256 / HMAC-SHA256 recipe in docs/spec.md Part 3.
- Never set Content-Type: application/json on fetch(API, ...) (plain-text POST avoids GAS CORS preflight). Wrap doPost in top-level try/catch returning JSON.
- Escape every Sheet write through safeCell_() (formula injection protection) and call SpreadsheetApp.flush() before lock.releaseLock().
- Never use innerHTML with user-supplied data; use textContent / createElement. Keep sw.js shell-only (network-only for API).
- Match docs/design-reference/ and docs/reference-styles.css exactly. Support ?mock=1 to verify every screen at 390px in light & dark mode.
- No file uploads (share Drive / https links instead). Shepherding (Dec 18, 2026, replaces the old "no shepherding or private care data anywhere" rule) is elder-only, enforced on the server per action (SH_AREA_ROLES / SH_CAPS), and demo data only (made-up "Demo Family 01" etc., demo = TRUE) until the final subdomain decision and the Planning Center switch-on: never enter, seed, import or commit a real family, phone, email or care note anywhere (code, tests, seed data, docs, mock fixtures). Every Shepherding read and write is recorded in ShAudit (actorId + time + ids only, never note or prayer text). Planning Center: only the read-only Calendar feed that already shipped (docs/api.md), plus the Journey Class sync and the Shepherding roster sync / Elder Notes push-back, all built but OFF until Cristian enables them after the subdomain move (JOURNEY_PC_SYNC_ENABLED, SHEPHERDING_PC_SYNC_ENABLED, SHEPHERDING_PC_PUSH_ENABLED; never turn any on or seed real people yourself); Community Groups' church list is what the finished one-time import left in CgHouseholds, not a live Planning Center sync. importCommunityGroups() was removed in security batch 1 (Cristian approved): do not bring back any code that opens another spreadsheet (SpreadsheetApp.openById / openByUrl), since the project now runs on the spreadsheets.currentonly scope.
- Community Groups (Part 2): roles open the area, but group membership is only an explicit CgMembers row created by an elder, or (Cristian approved, Dec 16, 2026) by the group's own leader for support / connector / member (never leader) from an adult on the church list placed in that group (cgSetFamilyRole; CG_ASSIGN_TEAM_ROLES). Never derive membership from roles or from a personId link, and never create it on group creation or import. A leader never changes a leader's, their own or an elder's row, never reactivates an account, and is capped at CG_MEMBER_MAX_PER_HOUR; the account email always comes from the church list on the server, never from the browser. No lessons or quizzes; groups are added and archived in the app, never hardcoded. Only elders and a group's leader / support / connector may manage it (picker, place, status, remove, guests; cgCanManage_); a plain team "member" views it without phones, emails, guest contact or notes.

## Security Batch 1 Rules (Dec 11, 2026; docs/security-batch1-handoff.md)
- runTests() refuses to run unless the Script Property ALLOW_TESTS is "true"; tell Cristian to set it only for his test round and delete it after. Test cleanup deletes exactly the ids the run created (never a __test__ prefix sweep), and the save actions refuse names / emails / titles starting with __test__.
- Links stored by the hub are https:// only.
- Sign-in: requestCode writes Codes rows only for active people (unknown emails use the CacheService counters); keep the per-email (60 s / 3 per hour / 10 per day) and global (60 per 10 min) limits and the identical generic reply. Elder devices last 30 days sliding / 90 absolute.
- updateRow_ writes a row in one setValues call; keep every value going through safeCell_.
- Any new Apps Script service must also be added to the explicit oauthScopes in the project manifest (appsscript.json), or it will fail with an authorization error.
- Fonts (Cristian's pick, Dec 24, 2026): the system font on each device, set by --sans and --quote in styles.css. No font files in the repo and none loaded at runtime. This replaces the Step 4 rule to self-host Source Serif 4 and DM Sans. The look on main since cache v12 (plain headings, no repeated small labels, Shepherding in the hub's style with shorter tab names) is approved by Cristian and wins over docs/design-reference/ and docs/reference-styles.css.

## Stop-Point Handoff (Required at End of Each Step)
End every stop point with:
- Changed files list.
- Whether gas/Code.gs needs redeployment (remind Cristian: Deploy › Manage deployments › Edit › Version: New version › Deploy).
- Verification results (runTests() cases + ?mock=1 390px light/dark check).
- A 3-step phone test checklist for Cristian.
