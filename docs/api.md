# Trinity Hub API

Single source of truth for the request/response shapes between `app.js` and `gas/Code.gs`.
Keep all three in lockstep. **Current build: Step 3** (sign-in + roles, Home, Me, People and roles, Design requests,
Calendar with the Planning Center feed, and now Projects, tasks/subtasks, Updates and assignment emails). Step 4 (PWA
polish) is not built yet.

## Transport

- One endpoint: the Apps Script web app `/exec` URL (`API` in `config.js`).
- `fetch(API, { method: "POST", body: JSON.stringify(payload), redirect: "follow" })`.
  **No `Content-Type` header** (a plain-text body avoids the CORS preflight Apps Script cannot answer).
- Request body: a JSON object `{ action, token?, ... }`. Omit `token` only for `requestCode` and `verifyCode`.
- Body larger than **32 KB** → `validation-error`.
- `action` must be in the server allowlist (Step 1: `requestCode`, `verifyCode`, `me`, `signOut`; Step 2: `getHome`,
  `updatePreferences`, `listPeopleAdmin`, `savePerson`, `deactivatePerson`, `revokeDevice`, `listMyDevices` (security
  batch 1); Part 4: `listDesignRequests`,
  `saveDesignRequest`, `updateDesignStatus`, `deleteDesignRequest`, `listEvents`, `saveEvent`, `deleteEvent`; Step 3:
  `listDirectory`, `listProjects`, `getProject`, `saveProject`, `saveTask`, `updateTaskStatus`, `deleteTask`,
  `getUpdates`; Part 2 `cg*` and Journey Class `journeyGet` / `jc*` actions, see their sections; Shepherding (Dec 18–19):
  `shepherdingGet`, `shSetCare`, `shSaveNote`, `shSavePrayer`, `shSetInvite`; Preaching Calendar (Dec 19): `getPreaching`,
  read-only); anything else → `validation-error`.
- Every response is JSON: `{ ok: true, ... }` or `{ ok: false, error: "<code>", message?: "..." }`.
  `doPost` has a top-level try/catch, so the server never returns a Google HTML error page on purpose.
  If Google returns HTML anyway, the client's `res.json()` try/catch maps it to `bad-response`.
- `GET` on the `/exec` URL returns `{ ok: true, service: "trinity-hub-api" }` (health check only, no data).

## Error codes

| error | Meaning | Used by |
|---|---|---|
| `signed-out` | Token missing, unknown, revoked, expired (90-day sliding / 180-day absolute; **elders 30-day sliding / 90-day absolute**) or person inactive. Client clears its token and shows sign-in. | `me`, `signOut`, every Step 2, Part 4 and Step 3 action |
| `invalid-code` | Code wrong, malformed, or (indistinguishably) the email isn't an active person. May include `triesLeft`. | `verifyCode` |
| `code-expired` | Latest code for this email is past 10 minutes, already used, or superseded. | `verifyCode` |
| `too-many-tries` | 5 wrong tries on the latest code; it is now dead (6th+ try also returns this). | `verifyCode` |
| `rate-limited` | `requestCode`: 60-second resend cooldown, 3 codes for this email in the last hour, 10 in the last 24 hours, or 60 codes across all emails in the last 10 minutes. `cgPlace`: a non-elder added 15 families in the last hour. `cgSetFamilyRole`: a non-elder created 10 new team assignments in the last hour (removed ones count). Includes `retryAfterSec`. | `requestCode`, `cgPlace`, `cgSetFamilyRole` |
| `busy` | Could not get the script lock within 10 s (also: couldn't lock to create a missing DesignRequests/Events tab). Retry. | `requestCode`, `verifyCode`, `signOut`, `updatePreferences`, `savePerson`, `deactivatePerson`, `revokeDevice`, every Part 4 action, Step 3 writes |
| `validation-error` | Bad JSON, payload > 32 KB, unknown action, malformed email, or a bad field: empty name, unknown role, non-boolean flag, duplicate email (Step 2); empty title, bad date/time, end before start, bad link (https only), inactive assignee, unknown status (Part 4); inactive owner/assignee, bad subtask parent, task change or delete in an archived project (Step 3); a name, email or title starting with `__test__` (reserved for runTests, security batch 1). May include `field`. | all |
| `server-error` | Unexpected exception caught by doPost's top-level try/catch. Retry. (Not in the spec's canonical list; added as the catch-all.) | all |
| `forbidden` | Signed in, but the person's **current** roles don't allow it (roles are re-read on every call): not an elder (Step 2 admin), no area role (Part 4), not allowed to edit/delete that request, no elder/calendar role when changing the calendar; no Projects access, not part of that project, or not its owner/an elder (Step 3). `message` says who may. | `listPeopleAdmin`, `savePerson`, `deactivatePerson`, `revokeDevice`, every Part 4 and Step 3 action |
| `not-found` | The `id` / `deviceId` doesn't exist (or the request/event/task is soft-deleted). | `savePerson` (edit), `deactivatePerson`, `revokeDevice`, Part 4 edit/status/delete actions, Step 3 `getProject` and writes |
| `cannot-remove-last-elder` | The change would leave fewer than 1 active elder (role removal or deactivation). A row still storing the legacy `pastor` role counts as an elder. (Was `cannot-remove-last-pastor` before the Dec 10 Elder role merge.) | `savePerson`, `deactivatePerson` |

