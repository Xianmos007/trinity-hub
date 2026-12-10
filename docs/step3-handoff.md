# Step 3 stop point: Projects, Updates and assignment emails

Built from spec Part 8 Step 3 (Parts 4–7 for the rules). Cristian approved starting it on Dec 10, 2026. The first build run
was cut off by a usage limit. This run checked the partial work file by file, kept it (it was complete and consistent),
and finished the docs. The Planning Center feed, the Elder role merge and the Part 4 work are unchanged.

## Changed files

Modified:
- `gas/Code.gs`
  - Eight new allowlisted actions: `listDirectory`, `listProjects`, `getProject`, `saveProject`, `saveTask`,
    `updateTaskStatus`, `deleteTask`, `getUpdates`.
    - Each one calls `authenticate(token)` first.
    - Each one then runs an explicit project permission check against the person's current roles and the current
      Projects/Tasks rows (helpers `canSeeProject_`, `canOpenProject_`, `canEditProject_`, `requireProjectArea_`).
    - Writes run inside `withLock_` through `safeCell_`, and each write adds a Log row that carries `projectId`.
  - Invitation-only Projects is now real:
    - Elders create projects and see every project that isn't archived.
    - Everyone else sees only projects they own, or where they have a live task or subtask.
    - Being assigned a task is the invitation.
    - Non-editor assignees can only change the status of their own tasks, and add subtasks under their own task
      (assigned to themselves or left unassigned).
  - Progress, subtasks, deletes and ordering follow spec Part 5:
    - Progress is done / total over live top-level tasks.
    - Subtasks go one level deep. Parent checks block a subtask under a subtask, a parent in another project, a task as
      its own parent, and moving a task that has subtasks.
    - Deletes are soft and cascade to subtasks.
    - `order` counts up within each (project, parent).
    - `doneAt` is set when a task is marked done and cleared when it's reopened.
  - Updates (`getUpdates`):
    - Reads only the last 500 Log rows.
    - Keeps only project/task rows for projects the caller can see right now, and returns the newest 50.
    - Never returns person, device, settings, design or event rows, and never an email.
  - Assignment emails (spec Part 7):
    - Sent after the lock is released, in their own try/catch.
    - `notifiedAssigneeId` is always set when a task is assigned and cleared when it's unassigned.
    - `People.assignmentEmails` is respected.
    - Quota guard: assignment emails pause when fewer than 300 are left today, so sign-in codes keep working.
    - In `TEST_MODE`, emails go to `sentEmails[]` instead of being sent, and the quota comes from `TEST_MAIL_QUOTA`.
    - The link base is `Settings.app_url`. If that's blank, malformed, or the Apps Script `/exec` URL, the link uses
      `https://xianmos007.github.io/trinity-hub/` instead, so you don't need to edit the Sheet.
  - `getHome`'s `thisWeek` now also returns `today` and `tasks`: the first 5 of your tasks and subtasks that are due or
    overdue. The existing counts are unchanged.
  - `runTests()` has a new Step 3 block: 50 checks, 182 in total. It follows the Planning Center build's speed rules
    (no per-call lock or flush, bulk cleanup). `cleanupTestData_()` also removes test projects created through
    `saveProject` (UUID ids, `__test__` titles and owners), plus their tasks and Log rows.
- `index.html`
  - New screens: Projects list, Project detail, and Updates (each with a loading skeleton).
  - New bottom sheets: project and task.
  - Added check and plus icons. The CSP is unchanged.
- `styles.css`: a new Step 3 block.
  - Project cards with a light progress bar and an avatar stack.
  - The dark header card.
  - Task cards with 44 px round checks.
  - Expanded subtasks, the assignee chip, the This week task rows, the Updates feed, and the read-only task summary.
  - High-contrast tweaks.
  - Everything reuses the existing tokens.
- `app.js`
  - New routes `#projects`, `#project/{id}` and `#updates`, with area guards. The `#project/{id}` link in the email
    survives sign-in.
  - Projects list: Mine / All (elders only) / Done, with a + button for elders.
  - Project detail:
    - Header with Edit for the owner and elders.
    - Tasks expand to show subtasks.
    - Optimistic round checks: they flip at once, then revert with a toast if the save fails.
    - Add/edit sheets for projects, tasks and subtasks, with delete in the edit sheet for the owner and elders.
    - Non-editor assignees see a read-only summary with only the status control, and Add subtask on their own task.
  - Updates feed, grouped by day.
  - This week card lists your due and overdue tasks.
  - After a save, a toast says whether the assignment email was sent, is turned off, or is paused.
  - Everything is rendered with `textContent`/`createElement`. `fetch` has no Content-Type header.
  - `?mock=1` fixtures for all eight actions, using the same permission rules as the server.
- `docs/api.md`:
  - The new Step 3 section: permissions table, shapes, the eight actions, assignment emails, and the Log actions.
  - Updated sections: allowlist, error-code table, `getHome` `thisWeek`, client routes, the mock switches, and the
    Step 3 test list.

