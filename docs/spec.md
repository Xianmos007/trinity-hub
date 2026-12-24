# Build spec: Trinity Team Hub, part 1

One phone app for Trinity's elders and teams. One sign-in, and each person sees the areas for their roles. Part 1 builds the base everything else plugs into: sign-in, people and roles, the home screen with role-based tiles, and Projects (projects, tasks, subtasks, assignees).

Put this file in the repo at docs/spec.md. A starter CLAUDE.md is at the end.

Visual references (added by Cristian in Part 9 Step 0 before build starts):

docs/design-reference/ — PNG exports of all 7 "Trinity Team Hub" phone screens.
docs/reference-styles.css — base CSS copied from xianmos007/cg-leaders (tokens, shadows, dark mode, reduced motion, high contrast).

Quota facts in Part 3 were checked against Google's Apps Script quota page on Dec 9, 2026.

---

## Part 1. What part 1 is (and isn't)

**In part 1**

- Sign-in with a 6-digit code emailed once per phone. The phone then stays signed in.
- People and roles, managed by elders inside the app.
- Home screen with tiles shown by role.
- Projects: create a project, break it into tasks and subtasks, assign people, set due dates, track progress.
- Updates feed (recent project/task assignments and changes the person is allowed to see).
- Email to a person when a task or subtask is assigned to them.

**Not in part 1** (tiles show as dimmed, non-tappable "Coming soon" for the right roles)

- Shepherding, Community Groups (stays separate in Part 1), Design requests, Calendar, Journey Class areas.
- Any Planning Center reading or writing.
- File uploads.
- Push notifications.
- Drag-and-drop task reordering.

**Rule for every part:** no shepherding or other private care data goes into part 1. (Superseded for Part 3, Dec 18, 2026: Shepherding is built, **elder-only and demo data only** until the final subdomain decision and the Planning Center switch-on. No real family, phone, email or care note is ever entered, seeded or committed before then.)

---

## Part 2. Stack, repo layout & API contract

Same pattern as the Community Groups app, so it costs nothing and Cristian already knows how to run it.

- **Front end:** static HTML/CSS/JS on GitHub Pages (xianmos007.github.io/trinity-hub/ for now; designed to move to a dedicated custom subdomain/org before Part 3 Shepherding). Installable as a PWA (Add to Home Screen). Plain JS modules; no framework or build step.
- **Back end:** a Google Apps Script web app bound to a private Google Sheet under Cristian's Google Workspace account.
  - Deploy as: Execute as **Me**, Who has access **Anyone**. Every call is checked in code (Part 4). The Sheet itself is never shared.
  - Calls: `fetch(API, {method: "POST", body: JSON.stringify(payload), redirect: "follow"})`. Never set Content-Type: application/json (a plain-text body avoids a CORS preflight that Apps Script cannot answer).
  - Top-level try/catch in doPost must always return ContentService.createTextOutput(JSON.stringify(...)).setMimeType(ContentService.MimeType.JSON). Never let uncaught exceptions return a Google HTML error page; on the client, wrap res.json() in try/catch to show a clean retry message if Google returns HTML.
  - Never use Session.getActiveUser() or cookie auth. Reject payloads > 32 KB. Validate action against an explicit allowlist.
- **Static security & zero embedded data:**
  - Static files never hold names, emails, projects, or roles.
  - Keep API and APP_NAME (default "Trinity Hub") in one file, config.js (safe to commit).
  - Namespace all localStorage keys with trinity_hub_v1_ (since xianmos007.github.io is currently shared with cg-leaders).
  - Include a strict `<meta http-equiv="Content-Security-Policy">` (no unsafe-inline scripts). Always render user-supplied text via textContent / createElement — never innerHTML.

**Repo layout (GitHub Pages served from main / root)**

```
index.html
styles.css
app.js
config.js               # API, APP_NAME
manifest.webmanifest
sw.js                   # Step 4: shell-only cache; API is strictly network-only
icons/                  # 180x180 apple-touch-icon + 192/512 PWA icons
gas/Code.gs             # Apps Script backend (pasted into Sheets Apps Script editor)
docs/spec.md            # this file
docs/api.md             # maintained by Claude Code as single source of truth
docs/design-reference/  # 7 screen PNGs (provided by Cristian)
docs/reference-styles.css
```

