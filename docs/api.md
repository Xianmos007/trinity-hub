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
  `updatePreferences`, `listPeopleAdmin`, `savePerson`, `deactivatePerson`, `revokeDevice`; Part 4: `listDesignRequests`,
  `saveDesignRequest`, `updateDesignStatus`, `deleteDesignRequest`, `listEvents`, `saveEvent`, `deleteEvent`; Step 3:
  `listDirectory`, `listProjects`, `getProject`, `saveProject`, `saveTask`, `updateTaskStatus`, `deleteTask`,
  `getUpdates`); anything else → `validation-error`.
- Every response is JSON: `{ ok: true, ... }` or `{ ok: false, error: "<code>", message?: "..." }`.
  `doPost` has a top-level try/catch, so the server never returns a Google HTML error page on purpose.
  If Google returns HTML anyway, the client's `res.json()` try/catch maps it to `bad-response`.
- `GET` on the `/exec` URL returns `{ ok: true, service: "trinity-hub-api" }` (health check only, no data).

## Error codes

| error | Meaning | Used by |
|---|---|---|
| `signed-out` | Token missing, unknown, revoked, expired (90-day sliding / 180-day absolute) or person inactive. Client clears its token and shows sign-in. | `me`, `signOut`, every Step 2, Part 4 and Step 3 action |
| `invalid-code` | Code wrong, malformed, or (indistinguishably) the email isn't an active person. May include `triesLeft`. | `verifyCode` |
| `code-expired` | Latest code for this email is past 10 minutes, already used, or superseded. | `verifyCode` |
| `too-many-tries` | 5 wrong tries on the latest code; it is now dead (6th+ try also returns this). | `verifyCode` |
| `rate-limited` | 60-second resend cooldown, or 3 codes for this email in the last hour. Includes `retryAfterSec`. | `requestCode` |
| `busy` | Could not get the script lock within 10 s (also: couldn't lock to create a missing DesignRequests/Events tab). Retry. | `requestCode`, `verifyCode`, `signOut`, `updatePreferences`, `savePerson`, `deactivatePerson`, `revokeDevice`, every Part 4 action, Step 3 writes |
| `validation-error` | Bad JSON, payload > 32 KB, unknown action, malformed email, or a bad field: empty name, unknown role, non-boolean flag, duplicate email (Step 2); empty title, bad date/time, end before start, bad link, inactive assignee, unknown status (Part 4); inactive owner/assignee, bad subtask parent, task change in an archived project (Step 3). May include `field`. | all |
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
  key: "projects" | "updates" | "shepherding" | "community_groups" | "design_requests" | "calendar" | "journey_class",
  title: string,            // "Projects", "Updates", "Shepherding", "Community Groups", "Design requests", "Calendar", "Journey Class"
  state: "built" | "soon",  // "soon" = dimmed, non-tappable "Coming soon" tile
  inviteOnly?: true         // only in listPeopleAdmin.roleAreas: "Projects (if invited)"
}
```

Areas come from the server `AREAS` config (spec Part 4), in this order:
Projects (invite) · Updates (invite) · Shepherding (elder, soon) · Community Groups (elder, group_leader, soon) ·
Design requests (elder, design, **built**) · Calendar (elder, calendar, **built**) · Journey Class (elder, soon).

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

### `revokeDevice` (elder only)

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
| `person.update` | `person` | changed fields, e.g. `email; roles=elder,design; revokedDevices=1` (or `roles normalized=elder` when only a legacy `pastor` was rewritten) |
| `person.deactivate` | `person` | `revokedDevices=n` |
| `device.revoke` | `device` | `revoked` / `already revoked` |

These are admin logs: Step 3's `getUpdates` must never return them.

## Part 4 (pulled forward): Design requests + Calendar

Source: docs/part4-mini-spec.md. Every action needs `token`, runs `authenticate(token)` first (→ `signed-out`), then an
explicit role check against the person's **current** roles (→ `forbidden` with a message saying who may). Writes go through
`safeCell_()` inside the script lock with `SpreadsheetApp.flush()` before release, and are logged.

### Sheet tabs (new)

| Tab | Columns |
|---|---|
| **DesignRequests** | id, title, details, neededBy (`YYYY-MM-DD` or ""), requesterId, assigneeId (or ""), status (`open` \| `taken` \| `done`), fileLinks (plain text, one http(s) link per line — no uploads), createdAt, updatedAt, deletedAt (soft delete, "" while live) |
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
  fileLinks: string[],        // http(s) URLs only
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
  **active** person. `fileLinks`: a string (one per line) or array; blank lines dropped; each must be an `http(s)://` URL without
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
kept; deleted tasks leave every list, count, progress figure and visibility check.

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
   is only ever an explicit `CgMembers` row created by an elder with `cgSaveMember`. `savePerson` never creates one, creating a
   group never makes the creator a member, and the import never creates one. "My group" = a live group the caller has a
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
| `CgHouseholdPeople` | id, householdId, name, isChild, age, phone, email, order, createdAt, updatedAt, removedAt, legacyId |
| `CgPlacements` | id, householdId, groupId, status, addedBy, addedByName, createdAt, updatedAt, removedAt, legacyId |
| `CgGuests` | id, groupId, name, contact, area, sunday, usher, note, status, loggedBy, loggedByName, createdAt, updatedAt, deletedAt, legacyId |
| `CgGuide` | id, kind (`page`/`link`), title, subtitle, body, url, note, featured, order, createdBy, createdAt, updatedAt, deletedAt, legacyId |
| `CgLegacyLeaders` | legacyId, name, groupId, groupName, teamRole, wasAdmin, note, importedAt (import checklist only; never read by the app) |