Client-only codes (never sent by the server, produced in `app.js`): `network` (fetch threw), `bad-response`
(response wasn't JSON), `not-configured` (`API` in config.js is still the placeholder).

## Shared shapes

```ts
Me = {
  id: string,               // People.id (UUID)
  name: string,
  email: string,            // normalized: trimmed, lower-case
  roles: Role[],            // subset of the allowlist, in allowlist order (a stored legacy "pastor" comes back as "elder")
  assignmentEmails: boolean
}
Role = "elder" | "group_leader" | "design" | "calendar"   // [] = Projects-only team member
```

**Elder role merge (Dec 10, 2026).** Elders and pastors are one office at Trinity, so there is no `pastor` role; `elder`
is the top role. The server normalizes on read: a People row whose `roles` cell still holds `pastor` (rows written before
the merge) is treated as `elder` everywhere (`Me.roles`, areas, admin checks, last-elder guard, `AdminPerson.roles`).
`savePerson` writes back only normalized roles, so the legacy value disappears from the Sheet the first time that person
is saved. Clients can't send `pastor`: `savePerson` refuses it as an unknown role (`validation-error`, `field: "roles"`).

```ts

Area = {
  key: "projects" | "updates" | "shepherding" | "community_groups" | "design_requests" | "calendar" | "journey_class" | "preaching",
  title: string,            // "Projects", "Updates", "Shepherding", "Community Groups", "Design requests", "Calendar", "Journey Class", "Preaching"
  state: "built" | "soon",  // "soon" = dimmed, non-tappable "Coming soon" tile
  inviteOnly?: true         // only in listPeopleAdmin.roleAreas: "Projects (if invited)"
}
```

Areas come from the server `AREAS` config (spec Part 4), in this order:
Projects (invite) · Updates (invite) · Shepherding (elder, **built**, Dec 18–19, 2026; demo data only) · Community Groups (elder, group_leader, **built**) ·
Design requests (elder, design, **built**) · Calendar (elder, calendar, **built**) · Journey Class (elder, **built**, Dec 11, 2026) ·
Preaching (elder, **built**, Dec 19, 2026; read-only).

**Areas rule (Projects invitation-only, spec Part 4 Dec 9 patch).** `verifyCode`, `me` and `getHome` build `areas` with
`areasFor_(person)`. Role-based areas come from the roles. `"projects"` and `"updates"` are included **only when
`hasProjectAccess_(person)`** is true:
- the person has role `elder` (including a stored legacy `pastor`), **or**
- owns a project whose status isn't `archived` (active **or** done), **or**
- is the assignee of a non-deleted task/subtask in a project that isn't `archived`.

Otherwise both are left out, so the client draws no Projects tile and no Projects/Updates tabs. A person with no roles
and no project involvement gets `areas: []`. Areas are recomputed on every call, so being assigned a task (the
"invitation") makes Projects appear on the next `getHome`/`me`. `"updates"` is a tab, never a Home tile.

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
{ "ok": false, "error": "rate-limited", "message": "Too many codes requested today. Please try again tomorrow.", "retryAfterSec": 40000 }
{ "ok": false, "error": "rate-limited", "message": "Sign-in is very busy right now. Please try again in a few minutes.", "retryAfterSec": 300 }
{ "ok": false, "error": "busy", "message": "The hub is busy. Please try again in a moment." }
```

Server behaviour (security batch 1, Dec 2026):
- `email = input.trim().toLowerCase()`; `emailHash = HMAC(AUTH_SALT, "email:" + email)`.
- Inside the script lock, in this order:
  1. Per-email limits on this email's request times: cooldown (newest < 60 s ago) → hourly cap (≥ 3 in 60 min) →
     daily cap (≥ 10 in 24 h). Request times come from the Codes rows for an active person's email, or from a small
     CacheService record for any other email (see below).
  2. Global cap: Codes rows + unknown-email requests created in the last 10 minutes ≥ 60 → `rate-limited`
     ("Sign-in is very busy…"). Same for known and unknown emails.
  3. **Active person:** mark any prior unused code `usedAt = now`; append the new Codes row
     (`codeHash = HMAC(AUTH_SALT, "otp:" + emailHash + ":" + salt + ":" + code)`, per-code hex `salt`,
     `expiresAt = now + 10 min`, `tries = 0`).
     **Unknown / inactive email:** **no Codes row is written** and nothing is sent. The cache record
     (`th_rc_e_<emailHash>` = `{t: [request times, last 24 h], c: {created, expires, tries, used}}`, ≤ 12 times kept) and a
     global list (`th_rc_global`, ≤ 60 times) stand in for the row, so every limit and every `verifyCode` answer is the same
     as for a known email. Cache entries expire 6 hours after their last write (CacheService maximum).
  4. Prune Codes rows older than 24 hours (kept that long for the daily cap) with batched deletes (`deleteWhere_`, one
     `deleteRows` per contiguous run, spare rows kept under the frozen header).
- The reply is the same generic message for every email (unless rate-limited / busy / bad format, which also don't
  depend on whether the email is on the list).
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
  "me": { "id": "…", "name": "…", "email": "person@example.org", "roles": ["elder"], "assignmentEmails": true },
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
- Uses the newest Codes row for `emailHash` created in the last hour (rows are now kept 24 h for the daily cap). For an
  unknown email the cache record from `requestCode` stands in for the row and goes through the same states (tries, expiry,
  used) but never matches, so the replies (`triesLeft`, `code-expired`, `too-many-tries`) are identical. No row and no
  cache record → `invalid-code`.
- Expired → `usedAt = now`, `code-expired`. Already used → `too-many-tries` if `tries ≥ 5`, else `code-expired`.
- Each attempt increments `tries`. Hash compare is constant-time. The 5th wrong try sets `usedAt` and returns `too-many-tries`.
- Correct code → `usedAt = now` (one use). If the email is not an active person → `invalid-code`.
- Creates a Devices row: `tokenHash = HMAC(AUTH_SALT, "tok:" + token)` (the token itself is never stored),
  `lastSeenAt = now`, `expiresAt = now + 90 days` (**elders: 30 days**), `revoked = FALSE`.
- Logs `auth.signin` (targetType `device`, targetId = device id, detail `label=<device label>`; never the code, token or
  email) and prunes dead Devices rows (revoked, or past their sliding / absolute limit).
- After the lock: emails the person **"New sign-in to Trinity Hub"** with the device label and the time (hub timezone)
  and a pointer to Me › Your devices. No code, token or link. Skipped when the daily email quota is below 300 (the same
  guard as assignment emails), so sign-in codes keep their share. A mail failure never fails the sign-in.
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
- Finds the Devices row by `tokenHash` (constant-time compare); joins People by `personId` and requires
  `active === TRUE`. Roles are re-read every call. Lifetimes depend on the **current** roles: elders 30-day sliding /
  90-day absolute, everyone else 90-day sliding / 180-day absolute (security batch 1). Rejects if `revoked`,
  `now ≥ expiresAt`, `now ≥ lastSeenAt + sliding`, or `now ≥ createdAt + absolute`.
- At most once per 24 h it updates `lastSeenAt = now` and `expiresAt = min(now + sliding, createdAt + absolute)` under the
  lock; otherwise the read is lock-free. If the lock is busy the touch is skipped (the call still succeeds).
- If, inside that lock, the Devices row is gone or now `revoked` (signed out between the read and the touch), it
  returns `signed-out` (after releasing the lock) instead of carrying on with the stale session (L2).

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

Server sets `Devices.revoked = TRUE` for this device and logs `auth.signout` (targetType `device`, detail
`label=<device label>`). The client clears `trinity_hub_v1_token` only after
`ok: true` or `signed-out`; on `busy`/`network` it keeps the token and shows a retry toast.

## Step 2 actions

Every Step 2 action needs `token` and runs `authenticate(token)` first (→ `signed-out` if it fails). Elder-only
actions then check for the `elder` role (a stored legacy `pastor` counts) in the person's **current** People row (→ `forbidden`). Writes go through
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
  expired: boolean,         // past the sliding or absolute limit (elders 30 / 90 days, everyone else 90 / 180 days)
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
  "thisWeek": { "dueThisWeek": 3, "waiting": 2, "today": "2026-12-10", "tasks": [ …WeekTask ] },
  "topProject": { "id": "…", "title": "…", "dueDate": "2026-12-24", "done": 7, "total": 12, "progress": 0.5833 },
  "device": { …Device }
}
```
`topProject` is `null` when the person can see no active project. Empty Projects/Tasks tabs give
`thisWeek: { dueThisWeek: 0, waiting: 0, today, tasks: [] }` and `topProject: null`.

Step 3 addition: `thisWeek.today` (hub-timezone date) and `thisWeek.tasks`, the first 5 of the tasks counted in
`dueThisWeek`, sorted by due date then title. The client lists them on the This week card (each opens its project) and
shows "+N more in Projects" when `dueThisWeek` is larger.
```ts
WeekTask = { id, projectId, projectTitle, title, parentTitle /* "" for a top-level task */, dueDate, status /* open|waiting */,
             overdue: boolean /* dueDate < today */ }
```

Errors: `signed-out`, `server-error`.

Server behaviour:
- "Today" is the calendar date in `Settings.timezone` (default `America/New_York`). Tasks with `deletedAt` set are ignored throughout.
- `dueThisWeek` counts the caller's tasks **and** subtasks (`assigneeId === me.id`) with status `open` or `waiting`, in
  projects with status `active`, with `dueDate` ≤ today + 7 days (overdue included). Subtasks whose parent is `done`,
  or whose parent is missing or deleted, are skipped.
- `waiting` counts the caller's tasks and subtasks with status `waiting` in active projects. Subtasks whose parent is missing or deleted are skipped.
- `topProject`: among active projects the caller can see (elders see all of them; everyone else sees projects they own or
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

### `listPeopleAdmin` (elder only)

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
  "roles": ["elder", "group_leader", "design", "calendar"],
  "roleAreas": [
    { "role": "elder", "areas": [ …Area ] },
    { "role": "group_leader", "areas": [ …Area ] },
    { "role": "design", "areas": [ …Area ] },
    { "role": "calendar", "areas": [ …Area ] },
    { "role": null, "areas": [
      { "key": "projects", "title": "Projects", "state": "built", "inviteOnly": true },
      { "key": "updates", "title": "Updates", "state": "built", "inviteOnly": true }
    ] }
  ]
}
```

Errors: `signed-out`, `forbidden`.

Server behaviour:
- `people`: every People row, active and inactive, sorted with active people first and then by name. Each person
  includes all their Devices rows (revoked and expired included) without `tokenHash`.
- `emailQuota.remaining` = `MailApp.getRemainingDailyQuota()`; `warning` = `remaining < 300` (80% of the 1,500/day
  Workspace quota used). If the quota call throws: `{ remaining: null, warning: false }`.
- `roleAreas` ("What each role sees") is generated from the server `AREAS` config. Projects and Updates are listed for every
  role; for roles other than elder they carry `inviteOnly: true` and the client shows "Projects (if invited)" (Updates is
  not listed separately). The client merges roles that see the same areas into one row.

### `savePerson` (elder only)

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
`active: true`, `assignmentEmails: true`. An elder cannot set someone else's `assignmentEmails`; only that person can, with `updatePreferences`.

Success:
```json
{ "ok": true, "person": { …AdminPerson }, "revokedDevices": 0 }
```

Errors:
```json
{ "ok": false, "error": "validation-error", "message": "Please enter a name.", "field": "name" }
{ "ok": false, "error": "validation-error", "message": "Please enter a valid email address.", "field": "email" }
{ "ok": false, "error": "validation-error", "message": "Someone already uses that email.", "field": "email" }
{ "ok": false, "error": "validation-error", "message": "Roles must come from: elder, group_leader, design, calendar.", "field": "roles" }
{ "ok": false, "error": "validation-error", "message": "active must be true or false." }
{ "ok": false, "error": "not-found", "message": "That person was not found." }
{ "ok": false, "error": "cannot-remove-last-elder", "message": "There must always be at least one active elder." }
{ "ok": false, "error": "forbidden", "message": "Only elders can do that." }
```
plus `signed-out`, `busy`.

Server behaviour:
- `name`: control characters and `<>` stripped, whitespace collapsed, required, capped at 80 chars.
- `email`: `trim().toLowerCase()`, must look like an email, and must be **unique across all People rows** (active and inactive).
- `roles`: must be an array of allowlist strings (`pastor` is refused as unknown). Duplicates are removed and roles are
  stored in allowlist order (`roles` column, comma-separated). Every save writes the normalized list, so a legacy stored
  `pastor` becomes `elder`; if that is the only difference the log detail says `roles normalized=…`.
- Last-elder guard: if the person is an active elder now (stored `pastor` counts) and wouldn't be after the edit (role
  removed, or `active: false`), and there's no other active elder → `cannot-remove-last-elder`. Nothing is written.
- Email change: every unused Codes row for the **old** email's hash gets `usedAt = now`. The person's devices
  are revoked, except the calling device when elders edit their own email.
- `active` true → false through `savePerson` revokes all of that person's devices (same as `deactivatePerson`).
- Log: `person.add` / `person.update`, targetType `person`, `targetId` = `affectedPersonId` = person id. The detail
  lists what changed (`name`, `email`, `roles=…`, `active=…`, `revokedDevices=n`) and **never includes email addresses**.

### `deactivatePerson` (elder only)

Request:
```json
{ "action": "deactivatePerson", "token": "…", "id": "…", "preview": true }
```
With `preview: true`, nothing changes: the server runs the last-elder guard and returns the counts so the
confirm step can show them. Leave out `preview` (or set it to `false`) to deactivate.

Success (preview):
```json
{ "ok": true, "preview": true, "alreadyInactive": false, "activeOwnedProjects": 1, "openAssignedTasks": 3 }
```

Success (deactivate):
```json
{ "ok": true, "activeOwnedProjects": 1, "openAssignedTasks": 3, "revokedDevices": 2, "person": { …AdminPerson } }
```

Errors: `validation-error` (missing id), `not-found`, `cannot-remove-last-elder`, `forbidden`, `signed-out`, `busy`.

Server behaviour:
- Sets `People.active = FALSE` (the row is **never deleted**), updates `updatedAt`, and revokes all of that person's devices immediately.
  Calling it on someone already inactive is allowed (it re-revokes any live devices).
- `activeOwnedProjects` = Projects with `ownerId` = person and status `active`. `openAssignedTasks` = non-deleted Tasks rows
  (tasks and subtasks) assigned to them with status other than `done`, in active projects.
- Log: `person.deactivate`, targetType `person`, detail `revokedDevices=n`.
- If elders deactivate themselves (allowed when another active elder remains), their own token stops working; the client signs out.

### `revokeDevice` (own devices: anyone; any device: elders)

Request:
```json
{ "action": "revokeDevice", "token": "…", "deviceId": "…" }
```

Success:
```json
{ "ok": true, "device": { …Device, "current": false }, "signedOutSelf": false }
```

Errors: `validation-error` (missing deviceId), `forbidden` ("You can only sign out your own devices." — a non-elder
naming someone else's device **or an unknown id**; the two look the same so device ids can't be probed), `not-found`
(elders only: unknown id), `signed-out`, `busy`.

Server behaviour: sets `Devices.revoked = TRUE` (no-op if it already is). Logs `device.revoke`, targetType `device`,
`targetId` = device id, `affectedPersonId` = the device's person. `signedOutSelf: true` means the caller revoked their own
device; the client then clears its token and shows sign-in. Used by People and roles (elders) and by Me › Your devices.

### `listMyDevices` (anyone signed in; security batch 1)

Request:
```json
{ "action": "listMyDevices", "token": "…" }
```

Success:
```json
{ "ok": true, "devices": [ { …Device, "current": true }, { …Device, "current": false } ] }
```

The caller's own devices that can still sign in (not revoked, not expired), this device first, then by `lastSeenAt`
(newest first). Never token hashes. Shown on Me › Your devices, each with a **Sign out** button (`revokeDevice`).
Revoked and expired rows are deleted by the prune that runs on each sign-in (`pruneDevices_`).

Errors: `signed-out`.

### Log actions written in Step 2

| action | targetType | detail |
|---|---|---|
| `person.preferences` | `person` | `assignmentEmails=on\|off` |
| `person.add` | `person` | `roles=…` |
| `person.update` | `person` | changed fields, e.g. `email; roles=elder,design; revokedDevices=1` (or `roles normalized=elder` when only a legacy `pastor` was rewritten) |
| `person.deactivate` | `person` | `revokedDevices=n` |
| `device.revoke` | `device` | `revoked` / `already revoked` |
| `auth.signin` | `device` | `label=<device label>` (security batch 1; never the code, token or email) |
| `auth.signout` | `device` | `label=<device label>` (security batch 1) |

These are admin logs: Step 3's `getUpdates` must never return them.

## Part 4 (pulled forward): Design requests + Calendar

Source: docs/part4-mini-spec.md. Every action needs `token`, runs `authenticate(token)` first (→ `signed-out`), then an
explicit role check against the person's **current** roles (→ `forbidden` with a message saying who may). Writes go through
`safeCell_()` inside the script lock with `SpreadsheetApp.flush()` before release, and are logged.

### Sheet tabs (new)

| Tab | Columns |
|---|---|
| **DesignRequests** | id, title, details, neededBy (`YYYY-MM-DD` or ""), requesterId, assigneeId (or ""), status (`open` \| `taken` \| `done`), fileLinks (plain text, one https link per line — no uploads), createdAt, updatedAt, deletedAt (soft delete, "" while live) |
| **Events** | id, title, date (`YYYY-MM-DD`), startTime (`HH:MM` 24 h or ""), endTime (`HH:MM` or ""), location, notes, createdBy, createdAt, updatedAt, deletedAt (soft delete), source (`""` = added in the hub, `planningcenter` = synced), externalId (Planning Center event instance id; `""` for hub rows) |

Planning Center feed (Dec 10, 2026): `source` and `externalId` were added after the Events tab went live. `ensureTab_()`
now also appends **missing trailing headers** to an existing tab (under the script lock, once per execution; existing rows
read `""` = manual). So the live Sheet picks up the two columns on the first Calendar call or sync — no `initHub` re-run.
A tab whose existing headers don't match the expected prefix still throws (nothing is overwritten).

`initHub()` now creates all **9** tabs. On an existing Sheet (7 tabs) there is no need to re-run it: the first Part 4 call
creates a missing DesignRequests / Events tab with its headers (bold, frozen row 1, plain-text columns) via `ensureTab_()`,
under the script lock (`busy` if the lock can't be had).

### Permissions

| | elder | design | calendar | requester | assignee |
|---|---|---|---|---|---|
| See Design requests, submit one | ✓ | ✓ | – | | |
| Take / assign / change status (`updateDesignStatus`) | ✓ | ✓ | – | | |
| Edit a request (`saveDesignRequest` with `id`) | ✓ | – | – | ✓ | ✓ |
| Delete a request | ✓ | – | – | ✓ | – |
| See the Calendar | ✓ | – | ✓ | | |
| Add / edit / delete events | ✓ | – | ✓ | | |

(Elder role merge, Dec 10: the former pastor column folded into elder, so elders can now delete any request and change the
calendar.)

(Requester/assignee rights apply only to people who are also in the area, since every call first checks the area roles.)

### Shapes

```ts
DesignRequest = {
  id: string, title: string,
  details: string,            // multi-line, ≤ 2000 chars
  neededBy: string,           // "YYYY-MM-DD" or ""
  requesterId: string, requesterName: string, requesterActive: boolean,
  assigneeId: string,         // "" when unassigned
  assigneeName: string, assigneeActive: boolean,
  status: "open" | "taken" | "done",
  fileLinks: string[],        // https URLs only (security batch 1)
  createdAt: string, updatedAt: string,
  canEdit: boolean,           // caller is requester, assignee or elder
  canDelete: boolean          // caller is requester or elder
}
Assignee = { id: string, name: string, design: boolean }   // active people only; never emails or roles beyond this flag
Event = {
  id: string, title: string,
  date: string,               // "YYYY-MM-DD"
  startTime: string,          // "HH:MM" or "" (= all day)
  endTime: string,            // "HH:MM" or ""
  location: string, notes: string,
  createdBy: string, createdByName: string,   // both "" for Planning Center events
  createdAt: string, updatedAt: string,
  source: "" | "planningcenter"               // "planningcenter" = synced: read-only in the hub, shown with a badge
}
```

### `listDesignRequests` (elder, design)

```json
{ "action": "listDesignRequests", "token": "…" }
```
Success:
```json
{ "ok": true, "requests": [ …DesignRequest ], "assignees": [ …Assignee ], "canChangeStatus": true }
```
`requests`: all non-deleted rows, newest `createdAt` first, names resolved from People. `assignees`: the assignee picker —
active people with the design role first, then everyone else active, each group by name.
Errors: `signed-out`, `forbidden`, `busy`.

### `saveDesignRequest` (elder, design)

Create:
```json
{ "action": "saveDesignRequest", "token": "…", "title": "Christmas Eve slides", "details": "…", "neededBy": "2026-12-18",
  "assigneeId": "", "fileLinks": "https://drive.google.com/…\nhttps://example.org/…" }
```
Edit (all editable fields are replaced, so send them all):
```json
{ "action": "saveDesignRequest", "token": "…", "id": "…", "title": "…", "details": "…", "neededBy": "",
  "assigneeId": "…", "fileLinks": "…", "status": "taken" }
```
Success: `{ "ok": true, "request": { …DesignRequest } }`

Rules:
- Create: `requesterId` = caller (anything else in the payload is ignored). Status = `status` if given, else `taken` when an
  assignee is given, else `open`.
- Edit: requester, assignee and elders only (→ `forbidden`). Soft-deleted → `not-found`.
- `title` required (one line, ≤ 200). `details` ≤ 2000. `neededBy` blank or a real `YYYY-MM-DD` date. `assigneeId` blank or an
  **active** person. `fileLinks`: a string (one per line) or array; blank lines dropped; each must be an `https://` URL
  (**https only** since security batch 1; `http://` is refused, and stored `http://` links are no longer returned) without
  spaces (≤ 500 chars); ≤ 20 links; ≤ 2000 chars total. `status` blank or `open|taken|done`. Setting status or an assignee also
  requires design/elder (explicit check). Errors carry `field`: `title`, `details`, `neededBy`, `fileLinks`, `assigneeId`, `status`.
- Log: `design.add` / `design.update`, targetType `design`, `affectedPersonId` = assignee, detail = title (+ `status=…`,
  `assigned`/`unassigned`). Never details, links or emails.

Errors: `validation-error`, `forbidden`, `not-found`, `signed-out`, `busy`.

### `updateDesignStatus` (elder, design)

```json
{ "action": "updateDesignStatus", "token": "…", "id": "…", "take": true }
{ "action": "updateDesignStatus", "token": "…", "id": "…", "status": "done" }
{ "action": "updateDesignStatus", "token": "…", "id": "…", "assigneeId": "…", "status": "taken" }
```
Success: `{ "ok": true, "request": { …DesignRequest } }`

Field-whitelisted: only `status` and/or `assigneeId` change; every other field in the payload is ignored. `take: true` =
assign to the caller + status `taken` ("Take it"). Nothing to change → `validation-error`. Assignee must be active. Log:
`design.status` (detail: title, `status=…`, `taken`/`assigned`/`unassigned`).

Who may change what (security batch 1, M2): the **requester**, the **current assignee** and **elders** may take, assign,
reassign, unassign and change the status. Any other design person may only **take** a request that is `open` **and
unassigned** (`take: true`, or `assigneeId` = themselves with no status or `taken`). Anything else from them →
`forbidden` (an already-assigned or not-open request can't be grabbed). The client shows "Take it" only on open requests
that are unassigned, or that the caller can edit.
Errors: `validation-error`, `forbidden`, `not-found`, `signed-out`, `busy`.

### `deleteDesignRequest` (requester or elder)

```json
{ "action": "deleteDesignRequest", "token": "…", "id": "…" }
```
Success: `{ "ok": true, "id": "…" }`. Soft delete: `deletedAt = updatedAt = now`; the row stays. Anyone else in the area →
`forbidden`. Already deleted → `not-found`. Log: `design.delete` (detail: title).

### `listEvents` (elder, calendar)

```json
{ "action": "listEvents", "token": "…" }
{ "action": "listEvents", "token": "…", "from": "2027-01-31", "to": "2027-03-06" }
```
Success:
```json
{ "ok": true, "today": "2026-12-09", "from": "2026-12-02", "to": "2027-02-09", "events": [ …Event ], "canEdit": true }
```
- No `from`/`to`: the default window, `today − 7 days` through `today + 62 days`.
- `from` + `to` (both `YYYY-MM-DD`, sent together): that window instead. `from ≤ to`, at most 366 days. A half range, a
  malformed or impossible date, a reversed range or a longer one → `validation-error` (`field: "from"`). The area-role check
  runs first, so callers without a role still get `forbidden`.

`events`: non-deleted events with `from ≤ date ≤ to` (hub-added and Planning Center ones alike, each with `source`),
sorted by `date`, then `startTime` (all-day first), then `createdAt`.
The response echoes the `from`/`to` window it used. `today` is the date in `Settings.timezone`. `canEdit` = caller is elder
or calendar (today that is everyone in the area).

Client (`#calendar`): the first call uses the default window. The Upcoming card shows the next 5 events dated today or later.
The Month view's visible window runs from the Sunday on or before the 1st to the Saturday on or after the last day; the Week
view's runs Sunday to Saturday. When that window isn't fully inside a window already loaded, the client calls `listEvents`
with `from`/`to` set to exactly that window. It then replaces the cached events in that window and merges in the new ones.
Errors: `signed-out`, `forbidden`, `validation-error`, `busy`.

### `saveEvent` (elder, calendar)

```json
{ "action": "saveEvent", "token": "…", "title": "Staff meeting", "date": "2026-12-10", "startTime": "10:00",
  "endTime": "11:00", "location": "Church office", "notes": "" }
```
Add `"id": "…"` to edit (all fields replaced). Success: `{ "ok": true, "event": { …Event } }`

Rules: `title` required (≤ 200). `date` required, a real `YYYY-MM-DD`. Times blank or `HH:MM` (24 h). An end time needs a
start time; `endTime ≥ startTime` when both are present. `location` ≤ 200, `notes` ≤ 2000. Log: `event.add` / `event.update`,
targetType `event`, detail = title + date (never notes). New events get `source: ""`, `externalId: ""`. Editing a row whose
`source` is `planningcenter` → `validation-error` "Planning Center events are edited in Planning Center." (nothing written).
Errors: `validation-error` (`field`: `title`, `date`, `startTime`, `endTime`, `location`, `notes`), `forbidden`, `not-found`, `signed-out`, `busy`.

### `deleteEvent` (elder, calendar)

```json
{ "action": "deleteEvent", "token": "…", "id": "…" }
```
Success: `{ "ok": true, "id": "…" }`. Soft delete. Log: `event.delete`. A Planning Center row → `validation-error`
"Planning Center events are edited in Planning Center." Errors: `validation-error`, `forbidden`, `not-found`, `signed-out`, `busy`.

### Planning Center feed (Cristian, Dec 10, 2026)

Not a client action: Apps Script functions run from the editor or an hourly trigger. Calendar id `121340` (Trinity's one
Planning Center calendar, "Trinity Community Church") is the named constant `PC_CALENDAR_ID`.

- **Credentials:** Script Properties `PC_APP_ID` and `PC_SECRET` (a Planning Center Personal Access Token). Never in code,
  docs, fixtures or logs. If either is missing, `syncPlanningCenter()` logs one "skipped" line and returns without error.
- **`setupPlanningCenterSync()`** (run once): if the credentials are missing it logs how to add them and stops. Otherwise it
  removes any existing `syncPlanningCenter` triggers, creates one hourly time-driven trigger, runs one sync and logs the counts.
- **`syncPlanningCenter()`** (hourly): window = today − 7 days through today + 180 days in `Settings.timezone`.
  `GET https://api.planningcenteronline.com/calendar/v2/event_instances` (top-level; there is no
  `/calendars/{id}/event_instances` edge, it 404s, and Trinity has one calendar) with
  `where[starts_at][gte]`, `where[starts_at][lte]` (one extra UTC day each side), `filter=not_canceled`,
  `per_page=100`, `order=starts_at`, header
  `Authorization: Basic base64(PC_APP_ID:PC_SECRET)`; follows `links.next` until it's gone (cap 50 pages). Only
  `https://api.planningcenteronline.com/` URLs ever get the header. Instances whose **local** date falls outside the window are
  ignored. All pages are fetched before any Sheet write; any HTTP/parse error logs one line (status code only) and rethrows
  (so Apps Script's trigger-failure email reports it), with nothing changed.
- **Mapping:** title = `name` (one line, ≤ 200; blank → "Untitled event"); date/startTime/endTime = `starts_at`/`ends_at`
  converted to `Settings.timezone`; `all_day_event` → blank times; an end on a later local date (multi-day) → blank endTime;
  location = as returned, one line ≤ 200, `null` → ""; notes ""; createdBy ""; source `planningcenter`; externalId = instance id.
- **Upsert** (inside the script lock, every write through `safeCell_()`): match synced rows by `externalId`; insert new ones
  (one bulk write); update changed fields (+ `updatedAt`; a previously soft-deleted row that comes back is revived); soft-delete
  synced rows dated inside the window whose instance wasn't returned. Rows with `source` "" (hub-added) are never read for
  matching or changed. Synced rows with a `__test__` externalId are invisible to live syncs, and test syncs see only those.
- **Logging:** one execution-log line per run with counts only (`fetched`, `inserted`, `updated`, `deleted`, `unchanged`).
  No Log-tab rows (an hourly feed would flood it).

Client: synced events show a small "Planning Center" badge in the Upcoming card, the month day list and the week view, and
are never tappable to edit (for anyone, editors included). Hub-added events behave as before.

### Log actions written in Part 4

`Log.targetType` is now `project | task | person | device | settings | design | event`.

| action | targetType | detail |
|---|---|---|
| `design.add` | `design` | `title=…; status=…` |
| `design.update` | `design` | `title=…` (+ `status=…`, `assigned` / `unassigned`) |
| `design.status` | `design` | `title=…; status=…; taken\|assigned\|unassigned` |
| `design.delete` | `design` | `title=…` |
| `event.add` / `event.update` / `event.delete` | `event` | `title=…; date=…` |

Step 3's `getUpdates` must return only `project` / `task` rows (never design, event or admin logs).

## Step 3 actions: Projects, tasks, Updates, assignment emails

Uses the existing Projects, Tasks and Log tabs (spec Part 5), so there is **no `initHub`/`setupHub` re-run**. Every action
needs `token` and runs `authenticate(token)` first (→ `signed-out`), then an explicit project permission check against the
person's **current** roles and the current Projects/Tasks rows. Writes go through `safeCell_()` inside the script lock with
`SpreadsheetApp.flush()` before release, and each write appends one Log row with `projectId` set. Assignment emails are sent
**after** the lock is released, in their own try/catch.

### Permissions (spec Part 4, Elder role merge)

| Who | Can |
|---|---|
| Elder (incl. stored legacy `pastor`) | Projects access always. Create projects (owner = self or any active person). See and open every non-archived project. Edit any project and its tasks, assign anyone active, delete tasks. Can still open an archived project (to set it back to active). |
| Project owner | Projects access. Edit their project (title, notes, due date, status, owner) and anything in it; assign any active person; delete tasks. |
| Assignee (non-editor) | Projects access while they have a live task/subtask in a non-archived project. See only those projects (read-only header). `updateTaskStatus` on tasks/subtasks assigned to them. Add subtasks **under their own top-level task**, assigned to themselves or unassigned. Nothing else. |
| Everyone else | No Projects/Updates area: `listProjects`, `listDirectory`, `getUpdates` → `forbidden`; `getProject` and every write on a project they aren't in → `forbidden` (`"You aren’t part of this project."`). |

"Visible" project = status isn't `archived` AND (caller is an elder OR owns it OR is assignee of a non-deleted task or
subtask in it). Being assigned is the invitation: Projects/Updates appear in `areas` on the next `getHome`/`me`.

### Shapes

```ts
PersonRef = { id: string, name: string, active: boolean }   // never an email
DirectoryPerson = { id: string, name: string }               // active people only, sorted by name

ProjectSummary = {
  id, title, notes,
  ownerId, ownerName, ownerActive: boolean,
  dueDate: string,                 // "YYYY-MM-DD" or ""
  status: "active" | "done" | "archived",
  createdAt, updatedAt,            // UTC ISO
  done: number, total: number,     // live top-level tasks (subtasks and deleted tasks excluded)
  progress: number,                // total === 0 ? 0 : done / total
  people: PersonRef[],             // distinct {owner} ∪ {task/subtask assignees}, owner first
  mine: boolean,                   // caller owns it or has a live task/subtask in it
  canEdit: boolean                 // caller is the owner or an elder
}

Task = {
  id, projectId, parentId /* "" for top-level */, title, notes,
  assigneeId /* "" = not assigned */, assigneeName, assigneeActive: boolean,
  dueDate: string /* "YYYY-MM-DD" or "" */, status: "open" | "waiting" | "done",
  order: number, doneAt, createdAt, updatedAt,
  canEdit: boolean,                // full edit + delete (owner/elder)
  canStatus: boolean               // may call updateTaskStatus (owner/elder, or it's assigned to the caller)
}
TopTask = Task & {
  subtasks: Task[],                // live subtasks, order ASC then createdAt ASC
  totalSubtasks: number, doneSubtasks: number,   // "x of y" counter; parent status is never auto-completed
  canAddSubtask: boolean           // owner/elder, or the task is assigned to the caller
}
ProjectDetail = { project: ProjectSummary, tasks: TopTask[] }   // returned by getProject and every write
```

`notifiedAssigneeId` and `deletedAt` are never returned.

### `listDirectory`

Request: `{ "action": "listDirectory", "token": "…" }` → `{ ok: true, people: DirectoryPerson[] }`.
Needs Projects access (else `forbidden`). Used for the owner picker on a new project (an existing project gets the
directory from `getProject`).

### `listProjects`

Request: `{ "action": "listProjects", "token": "…" }`

Success:
```json
{ "ok": true, "projects": [ …ProjectSummary ], "canCreate": true, "seesAll": true, "today": "2026-12-10" }
```
Every **visible** project (active and done; never archived), sorted by `dueDate` (no date last) then newest `updatedAt`.
The client splits them: **Mine** = active and `mine`; **All** = all active (shown only when `seesAll`, i.e. elders);
**Done** = status `done`. `canCreate` (elders) shows the + button. Errors: `signed-out`, `forbidden` (no Projects access).

### `getProject`

Request: `{ "action": "getProject", "token": "…", "id": "<projectId>" }`

Success: `{ ok: true, project, tasks, directory: DirectoryPerson[], today }` (`ProjectDetail` + directory + today).
Errors: `validation-error` (no id), `not-found`, `forbidden` (not visible to the caller — spec Part 8 test "design-team
person requesting unassigned project refused"). Archived projects open only for their owner and elders.

### `saveProject`

Request (no `id` = create):
```json
{ "action": "saveProject", "token": "…", "id": "…?", "title": "Christmas Eve service", "notes": "…",
  "dueDate": "2026-12-24", "status": "active", "ownerId": "…" }
```
Success: `{ ok: true, project, tasks }` (`ProjectDetail`).

- Create: elders only (`forbidden` otherwise). `ownerId` defaults to the caller and must be an active person. `status`
  defaults to `active`.
- Edit: owner or elder (`forbidden` otherwise). Every editable field is replaced (send them all; omitted `notes`/`dueDate`
  become blank; omitted `status`/`ownerId` keep the current value). A changed owner must be active.
- Validation: title required (≤ 200, one line), notes ≤ 2000, `dueDate` a real `YYYY-MM-DD` or blank, `status` in
  `active | done | archived`. Setting `archived` hides it from every list, Home and Updates, and ends invitations that
  depended on it.
- "Mark project done" on the project screen (owner and elders, once every top-level task is done) calls `getProject` and
  then this action with those fresh values and `status: "done"`, so it never writes back a stale title, note or date.

### `saveTask`

Request (no `id` = create; `projectId` required on create; `parentId` makes it a subtask):
```json
{ "action": "saveTask", "token": "…", "id": "…?", "projectId": "…", "parentId": "…?", "title": "Service slides",
  "notes": "", "assigneeId": "…", "dueDate": "2026-12-20", "status": "open" }
```
Success: `{ ok: true, project, tasks, task: Task, email: "none" | "sent" | "off" | "paused" | "failed" }`.

- Owner/elder: create and edit any task or subtask; assignee may be any **active** person or `""`. An unchanged inactive
  assignee may stay on an edit.
- Non-editor: may only **create a subtask** whose parent is a top-level task in that project assigned to them, with
  `assigneeId` = themselves or `""` → else `forbidden` (spec Part 8 test "non-editor assignee assigning subtask to outsider
  refused"). Editing any task → `forbidden` (use `updateTaskStatus`).
- Subtasks are one level deep (spec Part 5): parent must exist, be live, be top-level, be in the same project, not be the
  task itself, and a task that has subtasks can't be moved under another task → `validation-error` `field: "parentId"`.
  On edit an omitted `parentId` keeps the current one.
- `order` = max + 1 within (projectId, parentId) on create or when the parent changes. `doneAt` is set when the status
  becomes `done` and cleared when it leaves `done`. Archived project → `validation-error`.
- `email` reports the assignment email (spec Part 7): `none` (no new assignee to notify: unassigned, self-assigned, or the
  same person as `notifiedAssigneeId`), `off` (assignee has assignment emails off), `paused` (daily email quota < 300
  left, or Google wouldn't report it), `sent`, `failed` (send threw; the task is still saved).

### `updateTaskStatus`

Request: `{ "action": "updateTaskStatus", "token": "…", "id": "<taskId>", "status": "done" }`

Success: `{ ok: true, project, tasks, task }`. Field-whitelisted: only `status` (and `doneAt`, `updatedAt`) change; any
other payload field is ignored. Allowed for the task's assignee, the project owner and elders (`forbidden` otherwise).
Deleted task (or a subtask of a deleted task) → `not-found`; archived project → `validation-error`. No email.
The client uses it for the optimistic round checks (flip immediately, revert + toast on error).

### `deleteTask`

Request: `{ "action": "deleteTask", "token": "…", "id": "<taskId>" }` → `{ ok: true, project, tasks, deleted: n }`.
Owner or elder only. Soft delete: sets `deletedAt` on the task and all of its subtasks (`deleted` counts them). Rows are
kept; deleted tasks leave every list, count, progress figure and visibility check. Like `saveTask`, it refuses tasks in an
**archived** project (`validation-error`, the archived-project freeze; security batch 1).

### `getUpdates`

Request: `{ "action": "getUpdates", "token": "…" }`

Success:
```json
{ "ok": true, "today": "2026-12-10", "updates": [ {
  "id": "…", "at": "2026-12-10T15:04:05.000Z", "action": "task.add", "kind": "task",
  "targetId": "…", "projectId": "…", "projectTitle": "Christmas Eve service", "title": "Service slides",
  "subtask": false, "status": "open", "assigned": true, "unassigned": false, "ownerChanged": false,
  "actorId": "…", "actorName": "…", "personId": "…", "personName": "…" } ] }
```
Reads only the last 500 Log rows; keeps rows with `targetType` `project` or `task` whose `projectId` is visible to the
caller **now** (so archiving a project, or losing your last task in it, removes its history from your feed); returns the
newest 50. Never returns person, device, settings, design or event rows, and never an email. Names and the current
task/project title are resolved at read time (the logged title is the fallback for a task row that no longer exists).
`personId`/`personName` = the project owner (project rows) or the task's assignee (task rows), "" if none.
Needs Projects access (else `forbidden`). The client groups items by the phone's day and links each to `#project/{id}`.

### Assignment emails (spec Part 7)

Sent by `saveTask` after the Sheet write (outside the lock) when **all** hold: `assigneeId` is non-empty, isn't the
caller, differs from the stored `notifiedAssigneeId`, the assignee is active with `assignmentEmails` on, and
`MailApp.getRemainingDailyQuota() >= 300` (below that, assignment emails pause so sign-in codes keep working).
`notifiedAssigneeId` is **always** set to `assigneeId` on save (even for self-assign, opt-out or paused quota) and cleared
to `""` on unassign, so a later unrelated edit or status change never sends a surprise email. Errors are caught and
logged; they never fail the save. In `TEST_MODE` the email goes to `sentEmails[]` and the quota comes from
`TEST_MAIL_QUOTA`.

- Subject: `New task: {task title}`
- Body: greeting, "{assigner} assigned you a task in {app name}.", `Project:`, `Task:`, `Part of:` (subtasks), `Due:`,
  `Assigned by:`, then "Open {app name} from your Home Screen to view this task (or open in browser:
  {app_url}#project/{projectId})."
- Link base: `Settings.app_url` when it is an `https://` page URL; if it is blank, malformed, or the Apps Script `/exec`
  URL, the fallback `https://xianmos007.github.io/trinity-hub/` is used — no Sheet edit needed.

### Log actions written in Step 3

All with `projectId` set. `detail` = `;`-separated tokens, then `title=…` last (never notes, emails, codes or tokens).
`affectedPersonId` = the project owner (project rows) or the task's assignee (task rows).

| action | targetType | detail tokens |
|---|---|---|
| `project.add` | `project` | `status=…`, `owner` (owner isn't the creator) |
| `project.update` | `project` | `status=…` (changed), `owner` (changed), `due` (changed) |
| `task.add` | `task` | `subtask`, `status=…`, `assigned` |
| `task.update` | `task` | `subtask`, `status=…` (changed), `assigned` / `unassigned` (changed) |
| `task.status` | `task` | `subtask`, `status=…` |
| `task.delete` | `task` | `subtask`, `subtasks=n` (cascade) |

## Part 2: Community Groups (Cristian, Dec 10, 2026)

The old Community Groups app moves into the hub as the `community_groups` area (`AREAS` state is now `built`). Hub
emailed-code sign-in only (the old name + code sign-in is not carried over). Three rules from Cristian are built into the data,
the actions, the import and the UI:

1. **No interactive lessons.** No lesson / quiz / progress actions or tabs. Old lesson text can only become read-only guide
   pages (`CgGuide` kind `page`).
2. **Admin status and group membership are separate.** Roles (`elder`, `group_leader`) only open the area. Being *in* a group
   is only ever an explicit `CgMembers` row created by an elder (`cgSaveMember`, `cgSetFamilyRole`), or, since Dec 16, 2026
   (Cristian approved), by the group's **leader** with `cgSetFamilyRole` for `support` / `connector` / `member` from a family
   placed in their own group. `savePerson` never creates one, creating a group never makes the creator a member, a link
   (`personId`) never creates one, and the import never creates one. "My group" = a live group the caller has a
   `CgMembers` row in. An elder may lead a group, be a plain participant (`teamRole: "member"`), or be in no group; an elder
   viewing a group they are not in gets `group.label` = the group's own name, `mine: false` (the client shows "Admin view").
3. **Elders add, edit and remove groups anytime** (name, meets, area). Removal = archive (soft, `archivedAt`) with a confirm
   step; no people, families, assignments, placements or guests are deleted. There is no fixed group list or count anywhere.
   A new group starts empty.

### Sheet tabs (new; created by `setupCommunityGroups()`, or lazily by `ensureTab_` on first use)

| Tab | Columns |
|---|---|
| `CgGroups` | id, name, meets, area, order, createdBy, createdAt, updatedAt, archivedAt, legacyId |
| `CgMembers` | id, groupId, personId, teamRole, createdBy, createdAt, updatedAt, removedAt |
| `CgHouseholds` | id, kind (`family`/`person`), lastName, status, ownHousehold, adultChild, fromHousehold, createdAt, updatedAt, removedAt, legacyId |
| `CgHouseholdPeople` | id, householdId, name, isChild, age, phone, email, order, createdAt, updatedAt, removedAt, legacyId, **personId** |
| `CgPlacements` | id, householdId, groupId, status, addedBy, addedByName, createdAt, updatedAt, removedAt, legacyId |
| `CgGuests` | id, groupId, name, contact, area, sunday, usher, note, status, loggedBy, loggedByName, createdAt, updatedAt, deletedAt, legacyId |
| `CgGuide` | id, kind (`page`/`link`), title, subtitle, body, url, note, featured, order, createdBy, createdAt, updatedAt, deletedAt, legacyId |
| `CgLegacyLeaders` | legacyId, name, groupId, groupName, teamRole, wasAdmin, note, importedAt (import checklist only; never read by the app) |

`CgGuide.body` cells may hold up to 20,000 characters (`CELL_MAX`); every other cell keeps the 2,000 cap. All writes go
through `safeCell_`. `CgHouseholds` / `CgHouseholdPeople` are the church list (the old app's Planning Center pool). They
were filled by the one-time import, which was **removed in security batch 1** (the migration is done): the list is now
frozen as imported, and the app has no action that edits it. Refreshing it would need a new, separately approved feature.

**`CgHouseholdPeople.personId`** (Dec 16, 2026; trailing column, added to an existing tab automatically by `ensureTab_` /
`setupTab_`, so no migration step): a `People.id`, or blank. It is only a pointer from a church-list person to a hub account:
linking never changes `People` (email, roles, devices) and never creates a `CgMembers` row. One account may be linked from
several church-list rows (the same person listed twice); each row links to at most one account. The link is keyed by id, so it
survives an email change. A team badge on the family list needs **link + an active account + a live `CgMembers` row in that
group**. Removed rows (`removedAt`) and removed households keep their stored link but it is ignored (no badge; assigning is
refused). **Refresh rule:** any future refresh or re-import of the church list must upsert by `id` / `legacyId` and must
never clear `personId`.

Values: `teamRole` = `leader` | `support` | `connector` | `member` (member = plain participant). Placement `status` =
`committed` | `reached` | `notnow` (new placements start `reached`). Guest `status` = `new` | `reached` | `came`.

### Permissions (every action: authenticate → active person → area role → tabs ensured)

| Who | Can |
|---|---|
| No `elder` / `group_leader` role | nothing (`forbidden`, "Community Groups is for elders and group leaders.") |
| `group_leader` (or `elder`) with a `CgMembers` row as `leader`, `support` or `connector` ("can manage") | see and work in **their** groups: the church-list picker, families (place, status, remove), new guests (add, edit, delete), contact details; a `teamRole: "leader"` may edit their group's name / meets / area; read the guide |
| `group_leader` with a `CgMembers` row as `member` (plain participant; security batch 1) | **view** their group only: team, family and guest names, statuses and counts. No phone numbers or emails, no guest contact or notes, no picker, and no place / status / remove / guest changes (`forbidden`, "Only the group’s leaders, support leaders and connectors (and elders) can change who is in the group or its guests."); read the guide |
| `group_leader` with no assignment | the area opens, with no groups ("You haven't been assigned to a group yet") and the guide |
| `leader` of a group (Dec 16, 2026; `CG_ASSIGN_TEAM_ROLES = ['leader']`) | additionally, for **their own group only**, `cgSetFamilyRole`: set `support`, `connector`, `member` or `none` for an **adult placed in that group**. Never `leader`; never a row whose current role is `leader`; never their own row; never an account with the `elder` role; never an inactive account; never when the duplicate-name check fires; never `cgLinkHouseholdPerson`. At most **10 new assignments per hour** (`CG_MEMBER_MAX_PER_HOUR`) |
| `support` / `connector` | manage people and guests as above, but **cannot** assign roles (`forbidden`, "Only elders and the group’s leader can give people a role in the group.") |
| `elder` | everything above for **every** live group, plus: add / archive / restore groups, assign and remove team members (`cgSaveMember`, `cgRemoveMember`, or any role incl. `leader` through `cgSetFamilyRole`), link / unlink church-list people to hub accounts (`cgLinkHouseholdPerson`), hand a guest to another group, edit the guide, `cgAdmin` |

Screens (Dec 11): Community Groups has its own bottom tab bar, Home, My group / Groups, Guide, Admin, in the old leaders
app's look. See [Client routes](#client-routes). There are no server changes for it.

### Shapes

Group summary: `{id, name, meets, area, order, archived, archivedAt, team: [{id, personId, name, active, teamRole}],
counts: {committed, reached, notnow, newGuests}, mine, myTeamRole, canEditDetails, canManage, canAssignRoles, label}` — `label` is
`"My group"` only when `mine`; otherwise the group's name. `canManage` (security batch 1) = elder, or the caller's team role
in the group is `leader` / `support` / `connector`; the client hides Add people / Add guest, the status segments, Remove and
guest Edit when it is false. `canAssignRoles` (Dec 16, 2026) = elder, or the caller's team role in the group is in
`CG_ASSIGN_TEAM_ROLES` (`leader`); the client shows the role sheet on adult names only when it is true (presentation only;
`cgSetFamilyRole` enforces it).

Group-screen household people (Dec 16, 2026): every person has `teamRole` (`""` or `leader` | `support` | `connector` |
`member`; shown to everyone who can see the group, because the team's names are already visible to plain members). People
also have `id` (the `CgHouseholdPeople` UUID) and `linked` (bool) **only when the caller can manage the group**, next to
`phone` / `email`. Hub account emails are never sent in any Community Groups response. `cgListHouseholds` is unchanged.

Household (picker, names only): `{id, kind, name ("Sample family" / person's name), sub, people: [{name, child, age}],
placement: null | {placementId, groupId, groupName, here: true, status} | {placementId: "", groupId, groupName, here: false}}`
— a family placed in **another** group shows only that group's name (no status, no placement id; security batch 1). In the
group screen each person also has `phone` and `email` **only when the caller can manage the group**; for a plain member
these keys are absent and guests' `contact` and `note` are `""`. Guest: `{id, groupId, groupName, name, contact, area, sunday, usher, note, status, loggedByName, createdAt,
updatedAt}`. Guide item: `{id, kind, title, subtitle, note, featured, order, createdAt, updatedAt}` plus `body` (page) or
`url` + `needsLink` (link).

### Actions

| Action | Who | Request → response |
|---|---|---|
| `cgOverview` | area | `{token}` → `{isAdmin, myGroups: [summary], groups: [summary] (elders: every live group; others: = myGroups), featured: guide link \| null, guidePages}` |
| `cgGetGroup` | anyone on the group's team, elder | `{token, groupId}` → `{group, placements: [{id, householdId, status, addedByName, addedAt, updatedAt, household}], guests, isAdmin, canManage}`. Not on the team → `forbidden`; archived/unknown → `not-found`. Plain members get no phones / emails / guest contact / notes |
| `cgListHouseholds` | managers (leader / support / connector), elder | `{token, groupId}` → `{groupId, groupName, households, total, available}` (available first; no phone/email; other groups' placements without status) |
| `cgPlace` | managers, elder | `{token, groupId, householdId}` → group detail + `placementId`. Already in another live group → `validation-error` "Already in …". Non-elders: at most **15 new placements per hour** per person (removed ones still count) → `rate-limited` with `retryAfterSec` |
| `cgUpdatePlacement` | managers, elder | `{token, id, status}` or `{token, id, remove: true}` (soft `removedAt`) → group detail |
| `cgSaveGuest` | managers, elder | `{token, id?, groupId, name (≤80, required), contact? (≤120), area?, sunday? (YYYY-MM-DD or ""), usher?, note? (≤500), status?}` → group detail + `guest`. Changing `groupId` on an existing guest: elders only |
| `cgDeleteGuest` | managers, elder | `{token, id}` → group detail + `id` (soft `deletedAt`) |
| `cgSaveGroup` | create: elder; edit: elder or the group's `leader` | `{token, id?, name (≤60, required, unique among live groups), meets?, area?}` → `{group}`. Creating adds **no** membership. On edit the group's existence (`not-found`) and the caller's permission (`forbidden`) are checked **before** the name clash, so nobody learns other groups' names (security batch 1) |
| `cgArchiveGroup` | elder | `{token, id, archived: true \| false}` → `{group, released}`. Restore refuses if a live group has the same name; families placed elsewhere meanwhile stay there (`released` = how many of this group's placements were let go) |
| `cgSaveMember` | elder | `{token, groupId, personId (active), teamRole}` → `{member, hasAreaRole}` (one row per person per group; re-saving changes the role). Roles are not touched |
| `cgRemoveMember` | elder | `{token, id}` → `{id}` (soft `removedAt`) |
| `cgLinkHouseholdPerson` | elder | `{token, householdPersonId, personId \| ""}` → `{householdPersonId, linked}`. Links a church-list person to an existing **active** hub account by hand (for emails that differ), or unlinks with `""`. Refused (`validation-error`) for children (`isChild`, or an `age` under 18) and inactive accounts; `not-found` for a removed person / household or unknown account. A pointer only: no `People` change, no membership. Logs `cg.link` / `cg.unlink` |
| `cgSetFamilyRole` | elder; the group's `leader` (guardrails above) | `{token, groupId, householdPersonId, teamRole: "leader" \| "support" \| "connector" \| "member" \| "none"}` → group detail + `{account: "linked" \| "existing" \| "created" \| "none", grantedAreaRole}`. **No email, name or person id of an account is in the request**: everything comes from the church list on the server. See "cgSetFamilyRole rules" below |
| `cgListGuide` | area | `{token}` → `{pages, links, questions, canEdit}`; links that still need a link (old uploads) only for elders. Elders also get `questionsEmail: {count, groups}` (who a new post's email reaches) |
| `cgSaveQuestions` | elder | `{token, id?, sunday (YYYY-MM-DD), passage (≤200), title (≤120), body (≤20,000), preacher? (≤120), email? (new only)}` → `{item, emailed, emailFailed, emailPaused}`. One live set per `sunday`. See [discussion questions](#weekly-discussion-questions-dec-30-2026) |
| `cgDeleteQuestions` | elder | `{token, id}` → `{id}` (soft `deletedAt`; the date can be posted again) |
| `cgSaveGuide` | elder | `{token, id?, kind (create), title (≤120), …}` page: `body` (≤20,000, required), `subtitle?`, `order?` (1–9999); link: `url` (https only, ≤500), `note?`, `featured?` → `{item}`. Kind can't change |
| `cgDeleteGuide` | elder | `{token, id}` → `{id}` (soft `deletedAt`) |
| `cgAdmin` | elder | `{token}` → `{groups (live by order, then archived), members, people: [{id, name, groupLeader, elder}] (active, no emails), unassignedLeaders, guests (all live groups, with groupName), households: {total, unplaced}}` |

#### Weekly discussion questions (Dec 30, 2026)

Tab `CgQuestions` (lazy): `id, sunday, title, passage, preacher, body, emailedAt, createdBy, createdAt, updatedAt, deletedAt`. It is its own
tab, so an older `Code.gs` keeps working beside it. `questions[]` in `cgListGuide` is latest sermon first:
`{id, kind: "questions", sunday, title, passage, preacher, body, createdAt, updatedAt}`. `cgOverview.questions` and `getHome.questions`
are the latest set without `body`, or `null` (`getHome`: `null` outside the area).

- **Email**: only the first post, only with `email: true`, never on an edit. To active leaders and support leaders of live groups, once
  each, never the poster. Groups whose name matches `CG_Q_OWN_CONTENT_RE` (marriage, relational wisdom, training) have their own
  material and are skipped. The post is saved first; a mail failure never undoes it. `emailPaused`: the daily allowance was low, nothing sent.
- **Reminder**: `remindQuestions_()` runs at the start of `syncPreachingCalendar()` and `syncPlanningCenter()` (both hourly), so it needs no
  trigger. On Thursdays from `CG_Q_REMIND_HOUR`, if Sunday's date is inside `CG_Q_WEEKS` and has no questions, one email goes to the
  elder the preaching calendar names, else to all elders. Script Property `QUESTIONS_REMINDED_FOR` keeps it to one per date.
  **`CG_Q_WEEKS` lists 2027 only: add each new year's weeks.** A year with none listed is reminded every week.
- `sendSampleQuestionEmails()`: run by hand; mails samples to the first active elder in `People` and nobody else.

#### `cgSetFamilyRole` rules (Dec 16, 2026; design consult `build-cg-people-link-consult.log`)

Order: ids and `teamRole` allowlist (`validation-error`) → everything else under the script lock → group live (`not-found`) →
in the group / can manage (`forbidden`) → can assign (`forbidden`) → leader seat (`forbidden` for non-elders) → the person.

1. The person must be live, in a live household that is **placed live in this group**, else `validation-error`.
2. **Children are refused for everyone, elders included** (`isChild`, or `age` parses to under 18).
3. **Account:** already linked (`personId`) → that account. Otherwise the church-list email: blank / malformed → refused ("ask an
   elder"); the same email on **more than one live church-list person** → refused as ambiguous (shared family emails); an
   existing `People` row with that email → linked to it (`account: "existing"`); none → a new account is created.
4. **Inactive account → `forbidden` for everyone** (only an elder's Admin reactivation turns an account back on). `none` is
   still allowed for an inactive account (it only removes a membership).
5. **New account** (the helper `createPerson_`, shared with `savePerson`): `name` = `cleanName_` of the church-list name,
   `email` = `normEmail_` of the church-list email, roles **only `group_leader`**, `__test__` reservation and email uniqueness
   (active and inactive rows) enforced. Nothing is emailed; the person signs in through the normal `requestCode` flow and its
   limits. Before creating, an **unlinked active account with the same name** (case-insensitive) stops it: elders get
   `validation-error` with `duplicateName: true` (the UI opens the link picker); non-elders get `forbidden` ("There’s already a
   hub account with this name; ask an elder to link it.").
6. **Roles:** if the account has neither `elder` nor `group_leader`, `group_leader` is **added**; nothing else is ever added,
   removed or changed.
7. **Writes, in order:** `People` → the link (`personId`, when blank) → `CgMembers` (insert, update the role, or soft-remove for
   `none`; one live row per person per group). `none` never creates an account or a link.
8. **Non-elder guardrails:** `leader` is refused; a row whose account's current role in this group is `leader`, the caller's own
   account, and any account with the `elder` role are refused; rate limit **10 new `CgMembers` rows per hour**
   (`CG_MEMBER_MAX_PER_HOUR`, counted by `createdBy`, removed rows included; changing an existing role is not counted) →
   `rate-limited` with `retryAfterSec`.

`linkCgPeopleByEmail(dryRun)` (editor function, run once by Cristian; **no argument = dry run**; `linkCgPeopleByEmailApply()`
runs it for real): links a live adult church-list person to a hub account by email only when the person has no link yet, the
email is on exactly **one** live adult row of the list, and exactly one `People` row has it and it is active. It never creates
accounts or changes `People`, roles or memberships. It logs **counts only** (console, plus one `cg.link.bulk` Log row
`linked=N; via=email`), never names or emails.

Archiving a group: it leaves `cgOverview`, `cgGetGroup` (`not-found`) and every `myGroups`; its placements stop counting,
so its families show as free in the picker. Its `CgMembers`, `CgPlacements` and `CgGuests` rows are kept as they are.

### Log actions (targetType `cg`; `getUpdates` never shows them)

`cg.group.add`, `cg.group.update`, `cg.group.archive`, `cg.group.restore` (`name=…`), `cg.member.add`,
`cg.member.update` (`group=…; teamRole=…`, affectedPersonId = the person), `cg.member.remove`, `cg.place`
(`group=…; status=reached; householdId=<UUID>`), `cg.status` (`group=…; status=…`), `cg.unplace`
(`group=…; householdId=<UUID>`), `cg.guest.add`, `cg.guest.update`, `cg.guest.delete` (`group=…`), `cg.guide.add`,
`cg.guide.update` (`kind=…; title=…`), `cg.guide.delete`. Details never contain family, guest or congregant names, phone
numbers or emails; `cg.place` / `cg.unplace` carry the household's **id** (a UUID, no PII) so a placement can be traced.

People linking (Dec 16, 2026), all ids and roles only: `cg.link` (targetId = the `CgHouseholdPeople` id, affectedPersonId = the
account; detail `via=elder` or `via=family`), `cg.unlink` (`via=elder`), `cg.link.bulk` (`linked=N; via=email`), and from
`cgSetFamilyRole` `cg.member.add` / `cg.member.update` / `cg.member.remove` with detail `group=…; teamRole=…;
householdPersonId=<UUID>`. Accounts it creates or extends log `person.add` (`roles=group_leader; via=cg`) and `person.update`
(`roles=…; via=cg`), actor = the caller.

### Setup (run from the Apps Script editor)

- `setupCommunityGroups()`: creates the 8 tabs with headers; idempotent (existing tabs and rows untouched).
- **The one-time import (`importCommunityGroups()`) was removed in security batch 1** (Cristian approved, Dec 2026): the
  migration is done, and dropping it removes the only `SpreadsheetApp.openById` call, so the project no longer needs the
  "all your spreadsheets" OAuth scope. The rows it brought in stay as they are (`legacyId` keeps the old id;
  `CgLegacyLeaders` stays as the checklist). The `CG_IMPORT_SHEET_ID` Script Property is no longer read and should be
  deleted (see docs/security-batch1-handoff.md). Refreshing the church list by re-import is no longer possible.

## Journey Class (Cristian approved, Dec 10, 2026; built Dec 11)

The membership class area: who to invite, the term's schedule and attendance, students, pastoral interviews and childcare.
Area `journey_class`, state `built`, roles `["elder"]`. (Shepherding, built Dec 18–19, has its own section below.) See
docs/journey-mini-spec.md for the product notes and docs/journey-handoff.md for setup.

**Demo data only until the subdomain move.** No real names, phones, emails or notes anywhere. `seedJourneyDemo()` adds
made-up people ("Demo Student One", "Demo Prospect Six", `555-01xx`, `@example.org`), every one with `demo = TRUE`, and the
client shows a "Demo data" banner while any demo row exists. `purgeJourneyDemo()` deletes exactly the `demo = TRUE` rows.

### Sheet tabs (created by `setupJourney()`, or lazily on first use)

| Tab | Columns |
|---|---|
| `JcTerms` | id, name, startDate, weeks, sessionsRequired, questionnaireDueWeek, classRoom, childcareRoom, status (`active`/`archived`), demo, createdBy, createdAt, updatedAt |
| `JcWeeks` | id, termId, week, date, milestone, milestoneCore, milestoneOwner, teacherId, chapter, chapterTitle, announcements, demo, createdAt, updatedAt |
| `JcProspects` | id, name, phone, email, household, notes, firstSeen, source (`manual`/`planningcenter`), externalId, status, statusBy, statusAt, claimedBy, claimedByName, claimedAt, studentId, demo, createdBy, createdAt, updatedAt, deletedAt |
| `JcStudents` | id, termId, prospectId, name, phone, email, household, pcProfile, source (`manual`/`prospect`/`planningcenter`), externalId, questionnaireReceived, questionnaireDate, bgStatus, bgDate, interviewElderId, interviewLocation, interviewDate, interviewTime, joining, notes, demo, createdBy, createdAt, updatedAt, deletedAt |
| `JcChildren` | id, studentId, name, age, demo, createdAt, updatedAt, deletedAt |
| `JcAttendance` | id, termId, week, personType (`student`/`child`), personId, present, markedBy, demo, createdAt, updatedAt |
| `JcChildcare` | id, termId, week, room, volunteer1, volunteer2, volunteer3, confirmed, notes, demo, createdAt, updatedAt |
| `JcVolunteers` | id, name, phone, email, bgStatus, bgDate, demo, createdAt, updatedAt, deletedAt |

Every cell goes through `safeCell_` (formula-like text stored as text). Deletes are soft (`deletedAt`). `claimedByName` is
only for claims that don't point at a hub person (the demo seed's "Demo Elder One/Two"); real claims use `claimedBy`.

### Permissions (server-enforced on every call)

Every action: authenticate → active person → area role (`JC_AREA_ROLES = ["elder"]`, message "Journey Class is for
elders.") → the capability the action needs → tabs ensured. Capabilities live in one table, all `["elder"]` today:

| Capability | Lets you |
|---|---|
| `terms` | add / edit / archive / restore terms |
| `schedule` | edit a week (date, chapter, title, teacher, milestone, announcements) |
| `attendance` | mark class attendance |
| `invite` | see / add / edit / claim / mark prospects |
| `claimsAdmin` | release or reassign someone else's claim |
| `students` | add / edit / remove students and children; mark a prospect `committed` |
| `contact` | see and send phones, emails, households and children |
| `interviews` | see and edit the membership pipeline (questionnaire, background check, interview, joining, notes) |
| `childcare` | childcare schedule, volunteers, child attendance |

**Widening later** (e.g. a future teacher role): add the role to `JC_AREA_ROLES` (and `AREAS`, `ROLES` if it's new) and to
the capabilities it should get. Sections of the bundle follow the caller's capabilities: without `contact` the bundle has no
`phone` / `email` / `household` / `children` keys at all; without `interviews` no interview keys; without `childcare` no
childcare, volunteers or child attendance. runTests covers a widened "invite only" role. **Contact details are never sent to
anyone without `contact`.**

Archived terms are read-only: every write into one answers `validation-error` "This term is archived…", except
`jcSaveTerm` (to restore it).

### Calculations (all on the server, in `jcBundle_`)

- **Current term**: an active term running now (latest start), else the next upcoming one, else the most recent past one.
- **Week status**: `done` (before this Sunday–Saturday week) · `this_week` · `upcoming`. A week is **held** once its date is
  today or earlier. `currentWeek` = this week, else the last held week, else 1 (Attendance opens on it).
- **Per student**: `attended` (weeks marked present), `rate` (attended / weeks held, %), `eligible` (attended ≥
  `sessionsRequired`), `pace`: `met` · `on_track` · `at_risk` (needs every remaining class) · `below` (can't reach it any
  more). `complete` = has phone and email.
- **Interview status** (first match): `not_joining` (joining = no) → `needs_questionnaire` → `needs_interview_date` →
  `scheduled` (date in the future; `daysOut` counts down) → `undecided` (held, joining not yes) → `needs_sessions` (not
  eligible) → `ready`.
- **Childcare**: each scheduled name is matched (case-insensitive) to the volunteer roster: `cleared` (bg `cleared` or
  `not_required`), `not_cleared`, `unmatched`. Weeks not yet done get `warnings` (`unstaffed`, `not_cleared`, `unmatched`).
  `kidsIn` = children marked present that week. Room defaults to the term's childcare room.
- **Dashboard**: enrolled, weeksDone / weeksTotal, avgAttendance (present / (enrolled × weeks held)), metRequirement,
  belowPace, questionnairesIn / Out, interviewsScheduled, ready, joining {yes, undecided, no}, incompleteContact,
  childcare {unstaffed[weeks], notCleared[{week, name, match}], unconfirmed[weeks]}, eligibility[] — `null` for sections
  the caller can't see.

### Shapes

```ts
JourneyBundle = {
  ok: true, today: "YYYY-MM-DD", can: { terms, schedule, attendance, invite, claimsAdmin, students, contact, interviews, childcare: boolean },
  demo: boolean,            // any demo row exists → client shows the "Demo data" banner
  pcSync: boolean,          // JOURNEY_PC_SYNC_ENABLED (false by default)
  terms: JcTerm[] (newest first, each with current: boolean), elders: [{id, name}],
  term: JcTerm | null,      // the term shown (termId, else the current one); null = no term yet
  weeks: [{ id, week, date, status, held, milestone, milestoneCore, milestoneOwner, teacherId, teacherName, chapter,
            chapterTitle, announcements, presentCount, attendancePct (null before the week is held), questionnaireDue }],
  currentWeek: number,
  students: [{ id, name, source, prospectId, pcProfile, demo, complete, attended, rate, eligible, pace,
               // contact: phone, email, household, missing: ["phone"|"email"], children: [{id, name, age}]
               // interviews: questionnaireReceived, questionnaireDate, bgStatus, bgDate, interviewElderId, interviewElderName,
               //   interviewLocation, interviewDate, interviewTime, joining, notes, interviewStatus, interviewStatusLabel, daysOut
             }],
  children: [{ id, studentId, name, age, household, parentName, demo }],          // childcare
  attendance: { student: { [week]: personId[] }, child: { [week]: personId[] } },  // child only with childcare
  childcare: [{ week, date, status, room, volunteers: [{name, volunteerId, bgStatus, match}], confirmed, notes, kidsIn, warnings }],
  volunteers: [{ id, name, bgStatus, bgDate, cleared, demo /* contact: phone, email */ }],
  prospects: [{ id, name, notes, firstSeen, monthsAt, source, status, statusByName, statusAt, claimedBy, claimedByName,
                claimedAt, mine, studentId, demo, createdAt /* contact: phone, email, household */ }],   // invite
  dashboard: {…} | null
}
JcTerm = { id, name, startDate, endDate, weeks, sessionsRequired, questionnaireDueWeek, classRoom, childcareRoom,
           status: "active" | "archived", demo }
```

Prospect `status`: `""` (no marker) · `going_to_reach_out` · `reached_out` · `committed` · `not_now`. Background check
`bgStatus`: `""` · `not_started` · `requested` · `pending` · `cleared` · `expired` · `not_required`. `joining`: `""` · `yes` ·
`no` · `undecided`.

### Actions

Writes use patch semantics (a field left out is unchanged) and answer with the **whole bundle** for the term in
`termId` (when it is a live term), so the client never re-fetches; `jcSetAttendance` answers small for speed.

| Action | Capability | Payload → reply |
|---|---|---|
| `journeyGet` | area | `{token, termId?}` → bundle (`not-found` for an unknown term) |
| `jcSaveTerm` | terms | `{id?, name, startDate, weeks?=8, sessionsRequired?=5, questionnaireDueWeek?=7, classRoom?, childcareRoom?, status?}` → bundle. Create fills week rows with the curriculum (Ch. 1 Chosen by God · 2 The Gospel · 3 & 4 The Church & Membership · 5 Spiritual Gifts · 6 Community · 7 Giving & Serving · 8 Church Leadership · 9 untitled) and milestones (week 1 welcome night + questionnaires handed out, 2 childcare confirmed, 4 mid-term check, 5 start booking interviews, questionnaire week "questionnaires due", last week "interviews wrap up"). More weeks adds rows; a new start date moves every week still on its default date. Weeks 1–16; sessions and questionnaire week ≤ weeks. |
| `jcSaveWeek` | schedule | `{id, date?, chapter?, chapterTitle?, teacherId? (active elder or ""), milestone?, milestoneCore?, milestoneOwner?, announcements?}` → bundle |
| `jcSaveProspect` | invite (+ contact for phone/email/household) | `{id?, name, phone?, email?, household?, notes? (≤300), firstSeen? (not in the future)}` → bundle + `prospectId`. Same live name twice refused. |
| `jcClaimProspect` | invite | `{id, op: "claim"\|"unclaim"\|"assign", personId?}` → bundle. `claim` only when nobody holds it ("Already claimed by X"); `unclaim` / `assign` by the claimer or `claimsAdmin`; `assign` needs an active person with the invite capability. |
| `jcSetProspectStatus` | invite (+ students for `committed`) | `{id, status, termId?}` → bundle + `prospectId`. `committed` adds a linked student to `termId` (else the current term; never an archived one) → `studentId`. Moving off `committed` soft-removes that student only if nothing was recorded for them (`studentRemoved: true`), else keeps them (`studentKept: true`). |
| `jcSaveStudent` | students (+ contact) | `{id?, termId (create), name, phone?, email?, household?, pcProfile?}` → bundle + `studentId`. One live name per term. |
| `jcSaveInterview` | interviews | `{id, questionnaireReceived?, questionnaireDate?, bgStatus?, bgDate?, interviewElderId? (active elder), interviewDate?, interviewTime? (HH:MM), interviewLocation?, joining?, notes? (≤300)}` → bundle + `studentId`. Ticking the questionnaire stamps today if no date; unticking clears it. |
| `jcSaveChild` | students + contact | `{id?, studentId (create), name, age?}` → bundle + `childId` |
| `jcSaveVolunteer` | childcare (+ contact) | `{id?, name, phone?, email?, bgStatus?, bgDate?}` → bundle + `volunteerId`. Names unique (they're matched to the schedule by name). |
| `jcSaveChildcare` | childcare | `{termId, week, room?, volunteers? (≤3 names), confirmed?, notes?}` → bundle. One row per (term, week), created on first save. |
| `jcSetAttendance` | attendance (student) / childcare (child) | `{termId, week, personType, personId, present}` → `{ok, termId, week, personType, personId, present, presentCount, total}`. One row per (term, week, person); the person must be in the term. |
| `jcDelete` | prospect: invite · student/child: students · volunteer: childcare | `{kind, id, termId?}` → bundle + `id`. Soft. A committed prospect's student stays on the roster. |

### Log actions (targetType `journey`; `getUpdates` never shows them)

`jc.term.add` / `update` / `archive` / `restore`, `jc.week.update`, `jc.prospect.add` / `update` / `claim` / `unclaim` /
`assign` / `status` / `delete`, `jc.student.add` / `update` / `delete`, `jc.interview.update`, `jc.child.add` / `update` /
`delete`, `jc.volunteer.add` / `update` / `delete`, `jc.childcare.update` (the Planning Center sync logs counts to the
execution log only, no Log rows). Details carry **ids only**
(`prospectId=…`, `studentId=…; termId=…`, `status=…`, `week=…`) — never names, phones, emails or notes. Attendance taps
write no Log row (each `JcAttendance` row keeps `markedBy` + `updatedAt`), so a class night doesn't flood the Log.

### Planning Center sync (built, **off by default**)

`syncJourneyPlanningCenter()` does nothing unless the Script Property `JOURNEY_PC_SYNC_ENABLED` is `true`. Nothing real
flows until Cristian turns it on after the subdomain move. Script Properties:

| Property | Default | Meaning |
|---|---|---|
| `JOURNEY_PC_SYNC_ENABLED` | unset (off) | `true` turns the sync on |
| `JOURNEY_PC_REGISTRATION_ID` | unset | Registrations signup id for the future Journey Class signup page; unset = no student import |
| `JOURNEY_PC_TERM_ID` | unset | the JcTerms id signups go into (else the current term) |
| `JOURNEY_PC_MEMBER_VALUES` | `Member` | comma list of Planning Center membership values that are **not** prospects |

Credentials are the existing `PC_APP_ID` / `PC_SECRET`. Missing credentials → skipped, nothing fetched.

- **Prospects** (People API): active adults (not `child`) created ≥ 6 months ago whose membership isn't in
  `JOURNEY_PC_MEMBER_VALUES`, with primary phone and email. Upserted by `externalId` (`source: planningcenter`); the sync
  never changes a status or claim. A synced prospect that disappears is soft-removed only if nobody claimed or marked them.
- **Students** (Registrations API, only with `JOURNEY_PC_REGISTRATION_ID`): attendees of that signup (canceled ones skipped)
  are upserted into the term by `externalId`; never deleted by the sync. **The Registrations endpoint
  (`/registrations/v2/signups/{id}/attendees?include=person`) must be checked against Planning Center's docs before turning
  this on** (see docs/journey-handoff.md).
- `setupJourneyPcSync()` adds an hourly trigger, and refuses while the flag is off.

### Setup (run from the Apps Script editor)

- `setupJourney()`: creates the 8 tabs with headers; idempotent.
- `seedJourneyDemo()`: made-up demo data (refuses if demo rows already exist, or if a real active term exists). One demo
  term "Demo term (made-up people)" with week 7 this week, 7 students (one via a committed prospect), 8 prospects, 3
  children, attendance for weeks 1–6, 3 volunteers (one pending), childcare weeks 1–7 (week 7 has an unconfirmed pending
  volunteer and "Demo Helper Nine", who isn't on the roster; week 8 unstaffed).
- `purgeJourneyDemo()`: deletes every `demo = TRUE` Journey row and nothing else; logs how many hand-added rows still point
  at the removed demo term (they are kept).

## Shepherding (Cristian approved; built Dec 18, finished Dec 19, 2026)

The elders' weekly care list, migrated from the old Claude-side "Trinity Shepherding" page. Area `shepherding`, state
`built`, roles `["elder"]`. Product notes, fidelity notes and setup: docs/shepherding-handoff.md.

**Elder-only, demo data only.** Every action authenticates the device token, requires the `elder` role (`SH_AREA_ROLES`)
and then the capability in `SH_CAPS` (all `elder` today; widen there, server-side). Anyone else gets `forbidden`
(`message` "Shepherding is for elders." / "Only elders can do that in Shepherding."), and nothing is read, written or audited.
**Fresh start: no old data is imported** (history lives in Planning Center). Until the final subdomain decision and the
Planning Center switch-on, the only rows are the made-up ones from `seedShepherdingDemo()` ("Demo Family 01", `555-01xx`,
`@example.org`, every row `demo = TRUE`), and the screen shows a "Demo data" banner while any demo family or demo Journey Class
person exists (`demo: true` in the bundle). No real names, phones, emails or notes appear in code, tests, seed data or docs.
This Shepherding "Journey Class" tab (`ShCandidates` / `ShInvites`) is separate from the hub's Journey Class area (`Jc*`).

### Sheet tabs (created by `setupShepherding()`, or lazily on first use — after the elder check)

| Tab | Columns |
|---|---|
| `ShFamilies` | id, name, group, order, primaryPersonId, source, externalId, demo, createdAt, updatedAt, deletedAt |
| `ShPeople` | id, familyId, name, isChild, phone, email, order, source, externalId, demo, createdAt, updatedAt, deletedAt |
| `ShCare` | id, familyId, cycleKey, status (`""`\|`claimed`\|`reached`), elderId, elderName, claimedAt, lastReached, prevReached, lastReachedById, lastReachedByName, followup, followupNote, followupById, followupByName, followupAt, resolvedById, resolvedAt, demo, createdAt, updatedAt, updatedById |
| `ShWeeks` | id, weekKey (a Sunday), familyIds, carriedIds, demo, createdAt |
| `ShPrayer` | id, familyId, personId, text, byId, byName, status (`queued`\|`sent`), externalId, demo, createdAt, updatedAt, deletedAt |
| `ShNotes` | id, familyId, personId, text, kind (`note`\|`followup`), byId, byName, toPC, status (`dashboard`\|`queued`\|`sent`), externalId, demo, createdAt, updatedAt, deletedAt |
| `ShRecentPrayer` | id, familyId, name, date, text, externalId, demo, createdAt, deletedAt (recent Planning Center prayer requests; filled by the sync only) |
| `ShCandidates` | id, name, since, household, phone, email, externalId, source, demo, createdAt, updatedAt, deletedAt |
| `ShInvites` | id, candidateId, status (`invited`\|`coming`\|`notnow`), byId, byName, demo, updatedAt |
| `ShAudit` | id, at, actorId, kind (`read`\|`write`), action, targetId, detail |

Real rows name elders by `*Id` (a `People.id`); demo rows carry a stored demo name in the `*Name` column instead, so no real
person is attached to demo data. Removing is always soft (`deletedAt`); `ShAudit` is never purged and no action returns it.
Every value is written through `safeCell_`.

### Settings keys (all optional; defaults are the old page's)

`shepherding_anchor` (a date, default `2026-09-28`; kept exactly as the old page counts weeks from it), `shepherding_groups` (1–52, default 9), `shepherding_per_week`
(1–50, default 10), `shepherding_start_week` (a Sunday that holds the first list until that week arrives).

### Rotation (server-side, so every elder sees one list)

A faithful port of the old page. Weeks start on **Sunday** (`Settings.timezone`). Families sit in `groups` groups; the group
whose turn it is = whole weeks since the anchor, modulo `groups`. The first list is that group. After that the list is a
rolling queue of `perWeek` families: **families nobody claimed carry over** to the next week (capped at `perWeek`); only the
spots freed by claimed or reached families are filled with the next families due (last listed + one full cycle, never listed =
anchor + its group). A claim or reached mark only counts for the round it was made in (`ShCare.cycleKey` = the week the family
was last listed, else its group's turn); the follow-up flag is not round-bound. A new round's first write never revives an old
round's claim. The week's list is stored once (`ShWeeks`) the first time anyone opens the area that week.

### Bundle (the reply of every action)

```ts
ShBundle = {
  ok: true, demo: boolean, pc: { sync: boolean, push: boolean }, today: "YYYY-MM-DD",
  can: { view, care, notes, prayer, invites, contact: boolean },
  me: { id, name },                       // short name; elders sharing a first name get "First L."
  elders: { id, name }[],                 // active elders (the per-elder chips on This week)
  config: { anchor, groups, perWeek },
  week: { key, end, families: id[], carried: id[], lateWeek: boolean },   // lateWeek = Thursday or later in the current week
  families: ShFamily[], prayer: ShPrayer[], candidates: ShCandidate[]
}
ShFamily = { id, name, group, order, primaryId, people: { id, name, child, phone?, email? }[],   // phone/email only with `contact`
  status: ""|"claimed"|"reached", elder: string, mine: boolean,
  followup: boolean, followupNote: string, followupBy: string, lastReached: "YYYY-MM-DD"|"", lastReachedBy: string,
  recentPrayer: { date, name, text }[],   // Planning Center requests inside 30 days, newest first
  noteCount: number, notes: { id, by, about, createdAt, kind, toPC, status, text }[],   // newest 5
  inWeek: boolean, carried: boolean }
ShPrayer = { id, familyId, familyName, personName, by, createdAt, text, status: "queued"|"sent" }   // newest 40
ShCandidate = { id, name, since, household, status: ""|"invited"|"coming"|"notnow", by, updatedAt, phone?, email? }   // oldest first
```

### Actions

Every write answers with the whole fresh bundle, so the client never re-fetches. Errors are the canonical ones
(`signed-out`, `forbidden`, `not-found`, `validation-error` with `field`, `busy`).

| Action | Capability | Payload → reply |
|---|---|---|
| `shepherdingGet` | view | `{token}` → bundle. Stores this week's list the first time. |
| `shSetCare` | care | `{token, familyId, op, note?, personId?}` → bundle. `op`: `claim` ("I’ll reach out"; refused with "Already claimed by X." / "X already reached out this round."), `release` (only the claimer; not once reached), `reached` ("Mark reached"; only the claimer; stamps today and who), `undo` ("Undo reached"; back to claimed, last-reached date restored), `flag` ("Flag for follow-up"; `note` ≤ 140 characters about `personId`; a non-empty note is also queued as a "Follow-up: …" Elder Note), `resolve` ("Follow-up done"). Repeating an op that is already done changes nothing and is not audited. |
| `shSaveNote` | notes | `{token, familyId, personId?, text (≤ 1000, required), toPC?: boolean}` → bundle. `toPC` queues it for Elder Notes in Planning Center ("Going to Elder Notes"); otherwise "Dashboard only". A person from another family falls back to the family's primary person. |
| `shSavePrayer` | prayer | `{token, familyId, personId?, text (≤ 1000, required)}` → bundle. Queued for the prayer team ("Waiting to send"). |
| `shSetInvite` | invites | `{token, candidateId, status: ""\|"invited"\|"coming"\|"notnow"}` → bundle. One `ShInvites` row per person. |

Messages the client shows as the old page did: "Write the note first.", "Write the request first.", "Couldn’t save. …".

### Care logging (`ShAudit`; not the hub `Log`, never shown by `getUpdates`)

**Every read and write** by an elder adds one `ShAudit` row: `actorId` (the elder's `People.id`), `at` (UTC ISO), `kind`,
`action`, `targetId` (a family or candidate id) and a short `detail` of counts and flags only (`families=27`, `op=claim`,
`op=flag; note=1`, `toPC=1`, `status=invited`). **Never note, follow-up or prayer text, names, phones or emails.** The row is
written *before* the data is returned or changed, so a failed audit write stops the call. Actions: `shepherding.get` (read),
`shepherding.care.claim|release|reached|undo|flag|resolve`, `shepherding.note.add`, `shepherding.prayer.add`,
`shepherding.invite` (write).

### Sessions, sign-in and devices

Elders' devices last **30 days sliding / 90 days absolute** (everyone else 90 / 180), so a Shepherding phone must be used at
least monthly and is re-verified by emailed code at least every 90 days. Signing in on a new device emails the person a
"New sign-in to Trinity Hub" notice (device label and time only; no code, no token) — tested for an elder's first device.
Deactivating an elder or revoking a device ends access immediately (roles and `active` are re-read on every call).

### Planning Center (built, **off by default**)

Two independent switches, both unset by default; with both off **no Planning Center call is ever made**. Credentials are the
existing `PC_APP_ID` / `PC_SECRET`. Demo and real rows never mix: the sync refuses (before any call) while any demo row exists.

| Script Property | Default | Meaning |
|---|---|---|
| `SHEPHERDING_PC_SYNC_ENABLED` | unset (off) | `true` turns the roster sync on |
| `SHEPHERDING_PC_PUSH_ENABLED` | unset (off) | `true` turns the Elder Notes / Prayer Request push-back on |
| `SHEPHERDING_PC_NOTE_CATEGORY_ID` | unset | People note category id for "Elder Notes" (digits) |
| `SHEPHERDING_PC_PRAYER_CATEGORY_ID` | unset | note category id prayer requests are filed under (digits) |
| `SHEPHERDING_PC_MEMBER_VALUES` | `Member` | comma list of Planning Center membership values that count as members |

- `syncShepherdingPlanningCenter()` (People API, read-only): active people with emails, phone numbers and households. A
  household with at least one adult member becomes a family (adults first, children flagged, primary = the household's primary
  contact); families are ordered by name and dealt into the groups. Adults who are not members and were added ≥ 6 months ago
  fill the Journey Class tab. Upserted by `externalId` (`source: planningcenter`); removed people / families are soft-deleted;
  nobody with an invitation marker is removed; a reply that would remove most of the roster removes nobody.
- `pushShepherdingToPlanningCenter()` (People API, **writes** notes): queued Elder Notes (ticked, or follow-ups) and prayer
  requests become a Planning Center note on the person (at most 20 per run, oldest first; a failure stops the run and leaves the
  rest queued; the error message is the HTTP status only). Demo rows and people without a Planning Center id are never sent.
  **The note categories and the prayer-request route must be checked against Planning Center before this is switched on** (see
  docs/shepherding-handoff.md).
- `setupShepherdingPcSync()` creates daily triggers (sync ≈ 3 am, push ≈ 6 am), only for a switch that is on.

### Setup (run from the Apps Script editor)

- `setupShepherding()`: creates the 10 tabs; idempotent.
- `seedShepherdingDemo()`: 27 made-up families (with children), last week's list with some reached / claimed / flagged
  families (so this week shows the carry-over at work), recent prayer requests, notes, prayer requests and 6 "Demo Attender"
  Journey Class people. Refuses if demo rows already exist or real families exist.
- `purgeShepherdingDemo()`: deletes every `demo = TRUE` Shepherding row (including notes, marks and invitations elders added
  to demo people) and nothing else; `ShAudit` is never touched.

## Preaching Calendar (owner request Dec 18, built Dec 19, 2026)

Elders see who is preaching next. **Read-only in the hub**: the owner keeps editing his Google Sheet "Preaching_Calendar", and an
hourly Apps Script sync copies it into the hub (the same pattern as the Planning Center calendar feed). Area `preaching`, state
`built`, roles `["elder"]` (`PREACHING_AREA_ROLES`; Journey Class and Shepherding are elder-only too, and the request was "elders
can see who's next"; to open it to the calendar team later, add `calendar` to `PREACHING_AREA_ROLES` and to the `preaching` entry
in `AREAS`). Handoff and owner steps: `docs/preaching-calendar-handoff.md`.

### Sheet tab (created lazily; `ensureTab_`, or by `setupPreachingSync()`)

`PreachingCalendar`: `id, date, passage, series, preacher, notes, source, externalId, createdAt, updatedAt, deletedAt`.
- `source` is `"preaching_sheet"` on every synced row. `externalId` = `YYYY-MM-DD#n` (`n` = 0 for the first row dated that day,
  1 for a second row on the same day). Nothing in the hub writes this tab except the sync; there is no save or delete action.
- `date` is `YYYY-MM-DD` (text). Every cell goes through `safeCell_` on write and `unq_` on read, so a cell that starts `=` is
  stored safely and read back as typed.

### Source sheet and how it is read (the sync)

The source is the owner's spreadsheet "Preaching_Calendar": one tab per year named `2026`, `2027`, …; row 1 headers; columns
**A Date, B Passage, C Series, D Preacher, E Notes**. Each sync reads the **current year's and next year's tab** that exist (a
missing tab is skipped).
- **Date (A)**: a real date cell (read in the *source spreadsheet's* timezone), `2026-12-20`, `12/20/2026`, `12/20/26`, `12/20` or
  `Dec 20` (tab year used when the year is missing), `December 20th, 2026`, a leading weekday ("Sun, Dec 20") is ignored. Anything
  else is **not guessed**: a row with content but no readable date is skipped and counted in `skippedRows`. A row with a date and
  nothing else is kept (an open Sunday). Header and wholly blank rows are ignored.
- **Passage (B), Series (C), Preacher (D), Notes (E)**: stored as written (one line, `<` `>` and control characters stripped, capped
  at 200 / 200 / 120 / 500 characters). A blank cell stays blank. **A blank passage is never inferred.** The hub has no separate
  sermon-title column: it shows Series and Notes exactly as the sheet gives them, and only when they are not blank.
- **Advent quirk**: when column B begins `Vintage Christmas:` (any case) the sheet has put the series in B and the Scripture in C,
  so the sync swaps them: `series` = B as written, `passage` = C (a blank C leaves the passage blank). `Vintage Christmas` without a
  colon is not swapped.
- **Upsert** by `externalId`: new rows inserted, changed fields updated (a soft-deleted row that comes back is revived), and a
  synced row whose **year was read this run** but that is no longer in the sheet is soft-deleted. Rows of a year whose tab was not
  read are left alone. Rows with another `source` are never read, changed or deleted. If no year tab exists, or the tabs hold no
  readable date, the run changes **nothing** (the calendar is never cleared by a bad read).
- **Script Properties**: `PREACHING_SHEET_ID` (the spreadsheet id; **unset = the sync no-ops cleanly**: one log line, no error,
  no change; an id that doesn't look like a sheet id also no-ops with a log line). The special value `local` reads the year tabs
  from *this* spreadsheet (see Scope). `PREACHING_LAST_SYNC` is written by the sync (ISO time of the last good run).
- **Functions** (run from the editor): `setupPreachingSync()` (once, after setting the property: creates the tab, replaces any old
  trigger with one hourly trigger, runs a first sync) and `syncPreachingCalendar()` (the hourly target; also safe by hand). It
  returns `{ok, skipped?, reason?, fetched, inserted, updated, deleted, unchanged, skippedRows}`; `reason` is `not-configured`,
  `invalid-id`, `no-year-tabs` or `no-rows`. A sheet that cannot be opened throws (one log line, nothing changed), so Apps Script's
  trigger-failure email reaches the owner.
- **Scope (decision pending, not made in this build).** Opening another spreadsheet (`SpreadsheetApp.openById`) is refused under
  the `spreadsheets.currentonly` scope the project runs on since security batch 1. `appsscript.json` is **not** changed by this
  build. Until the owner / Austin decide, either leave `PREACHING_SHEET_ID` unset (the area shows "not connected yet"), or set it
  to `local` after copying the year tab(s) into the hub spreadsheet, or widen the scope. Full options: the handoff.

### `getPreaching`

Request `{ token }`. **Elders only** (`authenticate` → `PREACHING_AREA_ROLES`; else `forbidden`, "The preaching calendar is for
elders."). Reads only; writes nothing and writes no audit row (it holds no care or personal data).

Response:

```ts
PreachingRow = { id: string, date: "YYYY-MM-DD", passage: string, series: string, preacher: string, notes: string,
                 source: "preaching_sheet" }          // any of passage / series / preacher / notes may be ""
{ ok: true,
  today: "YYYY-MM-DD",            // hub timezone (Settings.timezone)
  next: PreachingRow | null,      // the first row dated today or later (a Sunday that is today counts), else null
  upcoming: PreachingRow[],       // date >= today, oldest first; two rows on one day keep the sheet's order; includes `next` first
  earlier: PreachingRow[],        // January 1 of this year up to yesterday, most recent first
  configured: boolean,            // PREACHING_SHEET_ID is set (so an empty list can say "not connected yet")
  lastSyncedAt: string }          // ISO time of the last good sync, "" if none
```

Rows come from January 1 of the current year (hub timezone) forward, including next year's rows once its tab has synced. No
paging (about 55 rows a year).

### Tests (`runTests`, no live sheet calls; fixture rows via `TEST_PREACHING_SOURCE` / `TEST_PREACHING_ID`)

Date forms and rejects; the Advent swap (plain, any case, blank Scripture, no colon); a blank passage stays blank; tab parsing
(header / blank / undated rows); the sync (unset and bad id no-op, insert, idempotent re-run, update, soft-delete, revive, a year
whose tab was not read is kept, no-tab and no-rows never clear the calendar, a non-synced row is untouched, formula-looking cells);
`getPreaching` (elder gets the shape, group leader / no role / signed out refused, no write action exists, the tile is elder-only,
`configured`); and the pure `preachingView_` (a Sunday that is today is next, same-day order, nothing upcoming → `next: null`).

## Client routes

Hash routes: `#home`, `#projects`, `#project/{id}`, `#updates`, `#me`, `#people`, `#design`, `#calendar`, and (Part 2)
`#groups`, `#group/{id}`, `#guide`, `#guide/{id}`, `#groups-admin`, plus (Dec 11) `#mygroup` and `#all-groups`. The
Community Groups routes need the `community_groups` area; `#groups-admin` and `#all-groups` send non-elders to `#groups`;
`#group` with no id shows `#groups`. Any unknown hash shows Home.

Journey Class (Dec 11): `#journey/{tab}`, tab = `invite` | `dashboard` (default) | `schedule` | `attendance` | `students`
| `interviews` | `childcare`; needs the `journey_class` area (else `#home`). The hub's own bottom tab bar stays (Home lit).
Each tab is the brand hero card (headline with one mint word, lede), the sideways-scrolling tab pills, then
list cards. Headlines: Invite "Invite them *in.*", Dashboard "Where the class *stands.*", Schedule "Week by *week.*",
Attendance = the week's chapter title (eyebrow "Ch. 3 & 4 · Week 3 · date"), Students "Who’s in the *room.*", Interviews
"Almost *home.*", Childcare "Little ones, *loved.*". Attendance and Childcare › Kids in use big round toggles that flip at
once and flip back with a toast if the server refuses; a quiet `journeyGet` refresh follows 1.5 s after the last tap. One
bottom sheet (`#jcSheet`) holds every Journey form and detail view. A "Demo data" banner shows while `bundle.demo` is true.

Shepherding (Dec 18–19): `#shepherding/{tab}`, tab = `week` (default) | `follow` | `all` | `class`; needs the `shepherding`
area (else `#home`; a `forbidden` answer also leaves the area). The hub's bottom bar stays (Home lit). The screen is the old
page's own look (ribbon "Treasure · Grow · Proclaim Christ", "Trinity", "Shepherding · Elders", the 1 Peter 5:2 line, the four
tabs "This week" / "Follow-ups & prayer" (red badge = families flagged) / "All families" / "Journey Class"). The old "I'm
[name]" dropdown is gone: the signed-in elder is the actor and the header shows "I’m {name}". The bundle is re-fetched quietly
every 90 s and when the app returns to the foreground (so one elder's claim shows up for the others), but never while an elder
is typing in a field. Typed drafts, open cards and focus survive a redraw. The "Demo data" banner shows while `bundle.demo`.

Preaching (Dec 19): `#preaching`; needs the `preaching` area (else `#home`; a `forbidden` answer also leaves the area). The hub's
bottom bar stays (Home lit). One call, `getPreaching`, on entry and whenever the app returns to the foreground. The screen: a big
brand card headed "Next sermon" (date with "Today" / "Tomorrow" / "In n days|weeks", then Preacher, Text, and Series / Notes only
when the sheet has them; a blank preacher or text reads "Not set yet"), then "Coming up" from that Sunday forward in one card per
month (each row: day, preacher, text, "series · notes"; the next one carries a "Next" pill), then a collapsed "Earlier this year
(n)". Empty states: not connected yet (`configured: false`), connected but no Sundays, and Sundays that are all past. Read-only: no
buttons that change anything.

Community Groups tab bar (Dec 11, Cristian: "restore the little tabs" of the old leaders app, without Lessons). On every
Community Groups screen the hub's bottom bar is replaced by the area's own bar, so there is only ever one bar:

| Tab | Route | Notes |
|---|---|---|
| Home | `#groups` | Community Groups Home (the old app's Home): welcome card (name; "role · group", or "Admin · all groups" for an elder in no group), "From the Guide" dark card (the most recently updated guide page; it replaces the old lesson-progress card), "Your group" card(s) with Committed / Reached out / New guests stats, "New this week" (the featured guide link) and, for elders, the Admin card. Its titlebar link "‹ Trinity Hub" leaves the area. |
| My group | `#group/{id}` of the caller's first `myGroups` entry; `#mygroup` until `cgOverview` has loaded | `#mygroup` resolves (replaceState) to the caller's own group. A group leader with no group gets an empty state there, never another group. The tab shows a badge with the caller's groups' `counts.newGuests`. |
| Groups | `#all-groups` | Replaces "My group" for an **elder in no group**: every live group as a card with its own name, an "Admin view" eyebrow and the three stats. A group opened from here shows "Admin view" and its back arrow returns here. |
| Guide | `#guide` (and `#guide/{id}`) | Guide / Materials segment. Guide pages show "Leaders’ Guide · Section n" and a "Next:" button. |
| Admin | `#groups-admin` | Elders only (the tab is hidden for everyone else). |

The tab bar uses `cgOverview` (`isAdmin`, `myGroups`); screens that don't load it fetch it in the background. No new
server actions: Home also calls `cgListGuide` for the guide card. The hash is not rewritten while signed out, so `#project/{id}` (the assignment email link) survives
sign-in and opens the project afterwards. Guards (the server refuses anyway):
- `#people`: people who aren't elders are redirected to `#me`.
- `#projects`, `#project/{id}`, `#updates`, `#design`, `#calendar`: redirected to `#home` unless `areas` includes
  `projects`, `projects`, `updates`, `design_requests`, `calendar` respectively. `#project` with no id shows `#projects`.

The Projects and Updates tabs in the bottom bar are drawn only when `areas` includes them. Home tiles: Projects, Design requests,
Calendar, Community Groups, (Dec 11) Journey Class, (Dec 18) Shepherding and (Dec 19) Preaching are live when present (every area is built; "Coming soon" tiles no longer exist). The This week card's top project links to `#project/{id}`.

Step 3 screens: Projects list (Mine / All (elders) / Done segments, + for elders, cards with due date, owner, progress bar,
avatar stack and "x of y"), project detail (dark header with owner, people count, progress and Edit for owner/elders; task
cards with round check, due date, Waiting pill, assignee initials; tap to expand subtasks, notes, assignee chip, Edit/Details
and Add subtask), bottom sheets for project and task/subtask (non-editor assignees get a read-only summary + status
only, and Add subtask under their own task with a "Not assigned / you" picker), and Updates grouped by day. Round checks are
optimistic (flip now, revert + toast on error); submit buttons disable with a spinner while saving.

## Client storage (localStorage, all namespaced `trinity_hub_v1_`)

| Key | Value |
|---|---|
| `trinity_hub_v1_token` | Device token (live mode) |
| `trinity_hub_v1_last_email` | Last email typed on this phone (prefills the email field) |
| `trinity_hub_v1_mock_token`, `trinity_hub_v1_mock_email` | `?mock=1` only; kept apart from the real token |

## Mock mode (`?mock=1`)

`app.js` answers the four Step 1 actions from fixtures without calling the network:
any well-formed email → generic `requestCode` reply; code `123456` → signed in as "Lead Elder"
(roles elder, design); any other code → `invalid-code` with `triesLeft: 4`.
Extra params for visual checks: `&screen=code` (code-entry step), `&screen=home` (bare home),
`&theme=dark` / `&theme=light` (force a colour scheme).

Step 2 additions: fixtures for `getHome`, `updatePreferences`, `listPeopleAdmin`, `savePerson`, `deactivatePerson` and
`revokeDevice` (in-memory, reset on reload; placeholder people at `@example.org` only). Screens:
`&screen=home|projects|updates|me|people` (signs in with the mock token and opens that route). `&screen=home` now shows the
real Home. Other switches:
- `&as=elder|design|member`: who you are (default `elder`, "Lead Elder"; `&as=pastor` is kept as an alias for `elder`).
  Use `&as=design` to check the design-team Home. With `&as=design&screen=people` you're sent to Me by the route guard.
- `&empty=1`: an empty This week card (`dueThisWeek: 0`, `waiting: 0`, `topProject: null`).
- `&quota=ok`: hides the low-quota banner (by default the fixture has 240 left, so the banner shows).
- `&fail=prefs`: `updatePreferences` answers `busy`, to check the toggle revert + toast.
The mock has two active elders ("Lead Elder" and "Sample Elder"). Deactivate or demote "Sample Elder" first; then removing
Lead Elder's own elder role shows `cannot-remove-last-elder`.

Part 4 additions: in-memory fixtures for all seven Design/Calendar actions (placeholder requests and events with dates
relative to today, so Today/Tomorrow/past groups and an overdue request always show). Screens: `&screen=design`,
`&screen=calendar`. `&as=` now also takes `calendar` ("Calendar Helper": group leader + calendar, can edit events, not
invited to a project → no Projects tile or tabs). `&as=design` is also uninvited (Design tile only, no Projects tab);
`&as=member` is invited (Projects only); `&as=elder` can add and edit events (the + button shows). `&empty=1` also empties the
design and calendar lists (empty states). Calendar view fix: `&view=week` opens the Calendar in Week view (default
Month). The mock `listEvents` honours `from`/`to` like the server. Two extra fixtures sit outside the default window (20 days
back, 75 days ahead), so paging to those months shows the range fetch.

Planning Center feed: three calendar fixtures are `source: "planningcenter"` ("Sunday worship" in 2 days, "Choir rehearsal"
in 4, "Christmas Eve services" in 12, with a placeholder long address), so `&screen=calendar` shows the badge in the
Upcoming card, the month day list and `&view=week`. They aren't tappable; the mock `saveEvent`/`deleteEvent` refuse them like
the server.

Step 3 additions: in-memory fixtures for all eight Projects actions with the same permission rules as the server
(5 placeholder projects — 4 active, 1 done — and 16 tasks/subtasks with dates relative to today, plus Log rows behind
Updates). Screens: `&screen=projects`, `&screen=project` (opens "Christmas Eve service"; `&project=mock-project-2` etc.
picks another), `&screen=updates`. Who you are matters: `&as=elder` sees All and can create/edit; `&as=member` ("Team
Member", no roles) is invited through two tasks, sees only those projects read-only, can tick their own tasks and add
subtasks under "Greeters and ushers"; `&as=design` / `&as=calendar` are uninvited (no Projects/Updates tabs or tile; fixtures
reset on reload, so the invitation itself is checked by runTests and on the phone). Other switches:
`&empty=1` (empty lists, empty Updates, empty This week), `&fail=status` (`updateTaskStatus` answers `busy` to see the
optimistic check revert + toast), `&quota=low` (assignment emails come back `paused`).

Part 2 additions: in-memory fixtures for all 15 Community Groups actions with the server's rules. The data is three
placeholder groups (Northside, Riverside, Hillcrest), six placeholder families/people with `555-01xx` numbers and
`@example.org` emails, four placements, three guests, three guide pages (using every Markdown mark the reader supports) and
three materials, one of which needs a link. Screens: `&screen=groups` (Community Groups Home), `&screen=mygroup` (the My
group tab), `&screen=all-groups` (the elders' Groups tab), `&screen=group` (Northside; `&group=mock-group-2` etc.),
`&screen=guide`, `&screen=guidepage` (first page; `&page=mock-guide-2` etc.), `&screen=groups-admin`. Personas (Dec 11:
what each sees in the Community Groups tab bar):

- `&as=elder` (default, Lead Elder) is in **no** group: tabs Home / **Groups** / Guide / Admin, no badge; Home says
  "Admin · all groups" and shows an "All groups" card; `&screen=mygroup` lands on All groups; every group shows "Admin view".
- `&as=elder2` (Sample Elder) leads Riverside: tabs Home / My group / Guide / Admin; My group = Riverside with a badge of
  1 (one new guest); other groups open in admin view with the Admin tab lit.
- `&as=leader` (Group Leader) leads Northside: tabs Home / My group / Guide (no Admin), badge 1; sees only Northside.
- `&as=calendar` has the group_leader role but no group: tabs Home / My group / Guide; Home shows "No group yet" and the My
  group tab shows the empty state.
- `&as=member` / `&as=design` have no area role, so there is no tile.
- `&as=cgmember` (Group Member, security batch 1) is a plain team `member` of Northside: the group opens read-only (names,
  statuses and counts; no phones / emails / guest contact or notes; no Add people / Add guest, status segments, Remove or
  guest Edit). The mock refuses the manage actions for this persona like the server does.
- People linking (Dec 16, 2026): the mock answers `cgLinkHouseholdPerson` and `cgSetFamilyRole` with the same rules as the
  server (placeholder families only, `@example.org`). In Northside, Alex Sample is linked to "Group Member" (a Member badge);
  Riley Example and Pat Placeholder have no account yet (a role creates one), Jordan Sample has no email (refused); in Riverside, Quinn Demo's
  email matches "Team Member" (links an existing account). As the elder (`&as=elder`) the role sheet offers all five roles
  and the link picker; as `&as=leader` it hides Leader and the link controls; `&as=cgmember` sees badges only.

Security batch 1 mock changes: `listMyDevices` (Me › Your devices) and `revokeDevice` for your own devices (any persona;
elders may still revoke anyone's from People and roles); design links must be `https://`; `updateDesignStatus` refuses a
non-involved person grabbing an assigned or non-open request; `cgListHouseholds` shows only the other group's name for a
family placed elsewhere; `cgSaveGroup` checks existence and permission before the name clash. The cgPlace rate limit is
server-only (not mocked).

Team Member is assigned to Northside as connector without an area role, so Groups admin › Leaders shows the
"No area role" pill. `&empty=1` empties groups, assignments, placements and guests.

Journey Class additions (Dec 11): in-memory fixtures for all 13 Journey actions (`mockJc` in app.js), built from the same
made-up people as `seedJourneyDemo` (Demo Student One…Six, Demo Prospect One…Eight, Demo Child One…Three, Demo Volunteer
One…Three, Demo Helper Nine; `555-01xx`, `@example.org`) with dates relative to today, so week 7 is always this week.
`mockJcBundle` is a port of the server's `jcBundle_` (same calculations). Screens: `&screen=journey` (Dashboard) and
`&screen=journey&tab=invite|schedule|attendance|students|interviews|childcare`. Elder personas (`&as=elder`, `&as=elder2`)
see everything; every other persona has no tile and the mock answers `forbidden` like the server. `&empty=1` starts with
no term and no prospects (the "No term yet" states). The mock has no Planning Center sync (`pcSync: false`).

## Tests (`runTests()` in gas/Code.gs)

Run from the Apps Script editor. `TEST_MODE = true` routes every email into `sentEmails[]` (no quota used);
a test clock offset simulates time passing. All test rows use the `__test__` prefix and `cleanupTestData_()` runs in `finally`.

**Security batch 1 (M4) safeguards:**
- **Off by default.** `runTests()` refuses to run (throws, nothing touched) unless the Script Property `ALLOW_TESTS` is
  `true`. Set it for a test round (Project Settings › Script Properties), run, then delete it.
- **Exact-id cleanup.** Every row appended while `TEST_MODE` is on is recorded in a registry `{tab: {id: true}}`
  (`TEST_CREATED_`); `cleanupTestData_(registry)` deletes exactly those ids, never rows matched by a `__test__` prefix,
  name, email or owner. The registry is also saved to the script cache (`th_test_registry`, 6 h) as the run goes, so if a
  run dies before its `finally`, the next run first cleans that leftover registry. A `__test__` People row that is not in
  any registry makes the run stop with an error instead of guessing.
- **Reserved names.** Outside runTests, `savePerson` (name and email), `saveProject`, `saveTask`, `saveDesignRequest`,
  `saveEvent`, `cgSaveGroup`, `cgSaveGuest`, `cgSaveGuide` and (Journey Class) `jcSaveTerm`, `jcSaveProspect` (name and
  email), `jcSaveStudent`, `jcSaveChild` and `jcSaveVolunteer` refuse a name / email / title starting with `__test__`
  (`validation-error`), so real data can never look like test data.
- The run lock is still held for the whole run (row numbers shift on delete, so the live app must not write meanwhile);
  live calls get `busy` and retry. In `TEST_MODE`, `pruneCodes_` / `pruneDevices_` only delete registered rows (the
  test clock runs ahead, so a real prune would remove live rows), and the sign-in rate-limit cache is in-memory.

Speed (Dec 10, 2026): `runTests()` takes the real script lock **once** for the whole run (the live app's writes wait or get
`busy` meanwhile; reads keep working). While `TEST_MODE` is on, the lock wrapper (`scriptLock_`) and flush wrapper (`flush_`)
used by `withLock_`, `authenticate`, `ensureTab_` and `cleanupTestData_` are no-ops; live they are the real `tryLock` and
`SpreadsheetApp.flush()` before every release, exactly as before. `cleanupTestData_()` deletes matching rows with one
`deleteRows` per contiguous run instead of one `deleteRow` per row. Each PASS/FAIL line is logged as soon as it is known;
the end repeats any failures and the `N/M tests passed` summary.

Step 1 cases (implemented): wrong code · expired code · 6th try blocked · 4th code/hr rate-limited (plus 60 s cooldown) ·
prior code invalidated on resend · revoked token rejected · deactivated user token rejected · formula-injection string
escaped. Also: identical reply for unknown email, one-use code, only tokenHash stored, 90-day expiry, areas per role,
crypto sanity (6-digit codes, 43-char tokens, HMAC domain separation, constant-time compare), label cap.

Step 2 cases (implemented): non-elder `savePerson` refused (`forbidden`) · non-elder changing roles refused
(row unchanged) · non-elder (including design) `listPeopleAdmin` / `deactivatePerson` / `revokeDevice` refused · last-elder
self-demotion refused (`cannot-remove-last-elder`), also via `active: false`, `deactivatePerson` and its preview · an elder
may self-demote while another active elder remains, and loses admin access immediately · duplicate email rejected
(active row, inactive row, on edit, case-insensitive) · `updatePreferences` cannot change another person's setting and
requires a boolean · deactivated person's token rejected (Step 1 case, kept) and deactivation revokes all devices, keeps the
row and returns counts (preview changes nothing) · email edit invalidates pending codes and revokes devices (own email
edit keeps the calling device) · `revokeDevice` signs the device out and logs targetType `device` · `getHome` zeros/null
on empty data, `dueThisWeek` (≤ today+7 incl. overdue, skips done-parent subtasks, deleted tasks, archived projects),
`waiting`, `topProject` progress and visibility · `listPeopleAdmin` shape, quota status, role config, no token hashes ·
validation (name, email, roles) · `not-found` for unknown ids · Log rows use targetType `person` with no email in the detail.

Elder role merge cases (implemented): a `__test__` person stored with roles `pastor` is read as an elder (`me` roles
`["elder"]`, every area incl. Projects/Updates, Design requests and Calendar; `listPeopleAdmin` works; design
`canChangeStatus` and calendar `canEdit` are true) · `savePerson` with role `pastor` (add, and on edit mixed with `design`)
→ `validation-error` `field: "roles"`, nothing written · an elder may self-demote while the stored-`pastor` person remains (the
legacy row counts as an elder) · when the stored-`pastor` person is the only elder, demoting, `active: false`,
`deactivatePerson` and its preview are all refused (`cannot-remove-last-elder`) and the row is untouched · saving that
person writes `elder` back to the Sheet and logs `roles normalized=elder` · `roleAreas` has no `pastor` row and starts
with `elder`.

Part 4 cases (implemented): group-leader-only person with no project involvement → `verifyCode`, `me` and `getHome` areas
exclude projects/updates; a task in an archived project or a deleted task is not an invitation; after a live test task is
assigned to them, areas include projects/updates; owning a `done` project is an invitation; elders get them without an
invitation · `listDesignRequests` (and save/status/delete) refused (`forbidden`) without an area role · `saveDesignRequest`
by a design person works (requester = caller, status `open`; with assignee → `taken`), validation (title, neededBy, inactive
assignee, non-http link, status), details formula stored as text · non-requester/non-assignee design person can't edit ·
"take it" assigns caller + `taken` and ignores other fields · assignee can edit · elder can change status/unassign · list
newest first with names (elder sees `canEdit`/`canDelete` true; a non-requester design person sees both false), assignee
picker design-first with no emails · `deleteDesignRequest` by a non-requester non-elder (design) refused; requester and elder
can soft-delete; deleted → `not-found` · design logs carry title only · `listEvents` refused without an area role ·
`saveEvent` without the elder/calendar role refused (`forbidden`), by an elder and by a calendar-role person works,
validation (title, date, time format, end before start, end without start) · `deleteEvent` without the role refused, by an
elder and by calendar works · elder can edit any event · `listEvents` excludes soft-deleted and older-than-7-days events (keeps exactly today − 7), sort order,
`today`, `canEdit` · default window ends at today + 62 (an event at +70 is left out; echoed `from`/`to`) · a `from`/`to`
range returns an event inside it and not one outside it · half/reversed/malformed/over-long ranges → `validation-error` ·
a range call without an area role is still `forbidden` · event logs carry no notes.

Planning Center feed cases (implemented; `fetchJson_` serves fixture pages in `TEST_MODE`, credentials are fake
placeholders, no network): first sync inserts 3 mapped events across 2 pages (query has `per_page=100` and the encoded
`where[starts_at][gte]`; source/externalId set, createdBy/notes blank) · times converted to `Settings.timezone` (expected
values computed independently from the zone offset; includes an instance whose UTC date differs from its local date),
all-day → blank times, `null` location → blank · `listEvents` returns `source` for synced and manual rows · `saveEvent` and
`deleteEvent` refuse a synced row (`validation-error`, row unchanged) · second sync updates a changed title (same row id),
soft-deletes a vanished instance, leaves an unchanged one alone · a manual row is byte-for-byte untouched by both syncs ·
missing credentials → skipped, no fetch, no writes.

Changed Step 1/2 expectations (required by the Part 4 areas rule, nothing else changed): a design-only person signing in now
gets `design_requests` only (was `projects,design_requests`); a no-role person with no project gets `areas: []` (was
`[projects]`); `roleAreas` "Everyone" lists Projects + Updates as `inviteOnly`.

Test isolation: while `TEST_MODE` is on, the last-elder guard counts only `__test__` people, so the tests never depend on
(or touch) the real elder rows (including Cristian's live row, whether it still says `pastor` or already says `elder`). Step 2 and Part 4 tests also seed `__test__` Projects/Tasks rows and create DesignRequests /
Events rows from `__test__` people with `__test__` titles; `cleanupTestData_()` removes them along with the run's People,
Codes, Devices and Log rows — by exact id since security batch 1 (it used to sweep by `__test__` prefix). `runTests()` first creates the DesignRequests / Events tabs if they're missing.

Step 3 cases (implemented; same TEST_MODE speed discipline — no per-call lock/flush, bulk cleanup; projects created
through `saveProject` get UUID ids, which the run's id registry records, so `cleanupTestData_()` removes them and their
tasks and Log rows by id): uninvited person refused by `listProjects` / `listDirectory` / `getUpdates` · non-elder
creating a project refused · `saveProject` validation (title, date, status, inactive owner) · elder creates a project for
an owner (progress 0) and defaults owner to self · owning a project is an invitation · **design-team person requesting a
project they're not in → `forbidden`**, also for a member and for an owner asking for another project; unknown id →
`not-found` · **assignment email** sent to the assignee with subject, project, assigner and `#project/{id}` link; link
base is `Settings.app_url` or the GitHub Pages fallback, never the `/exec` URL · `notifiedAssigneeId` set on assign; task
notes formula stored as text · **duplicate assignment email suppressed** (edit and status change with the same assignee) ·
being assigned is the invitation (areas gain projects/updates) · assignee `listProjects` shows only their project, marked
mine, can't create; elder sees all and can create · assignee `getProject`: read-only project, own task `canStatus` +
`canAddSubtask`, no `canEdit` · directory is active `{id, name}` only, no emails · no email for self-assign or an
opted-out assignee (but `notifiedAssigneeId` still set) · unassigning clears `notifiedAssigneeId` · **quota guard**: under
300 left the email pauses, the task still saves, `notifiedAssigneeId` still set · reassigning emails the new person once ·
inactive assignee and bad title/date/status rejected · **subtask rules** (no subtask of a subtask, parent in another
project, own parent, reparenting a task that has subtasks) · non-editor assignee adds subtasks under their own task (to
self or unassigned) · **non-editor assignee assigning a subtask to an outsider refused**, nothing written, outsider stays
uninvited · non-editor can't add top-level tasks, subtasks on others' tasks, edit, delete, change others' status or edit the
project · outsider can't touch the project · `order` sequential per (project, parent) · `updateTaskStatus` whitelist and
`doneAt` set/cleared, bad status rejected · **progress math** = done / total over live top-level tasks (subtasks and
deleted excluded) · subtask counter, parent not auto-completed · project card `people` owner-first + assignees, "x of y" ·
owner edits their project · `getHome` This week lists the caller's overdue task with its project · `deleteTask` cascades
to subtasks (rows kept), progress drops them, deleted → `not-found` · **Updates scoping**: assignee sees only their
project's project/task rows, newest first, assignment item names actor and assignee, no emails; elder sees both test
projects and never admin/design/event rows · Log rows carry `projectId`, no notes or emails in `detail` · archiving hides
the project from lists and Updates and ends the invitation; elders can still open it, others can't, its tasks are frozen
· every captured email went to a `__test__` address.

Part 2 (Community Groups) cases. These are implemented but have not been run yet: run `runTests()` after the redeploy.
The `__test__` people are elder E1 (no group), elder E2 (leads G2), elder E3 (plain member of G3), leader L1 (G1), support
L2 (G2), a person who becomes group_leader with no group, a no-role person and an inactive person. Live `Cg*` rows may
exist, so every check is relative to `__test__` rows. Cases:

- **Access.** Signed out → `signed-out`. No area role → `forbidden` on every action. Area in `me` only with elder / group_leader. No lesson/quiz actions or tabs exist.
- **Roles never create memberships.** `savePerson` granting group_leader, and granting elder, creates **no** `CgMembers` row. The newly granted elder has no My group.
- **Groups.**
  - Create is elder-only; name is required; duplicate live names are refused, case-insensitively.
  - Live group count grows by exactly the number added (no fixed list).
  - A new group is empty and the creator is not a member.
  - Elder edits name / meets / area. A formula-like name is stored as text and shown as typed.
- **Assignments.**
  - Elder-only; validated (team role, inactive person, unknown group).
  - Leader / support / member assignments work.
  - Assigning a person with no area role reports `hasAreaRole: false` and changes no roles.
  - Re-assigning upserts.
- **My group vs admin view.**
  - **An elder with no group has no My group** and sees every group with label = its name.
  - **An elder viewing a group they're not in gets the group's name**, not "My group".
  - An elder who leads a group gets My group for it and the group's name elsewhere.
  - An elder plain participant gets My group with role member.
  - A leader sees only their group and can't open another group, its picker or the admin.
  - A group_leader with no assignment sees no groups.
  - The admin lists group leaders who have no group.
- **Details.** A leader edits their own group's details; support can't; leaders can't edit other groups.
- **Fixture** (the import and its tests were removed in security batch 1): an "Old North" group, households with UUID ids
  (Rivera family with phone/email and a kid, Sam Park, Jo Kim, two extras) and their people are appended directly, plus a
  committed Rivera placement in Old North and an "Uploaded slides" guide link with an empty url.
- **Families.**
  - The picker shows who is taken and has no phone numbers or emails; a family in another group shows only that group's
    name (no status, no placement id).
  - A leader places a family (status reached).
  - A family can be in only one group at a time, and leaders can't place into other groups.
  - Status changes work, with a whitelist; support from another group is refused.
  - The group screen shows contact details and kids (`canManage: true` for elders and the group's leader).
- **Plain members (security batch 1).** A `member` sees the group with `canManage: false`, no phone/email keys, guests
  without contact or notes; `cgListHouseholds`, `cgPlace`, `cgUpdatePlacement` (status and remove), `cgSaveGuest` (new and
  edit) and `cgDeleteGuest` → `forbidden`, nothing written.
- **Placement rate limit.** With the cap lowered to 3 for the test: the 3rd new placement in an hour → `rate-limited`
  (`retryAfterSec` ≥ 60, nothing written); removing one doesn't give the allowance back; elders aren't limited; after an
  hour it works again. `cg.place` / `cg.unplace` Log rows carry `householdId=<UUID>` and no names.
- **People linking + roles from the family list (Dec 16, 2026).** Own groups, people and families (names are placeholders),
  so the checks above are unaffected:
  - `personId` is a trailing `CgHouseholdPeople` column; both new actions are in the allowlist; linking is elder-only,
    refuses children (flag or age under 18), inactive and unknown accounts and removed people; unlink / relink works; a link
    changes no email or role and creates no membership.
  - `cgSetFamilyRole` refuses: a child (even for elders), a removed person or household, a family not placed in this group,
    no email, a shared email, an inactive account (even for elders), and a duplicate name (elders get `duplicateName`).
  - An existing email links instead of creating (roles kept, `group_leader` added); a linked person uses the linked account;
    a new account gets only `group_leader`; re-saving updates the same `CgMembers` row (no duplicate, no second account);
    `none` soft-removes and keeps the account, roles and link; elders may assign `leader`.
  - The group screen: plain members get `teamRole` but no `id`, `linked`, phone or email; badges need link + active account +
    live membership; a deactivated account shows no badge. `canAssignRoles` is true for the elder and the leader only.
  - Leader (stop point 2): can't assign `leader`, can't touch a leader's row, their own row or an elder's row, can't use an
    inactive account, a duplicate name or `cgLinkHouseholdPerson`; support / connector / plain members can't assign; a group
    they don't lead or a person not placed in theirs is refused; the 11th new assignment in an hour → `rate-limited`
    (removing doesn't give it back; changing an existing role isn't counted; elders aren't limited; it clears after an hour).
  - `linkCgPeopleByEmail()` (no argument) is a dry run; the real run links only a unique adult match (not shared emails,
    missing accounts, children or inactive accounts) and is repeatable; inside `runTests` it only ever touches `__test__` rows.
  - Log rows carry ids and roles only (no names, no emails); `person.add` reads `roles=group_leader; via=cg`.
- **cgSaveGroup order.** A leader renaming another group to a taken name → `forbidden`; an unknown id → `not-found` (not "name taken").
- **Guests.**
  - Validation covers name, date, status and the other-group check.
  - A leader adds and updates a guest; moving a guest to another group is elders only.
  - The admin lists guests with their group name.
  - Deletes are soft, and a second delete → `not-found`.
- **Guide.**
  - Writes are elder-only.
  - Validation covers kind, body and https-only links.
  - A 2,500+ character page body is kept, and a formula-like subtitle is stored as text.
  - Leaders read pages without edit rights. "Needs a link" items are shown to elders only.
  - A page's kind can't change. Deletes are soft.
- **Assignment removal.** Elder-only and soft. The person loses My group but keeps their roles.
- **Archive and restore.**
  - Archiving is elder-only and needs a boolean.
  - An archived group leaves every list, its leader has no My group and gets `not-found`, and the admin shows it as archived.
  - **People, families, assignments and placements all survive**, and its families become free to place.
  - Restore brings the team back, and a family placed elsewhere meanwhile stays there (`released: 1`).
- **Logs.** CG Log rows carry no family/guest names, phone numbers or emails, and `getUpdates` never shows them.

Security batch 1 cases (implemented; not run yet — see docs/security-batch1-handoff.md):
- **runTests guard**: refuses without `ALLOW_TESTS=true` (`testsAllowed_` accepts `true` in any case, trimmed; not `yes`,
  `false` or blank).
- **requestCode**: an unknown email writes no Codes row, gets the same reply and the same cooldown, and `verifyCode` for it
  answers `invalid-code` with `triesLeft: 4` like a known email; known and unknown emails walk the same 16-request sequence
  (4 an hour for 4 hours: 3 + 3 + 3 + 1 accepted) with identical replies, ending in the daily cap ("…today…"); Codes rows are kept 24 h; the global cap
  (lowered to 2 for the test) refuses the next request from any email; the batched prune deletes old rows and keeps a recent one.
- **Sessions**: `auth.signin` / `auth.signout` Log rows carry the device id and label only; a new sign-in emails the person
  (label + time, no code), and is skipped when the quota is low; elder devices get 30-day sliding / 90-day absolute, idle
  expiry and absolute expiry are enforced, expired and revoked rows are pruned; a device revoked between authenticate's read
  and its touch is refused (L2, via the `TEST_AUTH_BEFORE_TOUCH_` seam).
- **updateRow_** writes the whole row in one `setValues` call, every cell through `safeCell_` (formula stored as text).
- **Devices**: `listMyDevices` lists own live devices (current first); a non-elder revoking someone else's device or an
  unknown id → `forbidden`; revoking one's own works.
- **Design (M2)**: an outsider can't grab an assigned request or a non-open one; the requester and the assignee can
  reassign; an open unassigned request can be taken; `http://` links refused.
- **deleteTask** refused in an archived project.
- **Reserved names**: every save action listed above refuses `__test__` values when the test bypass is off.
- **Exact cleanup**: an unregistered `__test__`-looking Log row survives `cleanupTestData_`; the registered one is deleted.

`cleanupTestData_(registry)` deletes exactly the rows this run created (by id), in every tab, including `Cg*` rows.

Journey Class cases (implemented; **not run yet** — see docs/journey-handoff.md). `__test__` people: elders JC Elder One and
Two, a group leader and a no-role person. Live `Jc*` rows may exist, so every check uses this run's own rows; the
capability tables, `TEST_JC_PC` and every lowered setting are restored in `finally`, and every `Jc*` row is removed by exact id.

- **Access.** Signed out → `signed-out`; group leader and no-role person → `forbidden` on all 13 actions, nothing written;
  the tile is live for elders only; every action is in the allowlist.
- **Terms and schedule.** Validation (name, date, weeks 1–16, sessions ≤ weeks, status); defaults 8 / 5 / 7; one week row
  per week with the curriculum (Ch. 1 Chosen by God, Ch. 3 & 4, Ch. 9 untitled) and milestones a week apart; week status
  from the date and Attendance opening on this week; teacher must be an active elder; formula-like chapter title stored as
  text.
- **Invite.** Add by hand; validation (name, email, future first-seen, duplicate name); claim shows who; a second elder
  can't claim a claimed person; reassign; assign needs someone with the invite capability; the claimer releases. **Widening
  test**: with the caps temporarily widened to a group leader for `invite` only, they see prospects with no phone / email /
  household keys, can claim, but can't release an elder's claim, send contact fields, add students or commit; back to
  elder-only they are forbidden again. Status marker records who and when; unknown status refused; committed → linked
  student with contact copied (once); off committed before anything recorded → student soft-removed; parked → reset.
- **Students and children.** Add; completeness flags; same name twice in a term refused; unknown term → `not-found`; a child
  is linked to the student.
- **Attendance.** Tap confirmed with the present count; one row per person per week; validation (week, present, type,
  person not in term); attended / rate / pace (on track, at risk, below, met); week % and average; eligibility follows
  `sessionsRequired`.
- **Interviews.** Status chain needs questionnaire → needs interview date → scheduled (days out) → needs sessions → ready;
  joining no → not joining; validation; notes capped at 300.
- **Childcare.** Volunteers saved, duplicate name and bad status refused; schedule names matched cleared / not cleared /
  unmatched, room from the term; dashboard warnings for weeks ahead only; ≤ 3 volunteers; week outside the term refused;
  child attendance → kids in.
- **Delete and archive.** Soft delete; second delete → `not-found`; unknown kind refused; an archived term is readable and
  frozen for schedule, attendance, students, interviews, childcare and commit; restore reopens it.
- **Planning Center (fixtures, no network).** Off by default (no fetch); enabled without credentials → skipped; People
  fixture inserts non-member adults 6+ months old (members, children and too-new people left out), a second run updates and
  soft-removes an unclaimed vanished prospect but keeps a claimed one, never touching status or claim; Registrations fixture
  inserts and then upserts students into the term, skipping canceled attendees.
- **Logs.** Journey Log rows (targetType `journey`) carry ids only — no names, phones, emails or notes; attendance taps write
  no Log rows; `getUpdates` never shows Journey rows.
- **Demo.** `seedJourneyDemo_` refuses while a real active term exists, seeds (1 term, 8 weeks, 7 students, 8 prospects,
  3 children, volunteers, childcare, attendance, all `demo`), refuses a second seed, and `purgeJourneyDemo_` removes exactly
  the seeded rows.
