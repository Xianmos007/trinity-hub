# Trinity Hub API

Single source of truth for the request/response shapes between `app.js` and `gas/Code.gs`.
Keep all three in lockstep. **Current build: Step 1** (sign-in).

## Transport

- One endpoint: the Apps Script web app `/exec` URL (`API` in `config.js`).
- `fetch(API, { method: "POST", body: JSON.stringify(payload), redirect: "follow" })`.
  **No `Content-Type` header** (a plain-text body avoids the CORS preflight Apps Script cannot answer).
- Request body: a JSON object `{ action, token?, ... }`. Omit `token` only for `requestCode` and `verifyCode`.
- Body larger than **32 KB** → `validation-error`.
- `action` must be in the server allowlist (Step 1: `requestCode`, `verifyCode`, `me`, `signOut`); anything else → `validation-error`.
- Every response is JSON: `{ ok: true, ... }` or `{ ok: false, error: "<code>", message?: "..." }`.
  `doPost` has a top-level try/catch, so the server never returns a Google HTML error page on purpose.
  If Google returns HTML anyway, the client's `res.json()` try/catch maps it to `bad-response`.
- `GET` on the `/exec` URL returns `{ ok: true, service: "trinity-hub-api" }` (health check only, no data).

## Error codes

| error | Meaning | Used by (Step 1) |
|---|---|---|
| `signed-out` | Token missing, unknown, revoked, expired (90-day sliding / 180-day absolute) or person inactive. Client clears its token and shows sign-in. | `me`, `signOut` |
| `invalid-code` | Code wrong, malformed, or (indistinguishably) the email isn't an active person. May include `triesLeft`. | `verifyCode` |
| `code-expired` | Latest code for this email is past 10 minutes, already used, or superseded. | `verifyCode` |
| `too-many-tries` | 5 wrong tries on the latest code; it is now dead (6th+ try also returns this). | `verifyCode` |
| `rate-limited` | 60-second resend cooldown, or 3 codes for this email in the last hour. Includes `retryAfterSec`. | `requestCode` |
| `busy` | Could not get the script lock within 10 s. Retry. | `requestCode`, `verifyCode`, `signOut` |
| `validation-error` | Bad JSON, payload > 32 KB, unknown action, or malformed email. | all |
| `server-error` | Unexpected exception caught by doPost's top-level try/catch. Retry. (Not in the spec's canonical list; added as the catch-all.) | all |
| `forbidden`, `not-found`, `cannot-remove-last-pastor` | Reserved for Steps 2–3. | — |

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

## Tests (`runTests()` in gas/Code.gs)

Run from the Apps Script editor. `TEST_MODE = true` routes every email into `sentEmails[]` (no quota used);
a test clock offset simulates time passing. All test rows use the `__test__` prefix and `cleanupTestData_()` runs in `finally`.

Step 1 cases (implemented): wrong code · expired code · 6th try blocked · 4th code/hr rate-limited (plus 60 s cooldown) ·
prior code invalidated on resend · revoked token rejected · deactivated user token rejected · formula-injection string
escaped. Also: identical reply for unknown email, one-use code, only tokenHash stored, 90-day expiry, areas per role,
crypto sanity (6-digit codes, 43-char tokens, HMAC domain separation, constant-time compare), label cap.

Pending for Step 3 (RBAC/project suite, not built yet): non-pastor changing roles refused · last-pastor self-demotion
refused · design-team person requesting unassigned project refused · non-editor assignee assigning subtask to outsider
refused · duplicate assignment email suppressed.
