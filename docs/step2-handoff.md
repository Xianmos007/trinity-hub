# Step 2 stop point: Roles, Home, Me, People and roles

## Changed files

Modified:
- `gas/Code.gs`
  - Six new allowlisted actions: `getHome`, `updatePreferences`, `listPeopleAdmin`, `savePerson`,
    `deactivatePerson`, `revokeDevice`. Every one calls `authenticate(token)` first. The four admin actions go
    through `requirePastor_()` and return `forbidden` to anyone who isn't a pastor.
  - New helpers:
    - Last-pastor guard: `otherActivePastors_`.
    - Validation: `validateRoles_`, `cleanName_`.
    - Admin data: `adminPerson_`, `revokeDevicesFor_`, `invalidateCodes_`, `workloadCounts_`.
    - Settings data: `emailQuota_`, `roleAreas_` (built from the existing `AREAS` config).
    - Logging and dates: `log_`, and dates in `Settings.timezone` (`hubTimezone_`, `todayIn_`, `addDaysYmd_`, `ymd_`).
  - `runTests()` has a new Step 2 block. `cleanupTestData_()` now also removes `__test__` Projects/Tasks rows, Step 2 test
    people, their Codes, Devices and Log rows.
  - None of the Step 1 actions changed.
- `index.html`
  - Replaces the bare home with the real Home (with a skeleton).
  - Adds Projects and Updates placeholders, Me, and People and roles.
  - Adds the floating tab bar, the person bottom sheet and the confirm sheet.
  - Adds a static SVG icon sprite. The paths come from `docs/design-reference/`.
  - The avatar is now a button that opens Me. The sign-in markup and the CSP are unchanged.
- `styles.css`: new Step 2 styles (area tiles, dark This week card, labels, tab bar with
  `env(safe-area-inset-bottom)`, sheets, switch, people list, skeletons, empty states, high contrast). They're adapted
  from `docs/reference-styles.css`.
- `app.js`
  - Hash router (`#home`, `#projects`, `#updates`, `#me`, `#people`) with a pastor-only route guard on `#people`.
  - Home (from `getHome`) and Me, with the Assignment emails toggle. The toggle flips straight away, then reverts and
    shows a toast if the call fails.
  - People and roles: add/edit sheet, deactivate (counts shown in the confirm step), reactivate, device revoke.
  - Any `signed-out` reply goes straight back to sign-in. Submit buttons show a spinner while their request is running.
  - `?mock=1` fixtures for all six new actions.
  - Boot now calls `getHome` instead of `me`.
  - The sign-in flow is unchanged. The only change there is the hand-off after `verifyCode`, which now calls
    `onSignedIn` instead of the bare `showHome`.
- `docs/api.md`: exact Step 2 request/response shapes, the new error uses (`forbidden`, `not-found`,
  `cannot-remove-last-pastor`), Log actions, client routes and mock switches. The Step 1 action sections are unchanged.

Created:
- `docs/step2-handoff.md` (this file).

Not built (on purpose):
- Step 3: `listDirectory`, `listProjects`, `getProject`, `saveProject`, `saveTask`, `updateTaskStatus`, `deleteTask`,
  `getUpdates`, assignment emails, and real Projects/Updates screens.
- Step 4: manifest, `sw.js`, icons, self-hosted fonts.

Changes and choices you should know about:
- `getHome` also returns `device` (the calling device), so Me can show "This device" from the server.
- `deactivatePerson` accepts `preview: true`. It returns the counts without changing anything, so the confirm step can
  show the warning before anything happens. Without `preview` it deactivates, as the spec says.
