# Trinity Hub API

Single source of truth for the request/response shapes between `app.js` and `gas/Code.gs`.
Keep all three in lockstep. **Current build: Step 2** (sign-in + roles, Home, Me, People and roles).

## Transport

- One endpoint: the Apps Script web app `/exec` URL (`API` in `config.js`).
- `fetch(API, { method: "POST", body: JSON.stringify(payload), redirect: "follow" })`.
  **No `Content-Type` header** (a plain-text body avoids the CORS preflight Apps Script cannot answer).
- Request body: a JSON object `{ action, token?, ... }`. Omit `token` only for `requestCode` and `verifyCode`.
- Body larger than **32 KB** → `validation-error`.
- `action` must be in the server allowlist (Step 1: `requestCode`, `verifyCode`, `me`, `signOut`; Step 2: `getHome`,
  `updatePreferences`, `listPeopleAdmin`, `savePerson`, `deactivatePerson`, `revokeDevice`); anything else → `validation-error`.
- Every response is JSON: `{ ok: true, ... }` or `{ ok: false, error: "<code>", message?: "..." }`.
  `doPost` has a top-level try/catch, so the server never returns a Google HTML error page on purpose.
  If Google returns HTML anyway, the client's `res.json()` try/catch maps it to `bad-response`.
- `GET` on the `/exec` URL returns `{ ok: true, service: "trinity-hub-api" }` (health check only, no data).

## Error codes

| error | Meaning | Used by |
|---|---|---|
| `signed-out` | Token missing, unknown, revoked, expired (90-day sliding / 180-day absolute) or person inactive. Client clears its token and shows sign-in. | `me`, `signOut`, every Step 2 action |
| `invalid-code` | Code wrong, malformed, or (indistinguishably) the email isn't an active person. May include `triesLeft`. | `verifyCode` |
| `code-expired` | Latest code for this email is past 10 minutes, already used, or superseded. | `verifyCode` |
| `too-many-tries` | 5 wrong tries on the latest code; it is now dead (6th+ try also returns this). | `verifyCode` |
| `rate-limited` | 60-second resend cooldown, or 3 codes for this email in the last hour. Includes `retryAfterSec`. | `requestCode` |
| `busy` | Could not get the script lock within 10 s. Retry. | `requestCode`, `verifyCode`, `signOut`, `updatePreferences`, `savePerson`, `deactivatePerson`, `revokeDevice` |
| `validation-error` | Bad JSON, payload > 32 KB, unknown action, malformed email, or (Step 2) a bad field: empty name, unknown role, non-boolean flag, duplicate email. May include `field: "name" \| "email" \| "roles"`. | all |
| `server-error` | Unexpected exception caught by doPost's top-level try/catch. Retry. (Not in the spec's canonical list; added as the catch-all.) | all |
| `forbidden` | Signed in, but not a pastor (roles are re-read on every call). | `listPeopleAdmin`, `savePerson`, `deactivatePerson`, `revokeDevice` |
| `not-found` | The person `id` or `deviceId` doesn't exist. | `savePerson` (edit), `deactivatePerson`, `revokeDevice` |
| `cannot-remove-last-pastor` | The change would leave fewer than 1 active pastor (role removal or deactivation). | `savePerson`, `deactivatePerson` |