### API contract

Every request is a JSON object {action, token?, ...} (omit token only for requestCode and verifyCode). Every response is {ok: true, ...} or {ok: false, error: "<code>", message?: "…"}.

Canonical error codes: signed-out, forbidden, invalid-code, code-expired, too-many-tries, rate-limited, busy, not-found, validation-error, cannot-remove-last-elder.

Actions by build step (bundle screen reads to avoid Apps Script's 30-concurrent-execution limit):

- Step 1: requestCode, verifyCode, me, signOut
- Step 2: getHome (returns me, areas, thisWeek, topProject), updatePreferences (self-toggle assignmentEmails), listPeopleAdmin (elder only: people + devices + email quota status), savePerson (elder only: add/edit), deactivatePerson (elder only), revokeDevice (elder only)
- Step 3: listDirectory (active {id, name} only for assignee picker), listProjects, getProject (project + tasks + subtasks + directory), saveProject, saveTask, updateTaskStatus, deleteTask, getUpdates

Claude Code must document exact request/response shapes in docs/api.md as each step is built and keep app.js and gas/Code.gs in lockstep with it.

---

## Part 3. Sign-in (emailed code)

### Flow

1. Person types their email and taps **Email me a code**.
2. Script normalizes email = input.trim().toLowerCase(). If it belongs to an active person, it makes a 6-digit code and emails it. The reply is always identical whether or not the email exists: "If that email is on our list, a code is on its way."
3. Person enters the 6-digit code. If valid (and person is still active), the script creates a device token and returns it with the person's profile, roles, and areas.
4. Phone stores the token in localStorage (trinity_hub_v1_token) and sends it in every call.

### Rules & Apps Script crypto recipe

Apps Script V8 has no crypto.getRandomValues() and Math.random() is not cryptographically secure. Use Utilities.getUuid() (Java SecureRandom, 122 bits/UUID) + Utilities.computeDigest / Utilities.computeHmacSha256Signature (always mask signed bytes with & 0xff):

- 6-digit code: SHA-256 of two UUIDs → unsigned 32-bit int (((b[0]&0xff)<<24)|((b[1]&0xff)<<16)|((b[2]&0xff)<<8)|(b[3]&0xff)) >>> 0 with rejection sampling (< 4294000000) % 1000000, zero-padded to 6 digits.
- Device token (32 bytes): Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, uuid1 + uuid2 + uuid3)).replace(/=+$/, '').
- Hashing & secret: Store a 32-byte AUTH_SALT in Script Properties (generated by initHub(); fail closed by throwing if empty). Hash with HMAC-SHA256 and domain separation:
  - emailHash = HMAC(AUTH_SALT, "email:" + normEmail)
  - codeHash = HMAC(AUTH_SALT, "otp:" + emailHash + ":" + codeSalt + ":" + code) (per-code random salt column)
  - tokenHash = HMAC(AUTH_SALT, "tok:" + token)
  - Compare hashes using a constant-time loop.
- Code rules: Valid 10 minutes, 5 tries, one use, max 1 active code per email (requesting a new code invalidates any prior unused code for that emailHash). Wrap the entire read-check-increment-or-mark-used flow in verifyCode inside LockService. On success, expiry, or 5th try, set usedAt = now (and prune rows > 1 hour old).
- Rate limit: Max 3 codes per email per hour, plus a 60-second resend cooldown. Count recent Codes rows (last 60 min) for that emailHash inside LockService rather than relying on volatile CacheService.
- Device tokens: 90-day sliding / 180-day absolute max lifetime. Store only tokenHash. Throttle lastSeenAt/expiresAt updates to at most once per 24 hours so normal reads stay lock-free. Sanitize and cap label to 60 chars. signOut sets Devices.revoked = TRUE server-side before the client clears localStorage.
- Locking: Always use LockService.getScriptLock().tryLock(10000) (return {ok: false, error: "busy"} if false). Call SpreadsheetApp.flush() inside try before lock.releaseLock() in finally.
- Email & Workspace quota: Send via MailApp.sendEmail(email, subject, body, {name: APP_NAME, noReply: true}).
  - Subject: Your Trinity Hub code
  - Body: Your Trinity Hub code: 123456 (clean colon format for iOS Mail autofill), "It works for 10 minutes.", "If you didn't ask for this, you can ignore it."
  - Workspace quota is 1,500 recipients/day. Check MailApp.getRemainingDailyQuota() directly: show an admin warning in People and roles when remaining quota < 300 (20% left), and automatically pause Part 7 assignment emails below 20% so sign-in codes always succeed.

