# Trinity Hub API

Single source of truth for the request/response shapes between `app.js` and `gas/Code.gs`.
Keep all three in lockstep. **Current build: Step 2 + Part 4 pulled forward** (sign-in + roles, Home, Me, People and
roles, Design requests, Calendar, invitation-only Projects areas — docs/part4-mini-spec.md). Step 3 (Projects screens/actions) is not built yet.

## Transport

- One endpoint: the Apps Script web app `/exec` URL (`API` in `config.js`).
- `fetch(API, { method: "POST", body: JSON.stringify(payload), redirect: "follow" })`.
  **No `Content-Type` header** (a plain-text body avoids the CORS preflight Apps Script cannot answer).
- Request body: a JSON object `{ action, token?, ... }`. Omit `token` only for `requestCode` and `verifyCode`.
- Body larger than **32 KB** → `validation-error`.
- `action` must be in the server allowlist (Step 1: `requestCode`, `verifyCode`, `me`, `signOut`; Step 2: `getHome`,
  `updatePreferences`, `listPeopleAdmin`, `savePerson`, `deactivatePerson`, `revokeDevice`; Part 4: `listDesignRequests`,
  `saveDesignRequest`, `updateDesignStatus`, `deleteDesignRequest`, `listEvents`, `saveEvent`, `deleteEvent`); anything else → `validation-error`.
- Every response is JSON: `{ ok: true, ... }` or `{ ok: false, error: "<code>", message?: "..." }`.
  `doPost` has a top-level try/catch, so the server never returns a Google HTML error page on purpose.
  If Google returns HTML anyway, the client's `res.json()` try/catch maps it to `bad-response`.
- `GET` on the `/exec` URL returns `{ ok: true, service: "trinity-hub-api" }` (health check only, no data).

## Error codes

| error | Meaning | Used by |
|---|---|---|
| `signed-out` | Token missing, unknown, revoked, expired (90-day sliding / 180-day absolute) or person inactive. Client clears its token and shows sign-in. | `me`, `signOut`, every Step 2 and Part 4 action |
| `invalid-code` | Code wrong, malformed, or (indistinguishably) the email isn't an active person. May include `triesLeft`. | `verifyCode` |
| `code-expired` | Latest code for this email is past 10 minutes, already used, or superseded. | `verifyCode` |
| `too-many-tries` | 5 wrong tries on the latest code; it is now dead (6th+ try also returns this). | `verifyCode` |
| `rate-limited` | 60-second resend cooldown, or 3 codes for this email in the last hour. Includes `retryAfterSec`. | `requestCode` |
| `busy` | Could not get the script lock within 10 s (also: couldn't lock to create a missing DesignRequests/Events tab). Retry. | `requestCode`, `verifyCode`, `signOut`, `updatePreferences`, `savePerson`, `deactivatePerson`, `revokeDevice`, every Part 4 action |
| `validation-error` | Bad JSON, payload > 32 KB, unknown action, malformed email, or a bad field: empty name, unknown role, non-boolean flag, duplicate email (Step 2); empty title, bad date/time, end before start, bad link, inactive assignee, unknown status (Part 4). May include `field`. | all |
| `server-error` | Unexpected exception caught by doPost's top-level try/catch. Retry. (Not in the spec's canonical list; added as the catch-all.) | all |
| `forbidden` | Signed in, but the person's **current** roles don't allow it (roles are re-read on every call): not an elder (Step 2 admin), no area role (Part 4), not allowed to edit/delete that request, no elder/calendar role when changing the calendar. `message` says who may. | `listPeopleAdmin`, `savePerson`, `deactivatePerson`, `revokeDevice`, every Part 4 action |
| `not-found` | The `id` / `deviceId` doesn't exist (or the request/event is soft-deleted). | `savePerson` (edit), `deactivatePerson`, `revokeDevice`, Part 4 edit/status/delete actions |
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
| **Events** | id, title, date (`YYYY-MM-DD`), startTime (`HH:MM` 24 h or ""), endTime (`HH:MM` or ""), location, notes, createdBy, createdAt, updatedAt, deletedAt (soft delete) |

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
  createdBy: string, createdByName: string,
  createdAt: string, updatedAt: string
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

`events`: non-deleted events with `from ≤ date ≤ to`, sorted by `date`, then `startTime` (all-day first), then `createdAt`.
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
targetType `event`, detail = title + date (never notes).
Errors: `validation-error` (`field`: `title`, `date`, `startTime`, `endTime`, `location`, `notes`), `forbidden`, `not-found`, `signed-out`, `busy`.

### `deleteEvent` (elder, calendar)

```json
{ "action": "deleteEvent", "token": "…", "id": "…" }
```
Success: `{ "ok": true, "id": "…" }`. Soft delete. Log: `event.delete`. Errors: `forbidden`, `not-found`, `signed-out`, `busy`.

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

## Client routes

Hash routes: `#home`, `#projects`, `#updates`, `#me`, `#people`, `#design`, `#calendar`. Any other hash (e.g. Step 3's
`#project/{id}`) shows Home without rewriting the hash, so it survives sign-in. Guards (the server refuses anyway):
- `#people`: people who aren't elders are redirected to `#me`.
- `#projects`, `#updates`, `#design`, `#calendar`: redirected to `#home` unless `areas` includes `projects`, `updates`,
  `design_requests`, `calendar` respectively.

The Projects and Updates tabs in the bottom bar are drawn only when `areas` includes them. Home tiles: Projects, Design requests
and Calendar are live when present; the rest are "Coming soon". Projects and Updates are still empty-state placeholders until Step 3.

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

## Tests (`runTests()` in gas/Code.gs)

Run from the Apps Script editor. `TEST_MODE = true` routes every email into `sentEmails[]` (no quota used);
a test clock offset simulates time passing. All test rows use the `__test__` prefix and `cleanupTestData_()` runs in `finally`.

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

Changed Step 1/2 expectations (required by the Part 4 areas rule, nothing else changed): a design-only person signing in now
gets `design_requests` only (was `projects,design_requests`); a no-role person with no project gets `areas: []` (was
`[projects]`); `roleAreas` "Everyone" lists Projects + Updates as `inviteOnly`.

Test isolation: while `TEST_MODE` is on, the last-elder guard counts only `__test__` people, so the tests never depend on
(or touch) the real elder rows (including Cristian's live row, whether it still says `pastor` or already says `elder`). Step 2 and Part 4 tests also seed `__test__` Projects/Tasks rows and create DesignRequests /
Events rows from `__test__` people with `__test__` titles; `cleanupTestData_()` removes them along with `__test__` People,
Codes, Devices and Log rows. `runTests()` first creates the DesignRequests / Events tabs if they're missing.

Pending for Step 3 (project suite, not built yet): design-team person requesting unassigned project refused ·
non-editor assignee assigning subtask to outsider refused · duplicate assignment email suppressed.
