# Part 4 stop point (pulled forward): Design requests, Calendar, Projects by invitation only

Built only what `docs/part4-mini-spec.md` describes. Step 3 (Projects/Updates screens and their actions) and Step 4 (manifest,
`sw.js`, icons, self-hosted fonts) were **not** built.

## Changed files

Modified:
- `gas/Code.gs`
  - **Two new tabs:** DesignRequests and Events.
    - Both are in `TABS`, so `initHub` on a fresh Sheet creates all 9 tabs. Its tab setup moved into `setupTab_()` and works
      the same way as before.
    - On your existing 7-tab Sheet, the first Design or Calendar call creates the missing tab with its headers
      (`ensureTab_()`, under the script lock). **You don't need to run setupHub/initHub again.**
  - **Seven new allowlisted actions:** `listDesignRequests`, `saveDesignRequest`, `updateDesignStatus`,
    `deleteDesignRequest`, `listEvents`, `saveEvent`, `deleteEvent`.
    - Each one calls `authenticate()` first, then checks roles explicitly (`requireRoles_`).
    - All writes go through `safeCell_` inside the lock, with a flush before the lock is released.
    - Soft deletes only.
    - Log rows use targetType `design` / `event`. The detail holds only the title (plus status/date), never details, notes,
      links or emails. The Log targetType list in the code comments now includes `design | event`.
  - **Projects by invitation only:**
    - New `hasProjectAccess_(person)` helper: true for pastors and elders; otherwise only for someone who owns a
      non-archived project or is assigned a non-deleted task or subtask in one.
    - `verifyCode`, `me` and `getHome` build `areas` with it (`areasFor_`).
    - `AREAS` now has an `updates` entry. Projects and Updates are flagged `invite: true`. Design requests and Calendar are
      now `built`.
    - In "What each role sees" (`listPeopleAdmin.roleAreas`), Projects and Updates are marked `inviteOnly` for roles other
      than pastor and elder.
  - **`runTests()`:**
    - First creates the two new tabs if they're missing.
    - New Part 4 block (listed below).
    - `cleanupTestData_()` also removes `__test__` DesignRequests and Events rows.