---

## Part 4. Roles, areas and permissions

Roles (a person can have zero or more; validated against this allowlist): elder, group_leader, design, calendar (empty roles = Projects-only team member)

Elder role merge (Cristian, Dec 10, 2026): at Trinity elders and pastors are the same office, so there is no separate "pastor" role. "elder" is the top role and holds every permission that used to be pastor-only. People rows saved before the merge may still store "pastor"; the server reads it as "elder" (normalize on read) and writes back only normalized roles the next time the person is saved. "pastor" is not accepted from clients (savePerson → validation-error).

### Areas, and which roles see each tile

| Area | Roles that see it | State |
|---|---|---|
| Projects | elder, plus anyone invited to a project (owns one, or is assigned a task/subtask in a non-archived one) | Built |
| Shepherding | elder | Built (Dec 18–19, 2026; elder-only, demo data only until the subdomain move and the Planning Center switch-on; see docs/shepherding-handoff.md) |
| Community Groups | elder, group_leader | Coming soon (separate in Part 1) |
| Design requests | elder, design | Built (Part 4, pulled forward) |
| Calendar | elder, calendar | Built (Part 4, pulled forward) |
| Journey Class | elder | Built (Dec 11, 2026; demo data only until the subdomain move; see docs/journey-mini-spec.md) |
| Preaching | elder | Built (Dec 19, 2026; read-only copy of the owner's Preaching_Calendar sheet, synced hourly; see docs/preaching-calendar-handoff.md) |

Keep this table in one server config object; the server returns each person's area list after sign-in and the front end only draws what it's given.

### Permission rules (enforced on the server on every call)

- Every call except requestCode and verifyCode runs authenticate(token) which joins Devices + People, verifying revoked !== TRUE, not expired, and People.active === TRUE, loading fresh roles every time. Otherwise return {ok: false, error: "signed-out"}.
- People & roles:
  - Only elders call listPeopleAdmin, savePerson, deactivatePerson, and revokeDevice.
  - Self-preference carve-out: any signed-in user may call updatePreferences to toggle their own assignmentEmails.
  - Directory split: listDirectory (for assignee pickers) returns only {id, name} for active === TRUE people — never emails, roles, or inactive rows.
  - Last-elder guard: the church must always keep at least one active elder. Reject any role edit or deactivation that would leave < 1 active elder (cannot-remove-last-elder). A row still storing the legacy "pastor" role counts as an elder.
  - Email uniqueness & edits: enforce unique normalized email across all People rows (active + inactive). Editing a person's email invalidates their pending Codes and revokes their other Devices.
  - Deactivation: revokes all devices immediately. Never delete People rows (so historical names resolve with an (inactive) indicator). Reject assigning tasks/projects to inactive people. deactivatePerson returns {activeOwnedProjects, openAssignedTasks} counts so the UI can warn the elder to reassign.
- Journey Class (Dec 11, 2026): elder-only, enforced on the server per capability (terms, schedule, attendance, invite, claimsAdmin, students, contact, interviews, childcare), all elder today and kept in one table (JC_CAPS) so a future teacher role is a config change. Phones, emails, households and children are only ever sent to callers with the contact capability. Archived terms are read-only. Planning Center sync is built but off (JOURNEY_PC_SYNC_ENABLED) until the subdomain move. Details: docs/api.md › Journey Class.
- Shepherding (Dec 18, 2026): elder-only, enforced on the server on every action (authenticate → SH_AREA_ROLES → the capability in SH_CAPS: view, care, notes, prayer, invites, contact; all elder today, one table so widening later is a config change). Phones and emails are only sent to callers with `contact`. Demo data only until the subdomain move. Every read and write by an elder writes an ShAudit row (actorId, time, ids; never note or prayer text) before data is returned or changed. Elder devices: 30-day sliding / 90-day absolute; a new-device sign-in emails the person. Planning Center roster sync and Elder Notes / Prayer Request push-back are built but OFF (Script Properties). Details: docs/api.md › Shepherding.
- Preaching (Dec 19, 2026): elders only (`PREACHING_AREA_ROLES`), read-only in the app (one action, `getPreaching`; no write action exists). The data is a copy of the owner's Preaching_Calendar Google Sheet made by an hourly sync, off until the Script Property `PREACHING_SHEET_ID` is set. Reading another spreadsheet needs a wider OAuth scope than `spreadsheets.currentonly`; that decision is the owner's / Austin's and is not made in the code (docs/preaching-calendar-handoff.md). Details: docs/api.md › Preaching Calendar.
- Design requests & Calendar (Part 4): see docs/part4-mini-spec.md. Design: elder or design sees and submits; requester, assignee or elder edits; requester or elder deletes. Calendar: elder or calendar sees, adds, edits and deletes events.
- Projects & tasks:
  - Elders create projects and see all non-archived projects.
  - Projects access is invitation-only for everyone else (Cristian's rule, Dec 9, 2026): a person with no project involvement does not get the Projects area at all — the server leaves Projects out of their areas list (so no tile and no Projects tab) until they own a project or are assigned a task/subtask in one. The Updates tab follows the same rule, since its feed only contains project/task changes. Being assigned is the invitation; the Part 7 assignment email is how they learn of it.
  - Everyone else sees only non-archived projects they own or have a non-deleted task or subtask in.
  - Project owner and elders edit anything in the project, assign tasks/subtasks to any active person, and soft-delete tasks. (Before the Dec 10 Elder role merge this was "owner and pastors", with non-owner elders read-only; elders now hold the former pastor permissions.)
  - Non-editor assignees may only: (a) change status on tasks/subtasks assigned to them (updateTaskStatus, field-whitelisted), and (b) add subtasks under their own top-level task assigned only to themselves or left unassigned (cannot assign to outsiders, preventing unauthorized project access).
  - Updates (Log): return only targetType IN ('project', 'task') where projectId is in the caller's currently visible non-archived projects. Never return admin logs (person, device, settings) in Updates.

---

## Part 5. Data (Sheet tabs & invariants)

One tab per table, header row in row 1 (frozen), IDs from Utilities.getUuid().

- Formula-injection guard: Route every Sheet write through safeCell_(v) that trims, caps length, and prefixes ' if /^[\s\t\r\n]*[=+\-@]/.test(s). Format text/ID/date columns as Plain Text (@) in initHub().
- Dates: Timestamps (createdAt, updatedAt, doneAt, deletedAt, expiresAt, lastSeenAt, at, usedAt) are UTC ISO-8601 strings (YYYY-MM-DDTHH:mm:ss.sssZ). Calendar due dates (dueDate) are plain-text YYYY-MM-DD. Normalize Date objects on read (v instanceof Date ? …).
- Booleans: Parse flexibly (v === true || String(v).toUpperCase() === "TRUE").

### Sheet tabs

- **People:** id, name, email, roles, active, assignmentEmails, createdAt, updatedAt
- **Codes:** id, emailHash, codeHash, salt, createdAt, expiresAt, tries, usedAt
- **Devices:** id, tokenHash, personId, label, createdAt, lastSeenAt, expiresAt, revoked
- **Projects:** id, title, notes, ownerId, dueDate, status (active | done | archived), createdAt, updatedAt
- **Tasks:** id, projectId, parentId, title, notes, assigneeId, notifiedAssigneeId, dueDate, status (open | waiting | done), order, doneAt, deletedAt, createdAt, updatedAt
- **Log:** id, at, actorId, action, targetType (project | task | person | device | settings), targetId, projectId, affectedPersonId, detail
- **Settings:** key, value (seeded by initHub(): timezone e.g. America/New_York, app_url, app_name)
- **Shepherding (Dec 18, 2026):** ShFamilies, ShPeople, ShCare, ShWeeks, ShPrayer, ShNotes, ShRecentPrayer, ShCandidates, ShInvites, ShAudit, created by setupShepherding() or lazily on first use (after the elder check). Demo flag on every data row; soft deletes via deletedAt; ShAudit is append-only (columns in docs/api.md › Shepherding).
- **Journey Class (Dec 11, 2026):** JcTerms, JcWeeks, JcProspects, JcStudents, JcChildren, JcAttendance, JcChildcare, JcVolunteers, created by setupJourney() (columns in docs/api.md › Journey Class). Every row has a demo flag; Log rows use targetType journey and carry ids only.

### Task, subtask & progress invariants

- 1-level-deep subtasks: Server verifies on create/edit that if parentId is set, parent exists, parent.parentId === "", parent.projectId === task.projectId, parentId !== task.id, and a reparented task has no children.
- Soft-delete: deleteTask sets deletedAt = now (owner/elders only) and cascades to subtasks. Exclude deletedAt !== "" from all lists, progress, and visibility checks.
- Progress: total === 0 ? 0 : done / total over non-deleted top-level tasks (parentId === ""). Subtask counter on a task card shows doneSubtasks of totalSubtasks. Parent status is explicit (not auto-completed by subtasks).
- doneAt: Set to now when transitioning to done; clear to "" when reopening to open or waiting.
- order: Sequential integer scoped per (projectId, parentId) (max + 1 on create; sort order ASC, createdAt ASC).
- Log performance: getUpdates reads only the last 500 rows of Log, filters by visibility, and returns the newest 50. Never write emails, codes, or tokens to detail.

---

## Part 6. Screens and look

Match docs/design-reference/ (7 screens) and reuse classes/tokens from docs/reference-styles.css.

- **Sign-in:** welcome card ("One sign-in for every team"), email field, Email me a code, then a 6-box code entry (Sign in, plus Resend code and Change email). Use a single `<input inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="6">` styled over 6 visual slots (or 6 inputs with full paste/autofill distribution + backspace). Note: "You stay signed in on this phone." When opened in iOS Safari (not standalone PWA), add a subtle hint: "Already signed in on your Home Screen app? Open Trinity Hub from there."
- **Home:** top bar (hub mark, "Trinity · Team Hub", avatar), welcome card with name and role pills, dark This week card:
  - Due this week: count of my open/waiting tasks & subtasks (in active projects, excluding subtasks whose parent is done) with dueDate <= today + 7 days (including overdue, in Settings.timezone).
  - Waiting: count of my status="waiting" tasks & subtasks in active projects.
  - Top project: active visible project with earliest dueDate (fallback: most recently updated; clean empty state if none).
  - Your areas 2-column tile grid. "Coming soon" tiles are dimmed and not tappable.
- **Projects:** title bar with round + (elders only), segmented control Mine / All / Done (All only for elders):
  - Mine: active projects I own or have tasks/subtasks in.
  - All: all active projects (elders).
  - Done: done projects I can see. (archived projects are hidden from lists & Home.)
  - Project cards: title, due date, owner, progress bar, assignee avatar stack (distinct {owner} ∪ {task/subtask assignees}), "x of y".
- **Project detail:** back button, dark header card (title, due date, owner, people count, progress, edit button for owner/elders), Tasks list. Each task: round check, title, due date, status pill (Waiting in amber), assignee chip; tap to expand subtasks with their own checks; Add task button (owner/elders). Bottom sheets for add/edit project, task, and subtask (title, assignee picker, due date, status, notes; delete button inside edit sheet for owner/elders; non-editor assignees only see status toggle and Add subtask).
- **People and roles** (elders only, under Me): 80% email-quota warning banner (when remaining < 300), people list with role pills, + to add, tap to edit roles, deactivate (shows active projects/tasks warning count), and see/revoke devices (by deviceId, showing label, createdAt, lastSeenAt). Below it, "What each role sees" from server config.
- **Me:** name, roles, email, Assignment emails toggle (on/off), this device, Sign out, and People and roles link for elders.
- **Updates:** chronological feed of recent project/task assignments and changes across the user's visible projects; tapping an item opens that project (#project/{id}); clean empty state if none.
- **Bottom bar:** floating pill tab bar (Home, Projects, Updates, Me) with env(safe-area-inset-bottom) padding so it never overlaps the iPhone home indicator or list bottom.

### Mobile latency, deep links & PWA UX

- Deep links: support #project/{id} hash routing, preserved across sign-in.
- Latency (GAS 1.5–4s): optimistic toggle on task/subtask checkmarks (revert + toast on error); disable submit buttons with inline spinner during in-flight POSTs; skeleton loaders on initial screen loads.
- PWA / iOS: `<meta name="apple-mobile-web-app-capable" content="yes">`, `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`, apple-touch-icon (180×180 PNG), display=swap on Google Fonts, and a minimal shell-only sw.js in Step 4 (caches static shell only; strictly network-only for API) + offline banner with Retry.

### Design tokens (copy from docs/reference-styles.css)

- bg #f4f5f3, card #fff, ink #14201c, ink2 #36433e, muted #56625d, line #e1e6e3
- brand #1d4a3f, accent #2c7a5f, sage #d6eadf, sage2 #e9f3ee, on-brand #d7e6df, mint #9fd8bd
- amber-bg #f6e7c4, amber #6b4600, amber-label #7d5200, grey-bg #e5e8e6, grey #4a5450
- Radii 28 / 22 / 16 / 12, pill buttons 999px, shadows, dark mode, reduced motion, and high contrast exactly as in docs/reference-styles.css.
- Fonts: the device's system font (since Dec 24, 2026; before that Source Serif 4 and DM Sans). Touch targets >= 44px. Real `<button>`, `<a>`, `<label>`.

---

## Part 7. Emails besides sign-in

- Task assigned: sent to the assignee when a task or subtask is assigned to them (not to yourself).
- Subject: New task: {task}
- Body: project, task, due date, who assigned it, and "Open Trinity Hub from your Home Screen to view this task (or open in browser: {app_url}#project/{projectId})."
- One email per assignment: tracked via Tasks.notifiedAssigneeId.
- Send only if assigneeId is non-empty, assigneeId !== actorId, assigneeId !== notifiedAssigneeId, assignee is active with assignmentEmails === TRUE, and MailApp.getRemainingDailyQuota() >= 300.
- Always set notifiedAssigneeId = assigneeId on assign (even on self-assign or opt-out) so a later unrelated edit never triggers a surprise email. Clear notifiedAssigneeId = "" if unassigned.
- Wrap MailApp.sendEmail in its own try/catch after the Sheet write so an email error never fails a task save.

---

## Part 8. Build order, stop points & tests

Stop after each step so Cristian can test on his phone. Claude Code must also support a local ?mock=1 fixture mode in app.js so it can visually verify every screen at 390px wide (light & dark mode) without hitting live Apps Script.

- **Step 1 — Sheet + script + sign-in:** initHub(name, email), all 7 tabs/headers, requestCode, verifyCode, me, signOut, crypto/HMAC/locking, runTests() auth suite, Sign-in screen, bare Home showing "Signed in as …". **Stop.**
- **Step 2 — Roles + Home + Me + People and roles:** getHome, updatePreferences, listPeopleAdmin, savePerson, deactivatePerson, revokeDevice, area tiles, Me screen (with email toggle & sign-out), admin screen (with 80% quota banner & device revoke). **Stop.**
- **Step 3 — Projects + Updates + assignment emails:** listDirectory, listProjects, getProject, saveProject, saveTask, updateTaskStatus, deleteTask, getUpdates, Projects/Detail/Updates screens, optimistic toggles, assignment emails, full runTests() RBAC suite. **Stop.**
- **Step 4 — Polish:** PWA manifest, icons (hub mark: four rounded squares on #1d4a3f), iOS meta tags, shell-only sw.js, dark mode, empty states, error/offline messages, full 390px light+dark audit. **Stop.**

### Stop-point handoff format (for Muse / Claude Code)

At every stop point, report:

- Files created/modified.
- GAS redeploy required? (Yes — paste gas/Code.gs and use Deploy › Manage deployments › Edit › Version: New version › Deploy or No).
- Automated checks passed (runTests() list + ?mock=1 390px light/dark check).
- 3-step phone test checklist for Cristian.

### Tests (runTests() in gas/Code.gs)

- Route all email sends through sendEmail_(to, subject, body, opts) which logs to an in-memory sentEmails[] array when TEST_MODE = true (never burns real email quota).
- Prefix all test IDs/emails with __test__ and run cleanup in try { ... } finally { cleanupTestData_(); } so production tabs are never polluted even on failure.
- Required test cases: wrong code, expired code, 6th try blocked, 4th code/hr rate-limited, prior code invalidated on resend, revoked token, deactivated user token rejected, non-elder changing roles refused, last-elder self-demotion refused, stored legacy "pastor" role read as elder and refused in savePerson, design-team person requesting unassigned project refused, non-editor assignee assigning subtask to outsider refused, formula-injection string escaped, duplicate assignment email suppressed.

---

## Part 9. What Cristian does himself

- Before starting: export the 7 design-canvas PNGs into docs/design-reference/ and copy cg-leaders's base CSS into docs/reference-styles.css in the new trinity-hub repo.
- Google Sheet & Apps Script (Workspace account): create the private Google Sheet, open Extensions › Apps Script, paste gas/Code.gs, run initHub("Cristian ...", "your@workspace-email") once from the editor (creates all 7 tabs/headers, generates AUTH_SALT, seeds your elder row, and triggers OAuth approval).
- First deploy only: Deploy › New deployment › Web app (Execute as Me, Who has access Anyone). Copy the /exec URL into config.js (API) and into Settings.app_url in the Sheet (once GitHub Pages is live).
- Important for Steps 2–4: whenever gas/Code.gs changes, update via Deploy › Manage deployments › Edit (pencil) › Version: New version › Deploy so the /exec URL never changes.
- GitHub Pages: create xianmos007/trinity-hub, push repo, enable GitHub Pages from main / root.
- Optional Gmail filter: in your Workspace Gmail, add a filter for from:me subject:"Your Trinity Hub code" → Delete it (keeps OTPs out of your Sent folder).

---

## Part 10. Later parts (for planning only, don't build)

- Part 2: move Community Groups in (its Sheet data and screens become the Community Groups area).
- Part 3: move Shepherding in, so elders no longer need a Claude login (move hosting to a dedicated subdomain/org before Part 3). Care notes keep going to Planning Center's Elder Notes as now. **Built Dec 18–19, 2026 as elder-only, demo data only, fresh start (no old data); real data waits for the subdomain move and the Planning Center switch-on. See docs/shepherding-handoff.md.**
- Part 4: Design requests (request form, take/assign, file links in a shared Drive folder, later attach to Planning Center Services plans), Calendar, Journey Class.

---

## Starter CLAUDE.md

```markdown
# Trinity Hub

Phone web app (PWA) for Trinity's elders and teams. Static front end on GitHub Pages (main / root); Google Apps Script (gas/Code.gs) + private Google Sheet as the back end.

Read docs/spec.md before any work. Build strictly in the order of Part 8 and stop at every stop point for Cristian to test on his phone.

## Repo Layout
Root (/): index.html, styles.css, app.js, config.js, manifest.webmanifest, sw.js, icons/
Backend: gas/Code.gs
Docs & references: docs/spec.md, docs/api.md (maintain as single source of truth), docs/design-reference/ (7 PNGs), docs/reference-styles.css

## Non-Negotiable Rules
- Static files never hold people, emails, roles, or project data (config.js with API and APP_NAME is safe to commit).
- Every gas/Code.gs action except requestCode and verifyCode authenticates the device token, joins People to verify active === TRUE, and checks server-side role/project permissions. Never rely on hiding UI.
- Never use Math.random() or crypto.getRandomValues() in Apps Script; use the Utilities.getUuid() + SHA-256 / HMAC-SHA256 recipe in docs/spec.md Part 3.
- Never set Content-Type: application/json on fetch(API, ...) (plain-text POST avoids GAS CORS preflight). Wrap doPost in top-level try/catch returning JSON.
- Escape every Sheet write through safeCell_() (formula injection protection) and call SpreadsheetApp.flush() before lock.releaseLock().
- Never use innerHTML with user-supplied data; use textContent / createElement. Keep sw.js shell-only (network-only for API).
- Match docs/design-reference/ and docs/reference-styles.css exactly. Support ?mock=1 to verify every screen at 390px in light & dark mode.
- No Planning Center calls, file uploads, or shepherding data in Part 1.

## Stop-Point Handoff (Required at End of Each Step)
End every stop point with:
- Changed files list.
- Whether gas/Code.gs needs redeployment (remind Cristian: Deploy › Manage deployments › Edit › Version: New version › Deploy).
- Verification results (runTests() cases + ?mock=1 390px light/dark check).
- A 3-step phone test checklist for Cristian.
```
