# Security audit prompt for Antigravity (Trinity Team Hub)

Paste this into Antigravity with the repo open (local folder `trinity-hub`, or clone
https://github.com/Xianmos007/trinity-hub).

---

Do a security audit of the Trinity Team Hub app in this GitHub repo:
https://github.com/Xianmos007/trinity-hub
Clone or open that repo and audit the code in it (main branch). Read `CLAUDE.md`, `docs/spec.md`, and `docs/api.md` first for
the intended design, then audit the code against it: `gas/Code.gs` (Google Apps Script back end,
bound to a private Google Sheet, deployed as a web app: execute as owner, access Anyone),
`app.js`, `index.html`, `styles.css`, `config.js`, `sw.js` (static front end on GitHub Pages).

Context you need: sign-in is an emailed 6-digit code, then a persistent device token. Roles are
elder, group_leader, design, calendar. Projects/Updates are invitation-only. A Community Groups
area was just added. A Shepherding area with private pastoral care data is planned next, and the
whole hub will later move to a church subdomain. Audit with that future data in mind.

Check specifically:
1. Authentication: code generation, expiry, attempt limits, rate limiting, unknown-email behavior,
   device token generation/storage/revocation, session fixation, timing attacks.
2. Authorization: every API action authenticates, verifies the person is active, and checks
   role/project/group permissions server-side. Look for any action that trusts client-supplied
   IDs, roles, or ownership. Check the invitation-only Projects rule and the
   admin-vs-group-membership separation.
3. Injection: Sheet formula injection on every write, XSS in every render path (user text must
   never reach innerHTML), Markdown rendering in the Guide, URL handling for links.
4. Data exposure: anything sensitive in static files, error messages that leak, list endpoints
   returning more than the caller should see, soft-deleted rows leaking back.
5. Apps Script specifics: LockService usage, quota abuse (email sending), the Planning Center
   sync and its Script Properties secrets, the one-time import function, TEST_MODE and __test__
   cleanup safety.
6. Front end: CSP, service worker scope/caching, localStorage contents, token handling.
7. Abuse cases: what a signed-in group leader, a deactivated person, or an unauthenticated
   attacker who knows the endpoint URL can do.

Output: findings ranked by severity (critical/high/medium/low), each with file and line, the
attack scenario in plain language, and a concrete fix. Separate confirmed issues from
theoretical ones. Do not change any code; report only.