- `app.js`
  - New routes: `#design` and `#calendar`.
  - Route guards for `#projects`, `#updates`, `#design` and `#calendar` (you're sent Home unless your areas include them).
  - The Projects and Updates tabs are drawn only when your areas include them.
  - Home tiles: Design requests and Calendar are live. Updates never shows as a tile. If someone has no areas at all, Home
    shows a hint instead of an empty grid.
  - **Design requests screen:**
    - Open / Taken / Done filter, with counts.
    - Cards show: status pill (Open grey, Taken amber, Done sage), needed-by date (amber when overdue), requester,
      assignee chip, and tappable link chips (only http(s) links, opened with `noopener`).
    - Buttons: **Take it**, **Mark done** (for the assignee), and **Edit**.
    - Bottom sheet:
      - title, details, needed-by;
      - assignee picker (design team first, then everyone else);
      - file links (one per line);
      - status (when editing);
      - Delete (requester and pastors only), with a confirm step.
  - **Calendar screen:**
    - Events grouped by day (Today / Tomorrow / "Wed, Dec 10"), using the server's `today`.
    - Each event shows its time range or "All day", title, location and notes.
    - The past 7 days fold into a "Past 7 days" section.
    - Only pastors and the calendar team see **+** and can tap an event to edit it.
    - Event sheet: title, date, start/end time, location, notes, and Delete with a confirm step.
  - Other changes:
    - Sheet handling now supports three content sheets (people, design, event) plus the confirm sheet.
    - `?mock=1` fixtures for all seven new actions.
    - Mock areas follow the invitation rule.
    - New mock switch: `&as=calendar`.
  - Still textContent/createElement only, and `fetch` still has no Content-Type header.
- `index.html`
  - New sections: `#viewDesign` and `#viewCalendar`.
  - New bottom sheets: `#designSheet` and `#eventSheet`.
  - New `i-link` icon in the sprite.
  - Ids on the Home "Your areas" label and hint.
  - The Projects/Updates tab links carry `data-area` and start out `hidden`.
  - The person-form hint now says no-role people see Projects "once they're added to a project".
  - The CSP is unchanged and there are still no inline scripts.
- `styles.css`: new Part 4 block, adapted from `docs/reference-styles.css` and `06-design-requests.html`. It covers:
  - segmented control, request cards, assignee chip and link chips;
  - select/textarea/date/time inputs;
  - calendar rows and the "Past 7 days" section;
  - high-contrast outline for the segmented control.

  It uses only existing tokens, so dark mode comes from the existing variables.
- `docs/api.md`: the new actions, both new tabs, a permissions table, the areas rule, Log actions, routes, mock switches and the
  test list.

Created:
- `docs/part4-handoff.md` (this file).

Changes and choices you should know about:
- **Three Step 1/2 test expectations changed, because the mini-spec changes the rule they check:**
  - A design-only person signing in now gets `design_requests` only (before: `projects,design_requests`).
  - A no-role person with no project gets no areas (before: `projects`).
  - The "Everyone" row in "What each role sees" lists Projects/Updates as "if invited".

  No other Step 1/2 behaviour changed.
- **Today, with Step 3 not built, no one except pastors and elders can be "invited"**, because there's no screen yet for
  creating projects or assigning tasks. So until Step 3, people without the pastor or elder role won't see Projects or
  Updates. That's the intended rule.
- **Design requests:**
  - A new request with an assignee starts as **Taken**.
  - Editing replaces every field, so the app always sends all of them.
  - Links must start with `http://` or `https://`. Up to 20 links, one per line.
- **Calendar:** an end time needs a start time. No start time means an all-day event.

## GAS redeploy required?

**Yes.** `gas/Code.gs` changed.
1. Open the Sheet › Extensions › Apps Script and replace all of the script with the new `gas/Code.gs`. **Don't run
   `setupHub` / `initHub` again.** Leave the placeholders in `setupHub()` alone.
2. Choose `runTests` in the Run menu and run it. The first run also creates the DesignRequests and Events tabs. Check that
   the log ends with `N/N tests passed`; if any line says `FAIL`, send me that line.
3. Deploy › Manage deployments › Edit (pencil) › Version: **New version** › Deploy. This keeps the same `/exec` URL, so
   `config.js` doesn't change.
4. Push the front-end files (`index.html`, `app.js`, `styles.css`) to GitHub Pages as usual.

## Automated checks

- **`node --check`: not run.**
  - `node --version` worked, but `node --check app.js` and `node --check` on a copy of Code.gs needed approval that wasn't
    available in this session, so I didn't run them.
  - Instead, I re-read the new code by eye.
  - `grep` did run. It confirmed that every element id the new code uses exists in `index.html`, and that every `areas`
    call site uses the new helper.

  Before committing, please run:
  `cp gas/Code.gs /tmp/Code.js && node --check /tmp/Code.js && node --check app.js && node --check config.js`
- **`runTests()`: not run.** It needs the live Apps Script project (step 2 above). New Part 4 cases:
  - **Projects invitation:**
    - Group leader with no project involvement: projects/updates are left out of the areas from `verifyCode`, `me` and
      `getHome`.
    - A task in an archived project, or a deleted task, doesn't count as an invitation.
    - After a live test task is assigned to them, projects/updates appear.
    - Owning a done project counts as an invitation.
    - Elders get projects/updates without one.
  - **Design requests:**
    - Someone with no area role is refused (`forbidden`) by list, save, status and delete.
    - Saving as a design person works: requester = caller, status open (Taken when an assignee is given).
    - Validation: title, needed-by, inactive assignee, non-http link, status.
    - Formula-like details are stored as text.
    - A design person who is neither requester nor assignee can't edit.
    - Take it: sets the caller as assignee and status taken, and ignores other fields.
    - The assignee can edit. An elder can change status and unassign.
    - The list is newest first with names; the assignee picker is design-first with no emails.
    - Delete by a non-requester non-pastor (the design assignee, an elder) is refused. The requester and a pastor can
      soft-delete. Deleted requests give `not-found`.
    - Log rows hold the title only.
  - **Calendar:**
    - The list is refused without an area role.
    - `saveEvent` by an elder is refused (`forbidden`); by a calendar-role person it works.
    - Validation: date, time format, end before start, end without start.
    - Delete: an elder is refused; the calendar team can delete.
    - A pastor can edit.
    - `listEvents` leaves out soft-deleted events and events older than 7 days (an event exactly 7 days back stays).
    - The order is date, then all-day first, then start time. `today` and `canEdit` are correct.
    - Event log rows don't include notes.

  All Step 1 + Step 2 cases are kept (three expectations updated for the new rule, as described above).
- **`?mock=1` at 390px, light and dark: not checked in a browser.** No browser was available in this session. To check, open
  each of these with `&theme=light` and then `&theme=dark`, at 390px wide:
  - `index.html?mock=1&screen=design` (then try `&as=design`, `&as=elder`, and `&empty=1`)
  - `index.html?mock=1&screen=calendar` (then try `&as=calendar`, `&as=elder` for read-only, and `&empty=1`)
  - `index.html?mock=1&screen=home&as=design`: Design tile only, **no** Projects tile or Projects/Updates tabs
  - `index.html?mock=1&screen=home&as=member`: invited, so Projects tile and tabs show
  - `index.html?mock=1&screen=people`: "What each role sees" shows "Projects (if invited)"
- **Privacy scan (done with grep):**
  - No real names or emails in `app.js`, `index.html`, `styles.css` or `gas/Code.gs`.
  - New fixtures use only the existing placeholder people (`@example.org`), generic request/event titles, and
    `example.org` / `example-…` Drive-style links.
  - Tests use `__test__…@example.test` people and `__test__` titles.
  - The design reference's real requester and assignee names were not copied.
  - The same grep found no `innerHTML`, no Content-Type header, no `Math.random`/`getRandomValues`, and no inline
    scripts or styles.

## Phone test checklist for Cristian

1. **Design request round trip.** On your phone, open Home and tap **Design requests** (now live).
   - Tap **+** and add a test request: a title, a needed-by date, and one Drive link. You should see "Request sent to the
     design team." The card should show the grey **Open** pill, the date, and a tappable "Drive file" chip that opens the
     link.
   - Tap **Take it**. The card moves to **Taken** with an amber pill and your chip.
   - Tap **Edit**, set Status to Done and save. It shows under **Done** with a sage pill.
   - Edit it once more and **Delete request** → confirm. It disappears.
   - In the Sheet, a new **DesignRequests** tab should exist, and that row should have `deletedAt` filled in.
2. **Calendar round trip.** Go back Home and tap **Calendar**.
   - Tap **+** and add an event for tomorrow, 10:00 to 11:00, with a location. It should appear under **Tomorrow** as
     "10:00 AM to 11:00 AM".
   - Tap it, clear the start and end times, and save. It now says **All day**.
   - Try an end time earlier than the start time. It should be refused with "The event can't end before it starts."
   - Delete the event. In the Sheet, the new **Events** tab should have that row with `deletedAt` filled in.
3. **A non-invited person has no Projects.**
   - In Me › People and roles, add (or reuse) a test person with an email you can read, with **only Group leader** (or
     only Design team) ticked.
   - Sign in as them on a second phone or a private window. Their Home should have **no Projects tile**, and the bottom
     bar should show only **Home** and **Me** (no Projects or Updates tab).
   - Typing `#projects` at the end of the URL should land back on Home.
   - Then deactivate or revoke that test person as before.

## Calendar view fix (Dec 9, after the first Part 4 build)

I reworked the Calendar screen to match the updated Calendar section of `docs/part4-mini-spec.md`. Nothing else changed:
Design requests, the areas rule, Step 3 and Step 4 are untouched.

### Changed files
- `gas/Code.gs`
  - `listEvents_` now takes optional `from` / `to` (YYYY-MM-DD, sent together). With no range, it returns today − 7
    through **today + 62**. The old default had no end date.
  - With a range, it returns `from ≤ date ≤ to`. A range must run forwards and cover at most 366 days. A half range, an
    invalid or reversed range, or a longer one is refused with `validation-error`.
  - The response now also echoes the `from` / `to` window it used.
  - Unchanged: the sort order (date, startTime, createdAt), the area-role check (it runs first) and `today`.
  - New constants: `EVENTS_AHEAD_DAYS = 62` and `EVENTS_RANGE_MAX_DAYS = 366`.
  - `runTests()`: added one fixture event 70 days ahead and four new checks:
    - The default window leaves out the +70 event and echoes `from` / `to`.
    - A `from`/`to` range returns the event inside it and not one outside it.
    - Bad ranges are refused with `validation-error`.
    - A range call without an area role is still `forbidden`.

    The existing calendar checks are unchanged, and they still pass by design because the new +70 event is outside the
    default window.
- `index.html`: new static markup for the Calendar screen.
  - An **Upcoming** brand card.
  - A **Month / Week** segmented control.
  - A navigation card with previous, title, **Today** and next. The previous/next arrows reuse the `i-back` / `i-chev`
    icons.
  - A grid container, and a container for the selected day's events.
  - `#calMsg` for a failed first load.
- `app.js` (Calendar section)
  - **Upcoming:** the next 5 events dated today or later, each with its day, time range or "All day", title and
    location. Editors can tap one to open the existing edit sheet.
  - **Month view:**
    - A Sunday-first grid with a weekday header row.
    - Days outside the month are dimmed, and today has a ring.
    - Days with events show up to three dots, and each day's screen-reader label gives its event count.
    - Tapping a day selects it, and that day's events appear under the grid.
  - **Week view:** Sunday to Saturday, each day with its events under its heading, or "Nothing planned".
  - Previous/next and **Today** work in both views. A new event's date starts at the selected day.
  - **Loading other months/weeks:** the screen keeps a cache of events plus a list of the date windows already loaded.
    When the visible month grid or week isn't fully inside a loaded window, it calls `listEvents` for exactly that window,
    then swaps that window's cached events for the server's list. The card dims while the call is in flight.
  - After a save, the calendar jumps to the event's day.
  - The old "grouped list + Past 7 days" layout is gone.
  - Mock mode:
    - `listEvents` honours `from`/`to`.
    - Three new fixture events: one 20 days back, one 33 days ahead, and one 75 days ahead. The first and last are
      outside the default window.
    - New switch `&view=week`.
- `styles.css`: the unused `.past-days` rules were replaced with the grid/week CSS and brand-card event-row colours. It
  uses existing tokens only, so dark mode follows automatically.
- `docs/api.md`: the `listEvents` range params, the mock switch and the new tests.

### GAS redeploy required?
**Yes.** `gas/Code.gs` changed.
1. Paste the new `gas/Code.gs` into the Apps Script editor.
2. Run `runTests` and check that it ends with `N/N tests passed`.
3. Deploy › Manage deployments › Edit › Version: **New version** › Deploy.

An older deployment ignores `from`/`to`. The new front end copes with that: it keeps only events inside the window it asked
for. But months outside the default window will look empty until you redeploy.

### Checks
- **`node --check` was not run.** The shell in this session needed approval for `node --check` (and for `cp` of Code.gs),
  and that approval wasn't available. I re-read the changed code by eye instead. Please run:
  `cp gas/Code.gs /tmp/Code.js && node --check /tmp/Code.js && node --check app.js`
- **`runTests()` was not run.** It needs the live Apps Script project.
- **`?mock=1` at 390px, light and dark, was not checked in a browser** (none was available). To check it, open:
  - `index.html?mock=1&screen=calendar`. You should see:
    - The Upcoming card with 5 events.
    - The month grid with dots, and today selected with its 2 events listed below.
    - Paging forward twice (to the month with the +75 event) dims the card briefly, then shows **Baptism Sunday**.
  - `&view=week`: this week with each day's events.
  - `&as=elder`: read-only (no +, rows aren't buttons).
  - `&empty=1`: Upcoming says "Nothing coming up", and days say "Nothing on this day."
- **Grep checks:** no `innerHTML` and no Content-Type header in the new code. Every new element id exists in `index.html`.

### Phone test checklist for Cristian
1. **Upcoming + Month.**
   - Open Calendar. The dark **Upcoming** card shows your next few events.
   - Below it, the month grid has dots on days with events.
   - Tap a dotted day: its events list under the grid. Tap an event (as a pastor) and the edit sheet opens.
2. **Paging.**
   - Tap › three times, to a month more than 2 months away. The grid dims for a moment while it loads.
   - Add an event there with **+** (the date starts as the selected day). After saving, it shows on that day.
   - Tap **Today** to come back.
3. **Week.**
   - Switch to **Week**. You see Sunday to Saturday with each day's events.
   - Use ‹ / › to move a week at a time.
   - Delete an event from the sheet. It disappears from the week, the month dots and Upcoming.

---

## Elder role merge (Dec 10, 2026)

Cristian's instruction: at Trinity, elders and pastors are the same office. The separate "pastor" role is gone, and
**elder** is the top role. This change goes into the same not-yet-deployed `gas/Code.gs` as Part 4, so you deploy once.

### What changed
- **Roles** are now `elder`, `group_leader`, `design` and `calendar`. There was no separate "journey" role in the code
  (Journey Class is an elder-only "Coming soon" tile), so none was added.
- **Elders now have every permission that used to be pastor-only:**
  - People and roles: list, add/edit, deactivate, revoke devices.
  - Deleting any design request (the requester can still delete their own).
  - Seeing all projects and getting Projects/Updates without an invitation.
- **Calendar:** elders can now add, edit and delete events. Before, they could only view them.
- **Last-elder guard:** the church always keeps at least one active elder. Removing the elder role from the last active
  elder, or deactivating them, is refused with `cannot-remove-last-elder` (this was `cannot-remove-last-pastor`).
- **Front end:**
  - The Pastor checkbox, the "Pastor" label and every "pastor" hint now say Elder.
  - The Me screen shows "People and roles" for elders.
  - Mock: "Sample Pastor" is now "Lead Elder" (elder + design). `&as=elder` is the default, and `&as=pastor` still works as
    an alias for it.
- **Spec change for Step 3 (not built yet):** docs/spec.md now says the project owner **and elders** can edit any project.
  Before, this was "owner and pastors", and elders who didn't own a project could only read it.

### Your existing "pastor" row becomes elder automatically
You don't need to edit the Sheet or re-run setup:
- When the server reads your People row, it treats a stored `pastor` as `elder`. You keep People and roles, every area, and
  the last-elder protection straight away.
- The cell itself still says `pastor` until someone saves your row in People and roles (for example, opening yourself and
  tapping Save). From then on it says `elder`, and the Log notes `roles normalized=elder`.
- The app never sends `pastor` any more, and the server now refuses it as an unknown role.

### Redeploy (same steps as before; do NOT run setupHub)
1. Paste the new `gas/Code.gs` into the Apps Script editor, replacing everything.
2. Run `runTests`. It should end with `N/N tests passed`. The tests use only `__test__` people, so your real row is never
   touched. They now include the migration cases:
   - A `__test__` person stored as `pastor` is treated as an elder.
   - The last-elder guard protects that person when they are the only elder.
   - Saving that person writes `elder` back to the Sheet.
   - `savePerson` with `pastor` is refused.
3. Deploy › Manage deployments › Edit › Version: **New version** › Deploy.

Do **not** run `setupHub` / `initHub`. It isn't needed, and your row already exists.

### Checks
- **`node --check` was not run.** In this session `node` needs approval and wasn't allowed, so the syntax wasn't
  machine-checked. I re-read the edits by eye. Please run:
  `cp gas/Code.gs /tmp/Code.js && node --check /tmp/Code.js && node --check app.js`
- **`runTests()` was not run.** It needs the live Apps Script project.
- **`?mock=1` was not checked in a browser** (none was available). To check it, open:
  - `index.html?mock=1&screen=people`:
    - Lead Elder and Sample Elder both have an Elder pill.
    - The edit form has no Pastor checkbox.
    - "What each role sees" starts with Elder.
  - Deactivate Sample Elder, then try to remove your own Elder role: you should see "There must always be at least one
    active elder."
  - `&as=elder&screen=calendar`: the **+** button shows.

### Changed files
`gas/Code.gs`, `app.js`, `index.html`, `docs/spec.md`, `docs/part4-mini-spec.md`, `docs/api.md`, `docs/part4-handoff.md`.
(`CLAUDE.md` still says "pastors, elders and teams" in its one-line description. I left it alone because it's your
instruction file.)

### Phone test checklist for Cristian
1. **You're an elder.** After redeploying, open the app (no need to sign out). Me shows the **Elder** pill and the
   **People and roles** link. All your Home tiles are still there.
2. **People and roles.**
   - Open yourself: the form has Elder, Group leader, Design team and Calendar team, with no Pastor.
   - Tap Save. In the Sheet, your `roles` cell now says `elder`.
   - Try unticking Elder on yourself. While you're the only elder, it's refused with "There must always be at least one
     active elder."
3. **Calendar and Design as an elder.**
   - In Calendar, the **+** button shows. Add a test event, then delete it.
   - In Design requests, open a request someone else made. The edit sheet has a Delete button.

## Planning Center feed + faster runTests (Dec 10, 2026)

Cristian approved two things on Dec 10: feed the Calendar from Planning Center, and speed up `runTests` (127 checks took
about 25 minutes, and results only printed at the end). Nothing else changed, and Step 3 is not started.

### What changed
- **Calendar feed:** the church's Planning Center calendar ("Trinity Community Church", id 121340) is copied into the hub's
  Events every hour, for the window from 7 days ago to 180 days ahead.
  - Planning Center events show a small **Planning Center** badge in the Upcoming box, the month day list and the week view.
  - **Nobody can edit them in the hub, including editors.** They aren't tappable, and the server refuses to save or delete
    them ("Planning Center events are edited in Planning Center.").
  - Events added in the hub work exactly as before. The sync never touches them.
  - When an event changes in Planning Center, the next sync updates it. When one is removed, the next sync removes it here too.
  - All-day events show "All day". Times are converted to the hub's timezone. A multi-day event shows its start time only.
- **Events tab:** it gains two columns at the right, `source` and `externalId`. They're added automatically the first time
  the Calendar is opened or a sync runs. Your existing events read as hub events. Don't run setupHub.
- **runTests speed:**
  - The run takes the hub's lock once for the whole run, not once per action, and skips the extra save-to-Sheet step
    between actions.
  - Cleanup deletes test rows in blocks, not one at a time.
  - Each PASS/FAIL line now prints as soon as its check runs, so you can watch it go.
  - The live app's locking is unchanged. While the tests run (a few minutes), a save made on a phone waits or says "busy",
    so run them when nobody is busy in the app.
- **New tests (7):**
  - The first sync inserts events and converts times correctly.
  - A second sync updates a changed title and removes a vanished event.
  - Manual events aren't touched.
  - Saving or deleting a synced event is refused.
  - With no Planning Center keys, the sync is skipped without an error.

  The tests use fake pages and fake keys, so no real Planning Center call is made.

### Your steps
a. **Create a Personal Access Token.** Sign in at **api.planningcenteronline.com** (Personal Access Tokens) and create one.
   It gives you an **Application ID** and a **Secret**. Keep them private: don't paste them into the code, a doc, a chat or
   an email.

b. **Store the token in Apps Script.** In the Apps Script editor, open **Project Settings** (gear icon) › **Script
   properties** › Add script property:
   - `PC_APP_ID` = your Application ID
   - `PC_SECRET` = your Secret

   Leave `AUTH_SALT` alone, then click Save script properties.

c. **Paste the new code.** Paste the new `gas/Code.gs` into the editor, replacing everything, and save. Do **NOT** run
   `setupHub` / `initHub`.

d. **Run `runTests`.**
   - Because the script now uses triggers and outside web requests, Google will ask you to authorize it again the first
     time. Review the request and allow it.
   - It should finish in a few minutes and end with `N/N tests passed` (the 127 previous checks plus 7 new ones).
   - Any FAIL lines are listed again just above the summary.

e. **Redeploy.** Deploy › Manage deployments › Edit (pencil) › Version: **New version** › Deploy.

f. **Turn on the sync.** Choose **`setupPlanningCenterSync`** in the function menu and click Run. **Run it only once.**
   The execution log should show:
   - `Planning Center: hourly sync trigger created.`
   - `Planning Center: it worked. N events from Planning Center between … and …: N added, 0 updated, 0 removed, 0 unchanged.`

   If it says `NOT set up`, step (b) is missing a property. If it says `HTTP 401`, the Application ID or Secret is wrong.
   You can see the hourly runs under **Executions** (left sidebar).

g. **Phone check (3 steps).**
   1. Open Calendar: the Upcoming box and the month view show your Planning Center events.
   2. Planning Center events carry the small **Planning Center** badge, in both Month and Week view.
   3. Tap a Planning Center event: nothing opens, and there's no chevron. Tap one of your own hub events: the edit sheet
      opens as before.

### GAS redeploy required?
Yes: follow steps (c) to (f) above. The front end (app.js, styles.css) goes out with the normal GitHub Pages push.

### Checks
- **`node --check` was not run.** This session's shell needed approval for `node` (and `cp`), and it wasn't given. I
  re-read every edit by eye instead. Please run:
  `cp gas/Code.gs /tmp/Code.js && node --check /tmp/Code.js && node --check app.js`
- **`runTests()` was not run.** It needs the live Apps Script project (step d).
- **`?mock=1` wasn't checked in a browser** (none was available). To check at 390px in light and dark:
  - Open `index.html?mock=1&screen=calendar`. "Sunday worship" (in 2 days), "Choir rehearsal" (in 4) and "Christmas Eve
    services" (in 12) carry the badge and have no chevron.
  - Add `&view=week` to see the badge in Week view.
  - `&theme=dark` shows the dark theme.

### Changed files
`gas/Code.gs`, `app.js`, `styles.css`, `docs/api.md`, `docs/part4-handoff.md`. No change was needed in `index.html`, and
the CSP is unchanged.