Client-only codes (never sent by the server, produced in `app.js`): `network` (fetch threw), `bad-response`
(response wasn't JSON), `not-configured` (`API` in config.js is still the placeholder).

## Shared shapes

```ts
Me = {
  id: string,               // People.id (UUID)
  name: string,
  email: string,            // normalized: trimmed, lower-case
  roles: Role[],            // subset of the allowlist, in stored order
  assignmentEmails: boolean
}
Role = "pastor" | "elder" | "group_leader" | "design" | "calendar"   // [] = Projects-only team member

Area = {
  key: "projects" | "shepherding" | "community_groups" | "design_requests" | "calendar" | "journey_class",
  title: string,            // "Projects", "Shepherding", "Community Groups", "Design requests", "Calendar", "Journey Class"
  state: "built" | "soon"   // "soon" = dimmed, non-tappable "Coming soon" tile
}
```

Areas come from the server `AREAS` config (spec Part 4), filtered by `areasForRoles_(roles)`, in this order:
Projects (everyone, built) · Shepherding (pastor, elder) · Community Groups (pastor, elder, group_leader) ·
Design requests (pastor, elder, design) · Calendar (pastor, elder, calendar) · Journey Class (pastor, elder).

## Step 1 actions

### `requestCode` (no token)

Request:
```json
{ "action": "requestCode", "email": "person@example.org" }
```

Success (identical whether or not the email belongs to an active person):
```json
{ "ok": true, "message": "If that email is on our list, a code is on its way." }
```

Errors:
```json
{ "ok": false, "error": "validation-error", "message": "Please enter a valid email address." }
{ "ok": false, "error": "rate-limited", "message": "Please wait a minute before asking for another code.", "retryAfterSec": 42 }
{ "ok": false, "error": "rate-limited", "message": "Too many codes requested. Please try again later.", "retryAfterSec": 1800 }
{ "ok": false, "error": "busy", "message": "The hub is busy. Please try again in a moment." }
```

Server behaviour:
- `email = input.trim().toLowerCase()`; `emailHash = HMAC(AUTH_SALT, "email:" + email)`.
- Inside the script lock: count Codes rows for `emailHash` created in the last 60 min → cooldown (newest < 60 s ago) and
  hourly cap (≥ 3) checks; mark any prior unused code `usedAt = now`; append the new Codes row
  (`codeHash = HMAC(AUTH_SALT, "otp:" + emailHash + ":" + salt + ":" + code)`, per-code hex `salt`, `expiresAt = now + 10 min`,
  `tries = 0`); prune Codes rows older than 1 hour.
- A Codes row is written for unknown emails too (the code is never sent), so rate limiting — and the reply — is the same.
- The email is sent after the lock is released, only for active people: subject `Your Trinity Hub code`, body
  `Your Trinity Hub code: 123456` / `It works for 10 minutes.` / `If you didn't ask for this, you can ignore it.`
  A mail failure is logged and does not change the reply.

### `verifyCode` (no token)

Request:
```json
{ "action": "verifyCode", "email": "person@example.org", "code": "123456", "label": "iPhone · Home Screen app" }
```
`label` is optional; the server strips control characters and `<>`, collapses whitespace and caps it at 60 chars.

Success:
```json
{
  "ok": true,
  "token": "43-char web-safe base64 device token",
  "me": { "id": "…", "name": "…", "email": "person@example.org", "roles": ["pastor"], "assignmentEmails": true },
  "areas": [ { "key": "projects", "title": "Projects", "state": "built" }, … ]
}
```

Errors:
```json
{ "ok": false, "error": "invalid-code", "message": "That code didn't match. Check your email and try again.", "triesLeft": 3 }
{ "ok": false, "error": "invalid-code", "message": "Enter the 6-digit code from your email." }
{ "ok": false, "error": "code-expired", "message": "That code has expired. Ask for a new code." }
{ "ok": false, "error": "code-expired", "message": "That code is no longer active. Ask for a new code." }
{ "ok": false, "error": "too-many-tries", "message": "Too many tries. Ask for a new code." }
{ "ok": false, "error": "validation-error", "message": "Please enter a valid email address." }
{ "ok": false, "error": "busy", "message": "The hub is busy. Please try again in a moment." }
```

Server behaviour (whole read-check-increment-or-mark-used flow inside the lock):
- Uses the newest Codes row for `emailHash`. Expired → `usedAt = now`, `code-expired`. Already used → `too-many-tries`
  if `tries ≥ 5`, else `code-expired`.
- Each attempt increments `tries`. Hash compare is constant-time. The 5th wrong try sets `usedAt` and returns `too-many-tries`.
- Correct code → `usedAt = now` (one use). If the email is not an active person → `invalid-code`.
- Creates a Devices row: `tokenHash = HMAC(AUTH_SALT, "tok:" + token)` (the token itself is never stored),
  `lastSeenAt = now`, `expiresAt = now + 90 days`, `revoked = FALSE`.
- Token = `base64EncodeWebSafe(SHA-256(uuid1 + uuid2 + uuid3))` without `=` padding.

Client: stores `token` in `localStorage["trinity_hub_v1_token"]`.

### `me`

Request:
```json
{ "action": "me", "token": "…" }
```

Success:
```json
{ "ok": true, "me": { …Me }, "areas": [ …Area ] }
```

Errors: `signed-out`, `validation-error`, `server-error`.

Server behaviour — `authenticate(token)` (runs for every action except `requestCode`/`verifyCode`):
- Finds the Devices row by `tokenHash` (constant-time compare), rejects if `revoked`, `now ≥ expiresAt`,
  or `now ≥ createdAt + 180 days`; joins People by `personId` and requires `active === TRUE`. Roles are re-read every call.
- At most once per 24 h it updates `lastSeenAt = now` and `expiresAt = min(now + 90 days, createdAt + 180 days)` under the
  lock; otherwise the read is lock-free. If the lock is busy the touch is skipped (the call still succeeds).

### `signOut`

Request:
```json
{ "action": "signOut", "token": "…" }
```

Success:
```json
{ "ok": true }
```

Errors: `signed-out` (token already dead — the client treats this as signed out too), `busy`.

Server sets `Devices.revoked = TRUE` for this device. The client clears `trinity_hub_v1_token` only after
`ok: true` or `signed-out`; on `busy`/`network` it keeps the token and shows a retry toast.

## Step 2 actions

Every Step 2 action needs `token` and runs `authenticate(token)` first (→ `signed-out` if it fails). Pastor-only
actions then check for the `pastor` role in the person's **current** People row (→ `forbidden`). Writes go through
`safeCell_()` inside the script lock, with `SpreadsheetApp.flush()` before the lock is released.

Step 2 shared shapes:

```ts
Device = {
  id: string,               // Devices.id (UUID) — never the token or tokenHash
  label: string,            // e.g. "iPhone · Home Screen app"
  createdAt: string,        // UTC ISO
  lastSeenAt: string,       // UTC ISO (updated at most once per 24 h)
  revoked: boolean
}
AdminDevice = Device & {
  expired: boolean,         // past the 90-day sliding or 180-day absolute limit
  current: boolean          // the device making this call
}
AdminPerson = {
  id: string, name: string,
  email: string,            // normalized
  roles: Role[],            // allowlist order
  active: boolean,          // false = deactivated; shown with an "Inactive" indicator
  assignmentEmails: boolean,
  createdAt: string, updatedAt: string,
  devices: AdminDevice[]    // live devices first, then by lastSeenAt (newest first)
}
TopProject = {
  id: string, title: string,
  dueDate: string,          // "YYYY-MM-DD" or ""
  done: number,             // done top-level, non-deleted tasks
  total: number,            // top-level, non-deleted tasks
  progress: number          // total === 0 ? 0 : done / total
}
RoleAreas = { role: Role | null, areas: Area[] }   // role null = people with no roles ("Everyone")
```

### `getHome`

Request:
```json
{ "action": "getHome", "token": "…" }
```

Success:
```json
{
  "ok": true,
  "me": { …Me },
  "areas": [ …Area ],
  "thisWeek": { "dueThisWeek": 3, "waiting": 2 },
  "topProject": { "id": "…", "title": "…", "dueDate": "2026-12-24", "done": 7, "total": 12, "progress": 0.5833 },
  "device": { …Device }
}
```
`topProject` is `null` when the person can see no active project. Empty Projects/Tasks tabs give
`thisWeek: { dueThisWeek: 0, waiting: 0 }` and `topProject: null`.

Errors: `signed-out`, `server-error`.

Server behaviour:
- "Today" is the calendar date in `Settings.timezone` (default `America/New_York`). Tasks with `deletedAt` set are ignored throughout.
- `dueThisWeek` counts the caller's tasks **and** subtasks (`assigneeId === me.id`) with status `open` or `waiting`, in
  projects with status `active`, with `dueDate` ≤ today + 7 days (overdue included). Subtasks whose parent is `done`,
  or whose parent is missing or deleted, are skipped.
- `waiting` counts the caller's tasks and subtasks with status `waiting` in active projects. Subtasks whose parent is missing or deleted are skipped.
- `topProject`: among active projects the caller can see (pastors and elders see all of them; everyone else sees projects they own or
  have a non-deleted task or subtask in), the earliest `dueDate`. Projects with no due date come last; ties and
  no-date projects go to the most recently `updatedAt`. Progress is computed over top-level, non-deleted tasks (spec Part 5).
- `device` is the calling device (for "This device" on Me). It is an addition to the spec's `{me, areas, thisWeek, topProject}`.
- The client boots with `getHome` (it authenticates and returns `me` + `areas`), so one call loads any screen.

### `updatePreferences`

Request:
```json
{ "action": "updatePreferences", "token": "…", "assignmentEmails": false }
```

Success:
```json
{ "ok": true, "me": { …Me } }
```

Errors:
```json
{ "ok": false, "error": "validation-error", "message": "assignmentEmails must be true or false." }
```
plus `signed-out`, `busy`.

Server behaviour: always updates the **caller's own** People row (`assignmentEmails`, `updatedAt`). Any `id` /
`personId` in the payload is ignored, so a person can never change someone else's setting. Logs
`person.preferences` (targetType `person`, detail `assignmentEmails=on|off`).
Client: the Me toggle flips straight away, then reverts and shows a toast if the call fails.

### `listPeopleAdmin` (pastor only)

Request:
```json
{ "action": "listPeopleAdmin", "token": "…" }
```

Success:
```json
{
  "ok": true,
  "people": [ …AdminPerson ],
  "emailQuota": { "remaining": 1320, "warning": false },
  "roles": ["pastor", "elder", "group_leader", "design", "calendar"],
  "roleAreas": [
    { "role": "pastor", "areas": [ …Area ] },
    { "role": "elder", "areas": [ …Area ] },
    { "role": "group_leader", "areas": [ …Area ] },
    { "role": "design", "areas": [ …Area ] },
    { "role": "calendar", "areas": [ …Area ] },
    { "role": null, "areas": [ { "key": "projects", "title": "Projects", "state": "built" } ] }
  ]
}
```

Errors: `signed-out`, `forbidden`.

Server behaviour:
- `people`: every People row, active and inactive, sorted with active people first and then by name. Each person
  includes all their Devices rows (revoked and expired included) without `tokenHash`.
- `emailQuota.remaining` = `MailApp.getRemainingDailyQuota()`; `warning` = `remaining < 300` (80% of the 1,500/day
  Workspace quota used). If the quota call throws: `{ remaining: null, warning: false }`.
- `roleAreas` ("What each role sees") is generated from the server `AREAS` config with `areasForRoles_([role])`.
  The client merges roles that see the same areas into one row (e.g. "Pastor, elder").

### `savePerson` (pastor only)

Add (no `id`):
```json
{ "action": "savePerson", "token": "…", "name": "New Person", "email": "new.person@example.org", "roles": ["design"] }
```

Edit:
```json
{ "action": "savePerson", "token": "…", "id": "…", "name": "New Person", "email": "new.person@example.org", "roles": ["design", "calendar"] }
```

Reactivate (the client sends the person's stored name/email/roles):
```json
{ "action": "savePerson", "token": "…", "id": "…", "name": "…", "email": "…", "roles": [], "active": true }
```

`active` is optional (boolean). If you leave it out on an edit, the person's active state doesn't change. New people start
`active: true`, `assignmentEmails: true`. A pastor cannot set someone else's `assignmentEmails`; only that person can, with `updatePreferences`.

Success:
```json
{ "ok": true, "person": { …AdminPerson }, "revokedDevices": 0 }
```

Errors:
```json
{ "ok": false, "error": "validation-error", "message": "Please enter a name.", "field": "name" }
{ "ok": false, "error": "validation-error", "message": "Please enter a valid email address.", "field": "email" }
{ "ok": false, "error": "validation-error", "message": "Someone already uses that email.", "field": "email" }
{ "ok": false, "error": "validation-error", "message": "Roles must come from: pastor, elder, group_leader, design, calendar.", "field": "roles" }
{ "ok": false, "error": "validation-error", "message": "active must be true or false." }
{ "ok": false, "error": "not-found", "message": "That person was not found." }
{ "ok": false, "error": "cannot-remove-last-pastor", "message": "There must always be at least one active pastor." }
{ "ok": false, "error": "forbidden", "message": "Only pastors can do that." }
```
plus `signed-out`, `busy`.

Server behaviour:
- `name`: control characters and `<>` stripped, whitespace collapsed, required, capped at 80 chars.
- `email`: `trim().toLowerCase()`, must look like an email, and must be **unique across all People rows** (active and inactive).
- `roles`: must be an array of allowlist strings. Duplicates are removed and roles are stored in allowlist order (`roles` column, comma-separated).
- Last-pastor guard: if the person is an active pastor now and wouldn't be after the edit (role removed, or
  `active: false`), and there's no other active pastor → `cannot-remove-last-pastor`. Nothing is written.
- Email change: every unused Codes row for the **old** email's hash gets `usedAt = now`. The person's devices
  are revoked, except the calling device when pastors edit their own email.
- `active` true → false through `savePerson` revokes all of that person's devices (same as `deactivatePerson`).
- Log: `person.add` / `person.update`, targetType `person`, `targetId` = `affectedPersonId` = person id. The detail
  lists what changed (`name`, `email`, `roles=…`, `active=…`, `revokedDevices=n`) and **never includes email addresses**.

### `deactivatePerson` (pastor only)

Request:
```json
{ "action": "deactivatePerson", "token": "…", "id": "…", "preview": true }
```
With `preview: true`, nothing changes: the server runs the last-pastor guard and returns the counts so the
confirm step can show them. Leave out `preview` (or set it to `false`) to deactivate.

Success (preview):
```json
{ "ok": true, "preview": true, "alreadyInactive": false, "activeOwnedProjects": 1, "openAssignedTasks": 3 }
```

Success (deactivate):
```json
{ "ok": true, "activeOwnedProjects": 1, "openAssignedTasks": 3, "revokedDevices": 2, "person": { …AdminPerson } }
```

Errors: `validation-error` (missing id), `not-found`, `cannot-remove-last-pastor`, `forbidden`, `signed-out`, `busy`.

Server behaviour:
- Sets `People.active = FALSE` (the row is **never deleted**), updates `updatedAt`, and revokes all of that person's devices immediately.
  Calling it on someone already inactive is allowed (it re-revokes any live devices).
- `activeOwnedProjects` = Projects with `ownerId` = person and status `active`. `openAssignedTasks` = non-deleted Tasks rows
  (tasks and subtasks) assigned to them with status other than `done`, in active projects.
- Log: `person.deactivate`, targetType `person`, detail `revokedDevices=n`.
- If pastors deactivate themselves (allowed when another active pastor remains), their own token stops working; the client signs out.

### `revokeDevice` (pastor only)

Request:
```json
{ "action": "revokeDevice", "token": "…", "deviceId": "…" }
```

Success:
```json
{ "ok": true, "device": { …Device, "current": false }, "signedOutSelf": false }
```

Errors: `validation-error` (missing deviceId), `not-found`, `forbidden`, `signed-out`, `busy`.

Server behaviour: sets `Devices.revoked = TRUE` (no-op if it already is). Logs `device.revoke`, targetType `device`,
`targetId` = device id, `affectedPersonId` = the device's person. `signedOutSelf: true` means the caller revoked their own
device; the client then clears its token and shows sign-in.

### Log actions written in Step 2

| action | targetType | detail |
|---|---|---|
| `person.preferences` | `person` | `assignmentEmails=on\|off` |
| `person.add` | `person` | `roles=…` |
| `person.update` | `person` | changed fields, e.g. `email; roles=pastor,elder; revokedDevices=1` |
| `person.deactivate` | `person` | `revokedDevices=n` |
| `device.revoke` | `device` | `revoked` / `already revoked` |

These are admin logs: Step 3's `getUpdates` must never return them.

## Client routes (Step 2)

Hash routes: `#home`, `#projects`, `#updates`, `#me`, `#people`. Any other hash (e.g. Step 3's `#project/{id}`) shows Home
without rewriting the hash, so it survives sign-in. `#people` is guarded: people who aren't pastors are redirected to `#me` (and
the server refuses anyway). Projects and Updates are empty-state placeholders until Step 3.

## Client storage (localStorage, all namespaced `trinity_hub_v1_`)

| Key | Value |
|---|---|
| `trinity_hub_v1_token` | Device token (live mode) |
| `trinity_hub_v1_last_email` | Last email typed on this phone (prefills the email field) |
| `trinity_hub_v1_mock_token`, `trinity_hub_v1_mock_email` | `?mock=1` only; kept apart from the real token |

## Mock mode (`?mock=1`)

`app.js` answers the four Step 1 actions from fixtures without calling the network:
any well-formed email → generic `requestCode` reply; code `123456` → signed in as "Sample Pastor"
(roles pastor, elder, design); any other code → `invalid-code` with `triesLeft: 4`.
Extra params for visual checks: `&screen=code` (code-entry step), `&screen=home` (bare home),
`&theme=dark` / `&theme=light` (force a colour scheme).

Step 2 additions: fixtures for `getHome`, `updatePreferences`, `listPeopleAdmin`, `savePerson`, `deactivatePerson` and
`revokeDevice` (in-memory, reset on reload; placeholder people at `@example.org` only). Screens:
`&screen=home|projects|updates|me|people` (signs in with the mock token and opens that route). `&screen=home` now shows the
real Home. Other switches:
- `&as=pastor|elder|design|member`: who you are (default `pastor`, "Sample Pastor"). Use `&as=design` to check the
  design-team Home. With `&as=design&screen=people` you're sent to Me by the route guard.
- `&empty=1`: an empty This week card (`dueThisWeek: 0`, `waiting: 0`, `topProject: null`).
- `&quota=ok`: hides the low-quota banner (by default the fixture has 240 left, so the banner shows).
- `&fail=prefs`: `updatePreferences` answers `busy`, to check the toggle revert + toast.
The mock pastor is the only active pastor, so removing their own pastor role shows `cannot-remove-last-pastor`.

## Tests (`runTests()` in gas/Code.gs)

Run from the Apps Script editor. `TEST_MODE = true` routes every email into `sentEmails[]` (no quota used);
a test clock offset simulates time passing. All test rows use the `__test__` prefix and `cleanupTestData_()` runs in `finally`.

Step 1 cases (implemented): wrong code · expired code · 6th try blocked · 4th code/hr rate-limited (plus 60 s cooldown) ·
prior code invalidated on resend · revoked token rejected · deactivated user token rejected · formula-injection string
escaped. Also: identical reply for unknown email, one-use code, only tokenHash stored, 90-day expiry, areas per role,
crypto sanity (6-digit codes, 43-char tokens, HMAC domain separation, constant-time compare), label cap.

Step 2 cases (implemented): non-pastor `savePerson` refused (`forbidden`) · non-pastor changing roles refused
(row unchanged) · non-pastor `listPeopleAdmin` / `deactivatePerson` / `revokeDevice` refused · last-pastor
self-demotion refused (`cannot-remove-last-pastor`), also via `active: false`, `deactivatePerson` and its preview · a pastor
may self-demote while another active pastor remains, and loses admin access immediately · duplicate email rejected
(active row, inactive row, on edit, case-insensitive) · `updatePreferences` cannot change another person's setting and
requires a boolean · deactivated person's token rejected (Step 1 case, kept) and deactivation revokes all devices, keeps the
row and returns counts (preview changes nothing) · email edit invalidates pending codes and revokes devices (own email
edit keeps the calling device) · `revokeDevice` signs the device out and logs targetType `device` · `getHome` zeros/null
on empty data, `dueThisWeek` (≤ today+7 incl. overdue, skips done-parent subtasks, deleted tasks, archived projects),
`waiting`, `topProject` progress and visibility · `listPeopleAdmin` shape, quota status, role config, no token hashes ·
validation (name, email, roles) · `not-found` for unknown ids · Log rows use targetType `person` with no email in the detail.

Test isolation: while `TEST_MODE` is on, the last-pastor guard counts only `__test__` people, so the tests never depend on
(or touch) the real pastor rows. Step 2 tests also seed `__test__` Projects/Tasks rows; `cleanupTestData_()` removes
them along with `__test__` People, Codes, Devices and Log rows.

Pending for Step 3 (project suite, not built yet): design-team person requesting unassigned project refused ·
non-editor assignee assigning subtask to outsider refused · duplicate assignment email suppressed.
