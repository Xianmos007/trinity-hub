# Trinity Hub

Phone web app (PWA) for Trinity's pastors, elders and teams. Static front end on GitHub Pages (main / root); Google Apps Script (gas/Code.gs) + private Google Sheet as the back end.

Read docs/spec.md before any work. Build strictly in the order of Part 8 and stop at every stop point for Cristian to test on his phone.

## Repo Layout
Root (/): index.html, styles.css, app.js, config.js, manifest.webmanifest, sw.js, icons/
Backend: gas/Code.gs
Docs & references: docs/spec.md, docs/api.md (maintain as single source of truth), docs/design-reference/ (7 screen HTML files unpacked from Cristian's design canvas export), docs/reference-styles.css, docs/cg-reference/ (the old Community Groups app, reference only; never copy its innerHTML or name+code sign-in), docs/*-handoff.md (stop-point handoffs; Part 2 = docs/cg-handoff.md)

## Non-Negotiable Rules
- Static files never hold people, emails, roles, or project data (config.js with API and APP_NAME is safe to commit).
- Every gas/Code.gs action except requestCode and verifyCode authenticates the device token, joins People to verify active === TRUE, and checks server-side role/project permissions. Never rely on hiding UI.
- Never use Math.random() or crypto.getRandomValues() in Apps Script; use the Utilities.getUuid() + SHA-256 / HMAC-SHA256 recipe in docs/spec.md Part 3.
- Never set Content-Type: application/json on fetch(API, ...) (plain-text POST avoids GAS CORS preflight). Wrap doPost in top-level try/catch returning JSON.
- Escape every Sheet write through safeCell_() (formula injection protection) and call SpreadsheetApp.flush() before lock.releaseLock().
- Never use innerHTML with user-supplied data; use textContent / createElement. Keep sw.js shell-only (network-only for API).
- Match docs/design-reference/ and docs/reference-styles.css exactly. Support ?mock=1 to verify every screen at 390px in light & dark mode.
- No file uploads (share Drive / https links instead) and no shepherding or private care data anywhere. Planning Center: only the read-only Calendar feed that already shipped (docs/api.md); Community Groups' church list comes from the one-time import, not a live Planning Center sync.
- Community Groups (Part 2): roles open the area, but group membership is only an explicit CgMembers row created by an elder. Never derive membership from roles or create it on group creation or import. No lessons or quizzes; groups are added and archived in the app, never hardcoded.
- Step 4 only (added by Ron at Cristian's app checklist): self-host Source Serif 4 and DM Sans font files in the repo instead of loading them from Google Fonts at runtime.

## Stop-Point Handoff (Required at End of Each Step)
End every stop point with:
- Changed files list.
- Whether gas/Code.gs needs redeployment (remind Cristian: Deploy › Manage deployments › Edit › Version: New version › Deploy).
- Verification results (runTests() cases + ?mock=1 390px light/dark check).
- A 3-step phone test checklist for Cristian.
