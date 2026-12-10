# Mini-spec: Design requests + Calendar areas (Part 4, pulled forward)

Written by Ron on Dec 9, 2026 at Cristian's request ("have the design and calendar sections ready for tomorrow morning"). This pulls two Part 4 areas forward, ahead of Step 3 (Projects). Everything in docs/spec.md still applies: server-side permission checks on every call, safeCell_ on writes, hashes/tokens unchanged, no data in static files, TEST_MODE/__test__ test discipline, stop-point handoff format.

Also included in this build: Cristian's Dec 9 rule that Projects access is invitation-only (see spec Part 4 as patched): the server leaves Projects and Updates out of a person's areas unless they are pastor/elder or own / are assigned in a non-archived project.

## Design requests

Area roles (who sees the tile and may open the area): pastor, elder, design. The tile is live (not "Coming soon") for those roles.

New Sheet tab **DesignRequests**: id, title, details, neededBy (YYYY-MM-DD, may be blank), requesterId, assigneeId (may be blank), status (open | taken | done), fileLinks (plain text, one Drive/URL link per line, no uploads), createdAt, updatedAt, deletedAt (soft delete, "" while live).

Actions:
- listDesignRequests — area roles only. Returns all non-deleted requests, newest first, with requester/assignee names resolved.
- saveDesignRequest — area roles only. Create or edit. Anyone in the area may submit a request (requesterId = caller on create). Edit: requester, assignee, pastors and elders may edit. Validate title required; neededBy blank or YYYY-MM-DD; assigneeId blank or an active person; fileLinks capped length, stored via safeCell_.
- updateDesignStatus — area roles only, field-whitelisted to status and/or assigneeId ("take it" = assign to self + status taken). Only design, pastor, elder may take/assign/change status (which is everyone in the area, but the check is explicit in code).
- deleteDesignRequest — soft delete; requester or pastor only.

Screen (route #design): header + round + button; list of request cards (title, status pill — Open in grey, Taken in amber, Done in sage; needed-by date, requester, assignee chip, file links rendered as tappable links). Bottom sheet for add/edit: title, details, needed-by, assignee picker (active people with the design role first, then everyone active), file links textarea, status picker when editing, delete inside edit sheet for requester/pastors. Empty state when none.

## Calendar

Area roles: pastor, elder, calendar. Tile live for those roles.

New Sheet tab **Events**: id, title, date (YYYY-MM-DD), startTime (HH:MM 24h, may be blank), endTime (may be blank), location, notes, createdBy, createdAt, updatedAt, deletedAt (soft delete).

Actions:
- listEvents — area roles only. Returns non-deleted events with date >= today - 7 days (Settings.timezone), sorted by date, then startTime, then createdAt. Include a server "today" field so the client groups correctly.
- saveEvent — pastor or calendar role only (elders are view-only here). Create/edit; title and date required; times blank or HH:MM; endTime >= startTime when both present.
- deleteEvent — pastor or calendar role only; soft delete.

Screen (route #calendar) — layout per Cristian, Dec 9, 2026:
- **Top: an "Upcoming" box** — the next few events (next 3–5, soonest first) in a highlighted card at the top of the page, "to keep top of mind": date, time range (or "All day"), title, location.
- **Below: a basic calendar, month or week view** — a toggle between Month and Week. Month: a standard month grid, days with events marked (dot or count), tapping a day selects it and shows that day's events under the grid. Week: a 7-day strip/list for the current week with events under each day. Prev/next navigation (and a Today jump) for both views.
- Event rows everywhere: time range (or "All day" when no start time), title, location, notes.
- Round + (pastor/calendar only); tap an event to edit in a bottom sheet (title, date, start/end time, location, notes, delete for editors). Empty states when nothing is coming up.
- To support month navigation, listEvents accepts an optional range (from/to YYYY-MM-DD) and returns events in that range; the default call returns today - 7 days through +62 days so month browsing works without extra calls.

## Areas change (Projects invitation-only)

- areasForRoles_ no longer decides Projects/Updates by role alone. In getHome and verifyCode/me responses, include "projects" and "updates" in areas only when: person has role pastor or elder, OR owns a non-archived project, OR is assignee of a non-deleted task/subtask in a non-archived project. Implement as a server helper hasProjectAccess_(person) used wherever areas are returned.
- Front end: draw the Projects tile and the Projects/Updates tabs only when the areas list includes them (Shepherding/Community Groups/Design/Calendar/Journey tiles unchanged — Design and Calendar now live for their roles).

## Tests (extend runTests)

- Person with only group_leader role and no project involvement: areas exclude projects/updates. After a test project + task assigned to them exists, areas include them.
- listDesignRequests refused (forbidden) for a person without an area role; saveDesignRequest by a design person works; deleteDesignRequest by a non-requester non-pastor refused.
- saveEvent by an elder refused (forbidden); by a calendar-role person works; listEvents excludes soft-deleted and old events.
- All Step 1 + Step 2 tests still pass.

## Mock mode

Extend ?mock=1 fixtures for the new actions and screens: screen=design, screen=calendar, reachable at 390px light/dark like the others.