- `savePerson` doesn't accept `assignmentEmails`. Only each person can change their own setting, with `updatePreferences`.
  `savePerson` does accept `active: true` (that's how Reactivate works). `active: false` gets the same device
  revocation as `deactivatePerson`.
- While `TEST_MODE` is on, the last-pastor guard only counts `__test__` people. That lets `runTests()` check the guard
  without depending on, or touching, your real pastor row. In normal use it counts every People row.

## GAS redeploy required?

**Yes.** `gas/Code.gs` changed.
1. Open the Sheet › Extensions › Apps Script and replace all of the script with the new `gas/Code.gs`. Keep the
   placeholders in `setupHub()` and don't run `initHub` again.
2. Choose `runTests` in the Run menu and check the log ends with `N/N tests passed`.
3. Deploy › Manage deployments › Edit (pencil) › Version: **New version** › Deploy. This keeps the same `/exec` URL,
   so `config.js` doesn't change.
4. Push the front-end files to GitHub Pages as usual.

## Automated checks

- **`node --check`: not run.** The shell in this session needed approval for every command, including
  `node --check app.js`, `node --check gas/Code.gs` and even `grep`, and approval wasn't available. Instead I re-read
  the new code by eye. Before committing, please run:
  `cp gas/Code.gs /tmp/Code.js && node --check /tmp/Code.js && node --check app.js && node --check config.js`
- **`runTests()`: not run.** It needs the live Apps Script project (step 2 above). New Step 2 cases:
  - Access: non-pastor `savePerson` refused (`forbidden`); non-pastor role change refused with the row unchanged;
    non-pastor `listPeopleAdmin` / `deactivatePerson` / `revokeDevice` refused.
  - Last pastor: last-pastor self-demotion refused (`cannot-remove-last-pastor`), also through `active: false`,
    `deactivatePerson` and its preview. A pastor can self-demote while another active pastor remains, and loses admin
    access at once.
  - Duplicate email rejected: for an active row, an inactive row, and on edit (case-insensitive).
  - `updatePreferences` cannot change another person's setting, and requires a boolean.
  - Deactivation: the deactivated person's token is rejected (the Step 1 case is kept); all their devices are revoked,
    the row is kept, and the counts come back. Preview changes nothing.
  - Email edit invalidates pending codes and revokes the person's devices. When pastors edit their own email, the
    calling device stays signed in.
  - `revokeDevice` works and is logged with targetType `device`.
  - `getHome`: zeros/null on empty data, due/waiting counts, top project progress, and which projects each person can see.
  - `listPeopleAdmin` shape, quota status, role config, and no token hashes in the reply.
  - Plus validation and `not-found` cases, and checks that Log rows never include an email.
  - All Step 1 cases are unchanged.
- **`?mock=1` at 390px, light and dark: not checked in a browser.** No browser was available in this session. To check, open
  each of these with `&theme=light` and then `&theme=dark`, at 390px wide:
  - `index.html?mock=1&screen=home`
  - `index.html?mock=1&screen=home&empty=1`
  - `index.html?mock=1&screen=home&as=design`
  - `index.html?mock=1&screen=me`
  - `index.html?mock=1&screen=me&fail=prefs` (flip the toggle to see the revert)
  - `index.html?mock=1&screen=people`
  - `index.html?mock=1&screen=projects`
  - `index.html?mock=1&screen=updates`
  - `index.html?mock=1&screen=code`
- **Privacy scan: done by reading the files, not by running a tool** (grep was blocked too). The files from this step
  only use:
  - placeholder people: "Sample Pastor", "Sample Elder", "Design Volunteer", "Calendar Helper", "Team Member",
    "Former Volunteer";
  - `…@example.org` emails;
  - `__test__…@example.test` test fixtures;
  - the existing `you@your-workspace-domain.org` placeholder.

  The design reference used a real first name in the Home hint card. In the app it now says "when a pastor adds you to a
  team". Your first name only appears in this handoff and in the existing docs (`CLAUDE.md`, `docs/spec.md`).

## Phone test checklist for Cristian

1. **Home matches your pastor role.** Open the app from your Home Screen. You should briefly see the grey skeleton,
   then:
   - "Welcome, {first name}" with your role pills;
   - a dark **This week** card saying "Nothing due this week" and "No active projects yet" (Projects is still empty);
   - **six** area tiles: Projects (tappable, opens the "Projects arrive in Step 3" screen) and five dimmed "Coming soon"
     tiles (Shepherding, Community Groups, Design requests, Calendar, Journey Class) that do nothing when tapped.

   The floating tab bar (Home, Projects, Updates, Me) should sit above the iPhone home indicator.
2. **Add a test person and sign in as them.**
   - Go to Me › **People and roles**. Tap **+** and add a test person with an email you can read (for example a second
     address of yours), with only **Design team** ticked. They should appear in the list with a "Design team" pill.
   - On a second phone, or a private browser window, sign in with that email. Their Home should show only Projects and
     a dimmed Design requests tile, plus the "You see the areas for your teams…" hint. Their Me tab should have **no**
     People and roles link.
   - Back on your phone, open that person. Under **Devices** you should see their new device; tap **Revoke**. On the
     second device, the next tap should land on the sign-in screen.
   - Finally, tap **Deactivate**. The confirm should say they have no active projects or open tasks. Confirm, and they
     should show as **Inactive**, still in the list.
3. **Toggle assignment emails.** In Me, turn **Assignment emails** off. You should see "Assignment emails off.", and
   the `assignmentEmails` cell in your People row should be FALSE. Reload the app; it should still be off. Turn it back
   on. Also try removing your own **Pastor** role while you're the only pastor: it should be refused with "There must
   always be at least one active pastor."
