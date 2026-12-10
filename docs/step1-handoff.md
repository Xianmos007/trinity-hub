# Step 1 stop point — Sheet + script + sign-in

## Changed files

Created:
- `gas/Code.gs` — Apps Script backend: `initHub(name, email)` + `setupHub()` wrapper, `doPost`/`doGet`, Step 1 actions
  (`requestCode`, `verifyCode`, `me`, `signOut`), `authenticate(token)`, `AREAS` config + `areasForRoles_`,
  crypto (UUID + SHA-256 / HMAC-SHA256), locking, `safeCell_`, `sendEmail_` with `TEST_MODE`, `runTests()` + `cleanupTestData_()`.
- `index.html` — shell with strict CSP, sign-in screen, bare home, loading and error states.
- `styles.css` — tokens and classes adapted from `docs/reference-styles.css` (light/dark, high contrast, reduced motion), 6-slot code entry.
- `app.js` — sign-in flow, bare home, sign-out, `?mock=1` fixtures.
- `config.js` — `API` placeholder (`PASTE_APPS_SCRIPT_EXEC_URL_HERE`) and `APP_NAME`.
- `docs/api.md` — Step 1 request/response shapes and error codes.
- `docs/step1-handoff.md` — this file.

Not built (later steps): `getHome` and the other Step 2/3 actions, area tiles, Projects, admin screens, `manifest.webmanifest`, `sw.js`, `icons/`.

## GAS redeploy required?

**Yes — this is the first deploy.** Cristian's steps (spec Part 9):
1. Create the private Google Sheet (Workspace account) → Extensions › Apps Script → paste all of `gas/Code.gs`.
2. In `setupHub()` near the top, replace `YOUR NAME` and `you@your-workspace-domain.org` with your name and Workspace
   email. Choose `setupHub` in the Run menu and run it; approve the permissions. (The Run button can't pass arguments,
   so `setupHub()` calls `initHub(name, email)` for you.) This creates the 7 tabs, seeds Settings, generates
   AUTH_SALT and adds your pastor row. Afterwards, put the placeholders back in `setupHub()` so your email isn't left
   in the script file.
3. Run `runTests` and check the log for `N/N tests passed`.
4. Deploy › New deployment › Web app (Execute as **Me**, Who has access **Anyone**). Paste the `/exec` URL into
   `config.js` (`API`). Once GitHub Pages is live, also put the site URL in the Sheet's Settings tab under `app_url`.
5. Create the `xianmos007/trinity-hub` repo, push it and turn on GitHub Pages (main / root).
6. Optional: add a Gmail filter `from:me subject:"Your Trinity Hub code"` → Delete.

From Step 2 on, redeploy with Deploy › Manage deployments › Edit (pencil) › Version: New version › Deploy, so the `/exec` URL stays the same.

## Automated checks

- `node --check gas/Code.gs`, `node --check app.js`, `node --check config.js`: **not run.** The build session's shell
  blocked these commands (approval required). The files were checked by reading them instead. Run the three commands
  before committing.
- `runTests()`: **not run yet.** It needs the live Apps Script project (step 3 above). It covers wrong code, expired code,
  6th try blocked, 4th code/hr rate-limited (+ 60 s cooldown), prior code invalidated on resend, revoked token
  rejected, deactivated user token rejected and formula-injection string escaped, plus extra auth checks (listed in
  `docs/api.md`). The RBAC/project cases are pending for Step 3.
- `?mock=1` at 390px in light and dark: **not checked in a browser during this build** (no browser was available).
  To check: open `index.html?mock=1`, `index.html?mock=1&screen=code` and `index.html?mock=1&screen=home`, each with
  `&theme=light` and `&theme=dark`, at 390px wide.
- Privacy scan: the files written in this step contain only placeholders (`you@example.org`, `pastor@example.org`,
  "Sample Pastor", `you@your-workspace-domain.org`) and `__test__…@example.test` test fixtures. No real names or emails.

## Phone test checklist for Cristian

1. On your iPhone, open the GitHub Pages URL in Safari. Enter your email and tap **Email me a code**. Within about a
   minute you should get "Your Trinity Hub code: ######". The code should fill in from the keyboard suggestion (or
   type it), and you should land on "Welcome, {first name}" with "Signed in as {name}" and a **Pastor** pill.
2. Close Safari completely and open the URL again. You should go straight to the signed-in screen without a new code.
   Then sign out, ask for a code, tap **Resend code** after the 60-second countdown, and try the *first* code. It
   should be rejected, and the newest code should work.
3. Tap **Sign out**. You should be back on the sign-in screen, and the newest row in the Devices tab should show
   `revoked` = TRUE. Tap **Email me a code** again. Because that would be your 4th code this hour, you should be asked
   to try again later. (After an hour, you can also check that 5 wrong codes give "Too many tries".)