Created:
- `docs/step3-handoff.md` (this file).

Not built (on purpose): Step 4. That means the PWA manifest, `sw.js`, icons, iOS meta polish, self-hosted fonts, the
offline banner and the full 390 px audit.

Choices you should know about:
- An archived project stays openable by its owner and elders, so it can be set back to Active. For everyone else it
  disappears from lists, Home and Updates, and it stops counting as an invitation.
- `saveTask` returns `email: none | sent | off | paused | failed`, so the app can tell you when to let someone know
  yourself.
- If Google won't report the remaining email quota, assignment emails pause. That's the cautious choice.

## GAS redeploy required?

**Yes.** `gas/Code.gs` changed. The Projects, Tasks and Log tabs already exist, so there's no Sheet change and no
setup to re-run.

1. Open the Sheet, then **Extensions › Apps Script**, select everything in `Code.gs`, paste the new `gas/Code.gs`, and
   Save.
2. **Don't run `setupHub` or `initHub`.**
3. Pick **runTests** in the function menu and click **Run**. The execution log shows each PASS/FAIL line, and the run
   ends with `182/182 tests passed`. Expect a few minutes. Live saves from the app wait or say "busy" while it runs.
4. **Deploy › Manage deployments › Edit (pencil) › Version: New version › Deploy.** The `/exec` URL stays the same.
5. Push the front-end files to GitHub (`index.html`, `styles.css`, `app.js`, `docs/`). Pages updates in about a minute.
   On the phone, close the Home Screen app fully and reopen it to pick up the new files.

## Verification results

What I checked in this run:
- Read through the backend: all eight Step 3 actions, the permission helpers, the email rules, the quota guard, the
  `app_url` fallback, and the updates scoping. Each one matches spec Parts 4–7.
- Read through the 50 Step 3 checks in `runTests()`. Each covers a case the Step 3 prompt asks for:
  - RBAC visibility.
  - Invitation on assignment.
  - Progress math.
  - Subtask rules.
  - Email stubbed, with `notifiedAssigneeId` set once.
  - Quota guard.
  - Updates scoping.
  - Plus the spec Part 8 cases still open: a design-team person requesting a project they aren't in, a non-editor
    assigning a subtask to an outsider, and a duplicate assignment email being suppressed.
- None of the existing Step 1/2/Part 4/Planning Center checks were edited.
- Cross-checked the front end and the HTML by reading:
  - Every element id the Step 3 code in `app.js` looks up has a matching id in `index.html`. This was checked by eye,
    not by script.
  - The Step 3 CSS classes `app.js` uses are in `styles.css`.
  - The mock actions mirror the server's permission rules and response shapes.
- Privacy scan: the only email addresses in `app.js`, `gas/Code.gs`, `index.html` and `docs/api.md` are `@example.org`
  and `@example.test` placeholders, `__test__` fixtures, and the `setupHub` placeholder. No real people, emails or
  project data.

**Not done here, so please don't count these as passed:**
- `node --check app.js` and `node --check` on a `.js` copy of `Code.gs` did not run. The shell in this session refused
  them (approval required), and it also blocked the grep/script I wanted to use for the id cross-check. Those checks were
  done by reading instead.
- `runTests()` needs the live Sheet and Apps Script, so it hasn't run. Step 3 above is the real check.
- The `?mock=1` check at 390 px in light and dark mode needs a browser, which this session doesn't have. To do it
  yourself, open these at 390 px wide, and add `&theme=dark` to each for dark mode:
  - `index.html?mock=1&screen=projects`
  - `index.html?mock=1&screen=project`
  - `index.html?mock=1&screen=updates`
  - `index.html?mock=1&screen=home`
  - `index.html?mock=1&screen=project&as=member` (non-editor view)
  - `&fail=status` added to any project screen (a check that reverts)
  - `&quota=low` (paused-email toast)

## Phone test checklist for Cristian

1. **Create a project and assign a task.** Open Projects and tap **+**. Create a test project and leave yourself as
   owner. Tap **Add task**, set *Assigned to* to your test person, add a due date within the week, and save. The toast
   should say "We emailed … about it." Check the test person's inbox for **"New task: …"**. Its link should end in
   `#project/…` and open that project after sign-in.
2. **Check the invitation.** On the test person's phone (or after signing in as them), Home should now show the
   **Projects** tile, and the bottom bar should show **Projects** and **Updates** tabs. The project shows up under
   **Mine**, read-only. Their task has a working round check and an **Add subtask** button, but no Edit and no + button.
   The task is listed on their This week card.
3. **Complete it.** As the test person, tick the task's round check. It flips at once. On your phone, open the project:
   the progress bar and "x of y tasks done" have moved. Open **Updates**: it shows "… completed '…'" at the top, and
   tapping it opens the project. Finally, edit the project, set Status to **Archived**, and confirm it disappears from
   the test person's Projects (and that their Projects/Updates tabs go away if that was their only project).

**Stop here** for your phone test before Step 4.