`CgGuide.body` cells may hold up to 20,000 characters (`CELL_MAX`); every other cell keeps the 2,000 cap. All writes go
through `safeCell_`. `CgHouseholds` / `CgHouseholdPeople` are the church list (the old app's Planning Center pool): they are
filled and refreshed only by the import; the app has no action that edits them.

Values: `teamRole` = `leader` | `support` | `connector` | `member` (member = plain participant). Placement `status` =
`committed` | `reached` | `notnow` (new placements start `reached`). Guest `status` = `new` | `reached` | `came`.

### Permissions (every action: authenticate → active person → area role → tabs ensured)

| Who | Can |
|---|---|
| No `elder` / `group_leader` role | nothing (`forbidden`, "Community Groups is for elders and group leaders.") |
| `group_leader` (or `elder`) with a `CgMembers` row | see and work in **their** groups: families (place, status, remove), new guests (add, edit, delete); a `teamRole: "leader"` may edit their group's name / meets / area; read the guide |
| `group_leader` with no assignment | the area opens, with no groups ("You haven't been assigned to a group yet") and the guide |
| `elder` | everything above for **every** live group, plus: add / archive / restore groups, assign and remove team members, hand a guest to another group, edit the guide, `cgAdmin` |

### Shapes

Group summary: `{id, name, meets, area, order, archived, archivedAt, team: [{id, personId, name, active, teamRole}],
counts: {committed, reached, notnow, newGuests}, mine, myTeamRole, canEditDetails, label}` — `label` is `"My group"` only
when `mine`; otherwise the group's name.

Household (picker, names only): `{id, kind, name ("Sample family" / person's name), sub, people: [{name, child, age}],
placement: null | {placementId, groupId, groupName, here, status}}`. In the group screen each person also has `phone` and
`email`. Guest: `{id, groupId, groupName, name, contact, area, sunday, usher, note, status, loggedByName, createdAt,
updatedAt}`. Guide item: `{id, kind, title, subtitle, note, featured, order, createdAt, updatedAt}` plus `body` (page) or
`url` + `needsLink` (link).

### Actions

| Action | Who | Request → response |
|---|---|---|
| `cgOverview` | area | `{token}` → `{isAdmin, myGroups: [summary], groups: [summary] (elders: every live group; others: = myGroups), featured: guide link \| null, guidePages}` |
| `cgGetGroup` | member of the group, elder | `{token, groupId}` → `{group, placements: [{id, householdId, status, addedByName, addedAt, updatedAt, household}], guests, isAdmin}`. Not a member → `forbidden`; archived/unknown → `not-found` |
| `cgListHouseholds` | member, elder | `{token, groupId}` → `{groupId, groupName, households, total, available}` (available first; no phone/email) |
| `cgPlace` | member, elder | `{token, groupId, householdId}` → group detail + `placementId`. Already in another live group → `validation-error` "Already in …" |
| `cgUpdatePlacement` | member, elder | `{token, id, status}` or `{token, id, remove: true}` (soft `removedAt`) → group detail |
| `cgSaveGuest` | member, elder | `{token, id?, groupId, name (≤80, required), contact? (≤120), area?, sunday? (YYYY-MM-DD or ""), usher?, note? (≤500), status?}` → group detail + `guest`. Changing `groupId` on an existing guest: elders only |
| `cgDeleteGuest` | member, elder | `{token, id}` → group detail + `id` (soft `deletedAt`) |
| `cgSaveGroup` | create: elder; edit: elder or the group's `leader` | `{token, id?, name (≤60, required, unique among live groups), meets?, area?}` → `{group}`. Creating adds **no** membership |
| `cgArchiveGroup` | elder | `{token, id, archived: true \| false}` → `{group, released}`. Restore refuses if a live group has the same name; families placed elsewhere meanwhile stay there (`released` = how many of this group's placements were let go) |
| `cgSaveMember` | elder | `{token, groupId, personId (active), teamRole}` → `{member, hasAreaRole}` (one row per person per group; re-saving changes the role). Roles are not touched |
| `cgRemoveMember` | elder | `{token, id}` → `{id}` (soft `removedAt`) |
| `cgListGuide` | area | `{token}` → `{pages, links, canEdit}`; links that still need a link (old uploads) only for elders |
| `cgSaveGuide` | elder | `{token, id?, kind (create), title (≤120), …}` page: `body` (≤20,000, required), `subtitle?`, `order?` (1–9999); link: `url` (https only, ≤500), `note?`, `featured?` → `{item}`. Kind can't change |
| `cgDeleteGuide` | elder | `{token, id}` → `{id}` (soft `deletedAt`) |
| `cgAdmin` | elder | `{token}` → `{groups (live by order, then archived), members, people: [{id, name, groupLeader, elder}] (active, no emails), unassignedLeaders, guests (all live groups, with groupName), households: {total, unplaced}}` |

Archiving a group: it leaves `cgOverview`, `cgGetGroup` (`not-found`) and every `myGroups`; its placements stop counting,
so its families show as free in the picker. Its `CgMembers`, `CgPlacements` and `CgGuests` rows are kept as they are.

### Log actions (targetType `cg`; `getUpdates` never shows them)

`cg.group.add`, `cg.group.update`, `cg.group.archive`, `cg.group.restore` (`name=…`), `cg.member.add`,
`cg.member.update` (`group=…; teamRole=…`, affectedPersonId = the person), `cg.member.remove`, `cg.place`, `cg.status`,
`cg.unplace` (`group=…`), `cg.guest.add`, `cg.guest.update`, `cg.guest.delete` (`group=…`), `cg.guide.add`,
`cg.guide.update` (`kind=…; title=…`), `cg.guide.delete`. Details never contain family, guest or congregant names, phone
numbers or emails.

### Setup and import (run from the Apps Script editor)

- `setupCommunityGroups()`: creates the 8 tabs with headers; idempotent (existing tabs and rows untouched).
- Script Property **`CG_IMPORT_SHEET_ID`** = the old Community Groups Sheet's ID. It is set by Cristian at run time and never
  stored in the repo.
- `importCommunityGroups()`: reads every tab of the old Sheet and matches tabs and columns by **header name** (lower-case,
  letters and digits only). It accepts one tab per collection with flat columns, an `id` + JSON `data` column, or one shared
  tab with a `collection` column. Unknown columns and tabs are skipped and logged. Upserts use a stable hub id
  (`prefix-` + SHA-256 of the old id) and keep the old id in `legacyId`. A row edited in the hub since the import
  (`updatedAt ≠ createdAt`) is kept. Archived, removed and deleted rows are never brought back. The church list is always
  refreshed. One summary line is logged per tab (read / added / updated / unchanged / kept / skipped). Mapping:
  groups → `CgGroups`; pool → `CgHouseholds` + `CgHouseholdPeople`; placements (keyed by the family's pool id) →
  `CgPlacements`; guests → `CgGuests`; materials → `CgGuide` links (old uploads → `url: ""`, flagged "Needs a link");
  lessons → `CgGuide` pages (title, sub, body, order only; quiz, minutes and progress dropped and logged); leaders →
  `CgLegacyLeaders` only, as a checklist. **No memberships, People rows or roles are created, and no sign-in codes are
  copied.** A leader flagged admin *and* in a group is marked "Ambiguous" and counted in an ATTENTION line.

## Client routes

Hash routes: `#home`, `#projects`, `#project/{id}`, `#updates`, `#me`, `#people`, `#design`, `#calendar`, and (Part 2)
`#groups`, `#group/{id}`, `#guide`, `#guide/{id}`, `#groups-admin`. The Community Groups routes need the
`community_groups` area; `#groups-admin` sends non-elders to `#groups`; `#group` with no id shows `#groups`. Any unknown
hash shows Home. The hash is not rewritten while signed out, so `#project/{id}` (the assignment email link) survives
sign-in and opens the project afterwards. Guards (the server refuses anyway):
- `#people`: people who aren't elders are redirected to `#me`.
- `#projects`, `#project/{id}`, `#updates`, `#design`, `#calendar`: redirected to `#home` unless `areas` includes
  `projects`, `projects`, `updates`, `design_requests`, `calendar` respectively. `#project` with no id shows `#projects`.

The Projects and Updates tabs in the bottom bar are drawn only when `areas` includes them. Home tiles: Projects, Design requests,
Calendar and Community Groups are live when present; the rest are "Coming soon". The This week card's top project links to `#project/{id}`.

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
three materials, one of which needs a link. Screens: `&screen=groups`, `&screen=group` (Northside; `&group=mock-group-2`
etc.), `&screen=guide`, `&screen=guidepage` (first page; `&page=mock-guide-2` etc.), `&screen=groups-admin`. Personas:

- `&as=elder` (default, Lead Elder) is in **no** group: no My group, admin view of every group, "Admin view" eyebrow.
- `&as=elder2` (Sample Elder) leads Riverside: My group = Riverside, admin view elsewhere.
- `&as=leader` (Group Leader) leads Northside and sees only it; there is no Admin link.
- `&as=calendar` has the group_leader role but no group: the "not assigned yet" hint shows.
- `&as=member` / `&as=design` have no area role, so there is no tile.

Team Member is assigned to Northside as connector without an area role, so Groups admin › Leaders shows the
"No area role" pill. `&empty=1` empties groups, assignments, placements and guests.

## Tests (`runTests()` in gas/Code.gs)

Run from the Apps Script editor. `TEST_MODE = true` routes every email into `sentEmails[]` (no quota used);
a test clock offset simulates time passing. All test rows use the `__test__` prefix and `cleanupTestData_()` runs in `finally`.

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
Events rows from `__test__` people with `__test__` titles; `cleanupTestData_()` removes them along with `__test__` People,
Codes, Devices and Log rows. `runTests()` first creates the DesignRequests / Events tabs if they're missing.

Step 3 cases (implemented; same TEST_MODE speed discipline — no per-call lock/flush, bulk cleanup; projects created
through `saveProject` get UUID ids, so `cleanupTestData_()` also removes projects with a `__test__` title or owner and
their tasks and Log rows): uninvited person refused by `listProjects` / `listDirectory` / `getUpdates` · non-elder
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
- **Import.**
  - Fixture mapping covers groups, families, people, placement status, the old leader's name and guests.
  - Old leaders and admin flags create no memberships and no People rows. No codes are copied. Admin + group is flagged "Ambiguous" with an ATTENTION line.
  - Lessons become read-only guide pages with no quiz; an uploaded file becomes a link with an empty url plus an ATTENTION line.
  - Skipped columns, dropped columns (with reasons) and non-CG tabs are logged.
  - A re-run is idempotent: nothing is added twice.
  - Rows edited in the hub are kept.
- **Families.**
  - The picker shows who is taken and has no phone numbers or emails.
  - A leader places a family (status reached).
  - A family can be in only one group at a time, and leaders can't place into other groups.
  - Status changes work, with a whitelist; support from another group is refused.
  - The group screen shows contact details and kids.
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

`cleanupTestData_()` also removes `Cg*` rows made by `__test__` people, with `__test__` names or titles, or from the import
fixture (`__test__` old ids).
