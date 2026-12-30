/**
 * Trinity Hub — Apps Script backend (Step 1: Sheet + sign-in; Step 2: roles, Home, Me, People and roles).
 *
 * Paste this whole file into Extensions › Apps Script of the private Google Sheet.
 * First run: edit setupHub() below with your name + Workspace email, then Run › setupHub.
 * Deploy: Web app, Execute as Me, Who has access Anyone. Every call is checked in code.
 * Updating: Deploy › Manage deployments › Edit (pencil) › Version: New version › Deploy (keeps the /exec URL).
 *
 * API contract: docs/api.md (single source of truth — keep in lockstep).
 * Step 1 actions: requestCode, verifyCode, me, signOut.
 * Step 2 actions: getHome, updatePreferences, listPeopleAdmin, savePerson, deactivatePerson, revokeDevice.
 * Part 4 (pulled forward, docs/part4-mini-spec.md): listDesignRequests, saveDesignRequest, updateDesignStatus,
 *   deleteDesignRequest, listEvents, saveEvent, deleteEvent. Projects/Updates areas are invitation-only (hasProjectAccess_).
 *   The DesignRequests and Events tabs are created on first use if missing — no need to re-run initHub on an existing Sheet.
 * Step 3 actions: listDirectory, listProjects, getProject, saveProject, saveTask, updateTaskStatus, deleteTask, getUpdates
 *   (+ assignment emails, spec Part 7). Uses the existing Projects/Tasks/Log tabs — no setupHub re-run.
 * Planning Center feed (Dec 10, 2026): syncPlanningCenter (hourly trigger; run setupPlanningCenterSync once) copies the
 *   church's Planning Center calendar into Events (source "planningcenter"). Missing trailing columns (Events.source,
 *   Events.externalId) are appended to an existing tab on first use — again, no initHub re-run.
 * Part 2, Community Groups (Dec 10, 2026): cg* actions (see ACTIONS) over the Cg* tabs. setupCommunityGroups() creates
 *   the tabs. The one-time import from the old app is done and was removed (security batch 1, Dec 11 2026), so this
 *   script never opens any other spreadsheet. Roles grant access; group membership is only ever an explicit CgMembers
 *   row; plain team "member"s can view their group but not manage it. No lessons/quizzes.
 * Security batch 1 (Dec 11, 2026): docs/security-batch1-handoff.md. runTests() refuses to run unless the Script
 *   Property ALLOW_TESTS is "true".
 * Journey Class (Dec 11, 2026; docs/journey-handoff.md): journeyGet + jc* actions over the Jc* tabs. setupJourney()
 *   creates the tabs; seedJourneyDemo() / purgeJourneyDemo() add / remove made-up demo rows (demo = TRUE). The
 *   Planning Center sync (syncJourneyPlanningCenter) is built but does nothing unless JOURNEY_PC_SYNC_ENABLED is "true".
 * Shepherding (Dec 18, 2026; docs/shepherding-handoff.md): shepherdingGet, shSetCare, shSaveNote, shSavePrayer, shSetInvite
 *   over the Sh* tabs, elder-only on every action, every read and write recorded in ShAudit. setupShepherding() creates the
 *   tabs; seedShepherdingDemo() / purgeShepherdingDemo() add / remove made-up demo rows. The Planning Center roster sync
 *   (syncShepherdingPlanningCenter) and Elder Notes / Prayer Request push-back (pushShepherdingToPlanningCenter) are built
 *   but do nothing unless SHEPHERDING_PC_SYNC_ENABLED / SHEPHERDING_PC_PUSH_ENABLED are "true".
 * Preaching Calendar (Dec 19, 2026; docs/preaching-calendar-handoff.md): getPreaching (elders only, read-only) over the
 *   PreachingCalendar tab. syncPreachingCalendar (hourly trigger; run setupPreachingSync once) copies the owner's
 *   "Preaching_Calendar" Google Sheet into that tab (source "preaching_sheet"). It does nothing unless the Script
 *   Property PREACHING_SHEET_ID is set. Reading ANOTHER spreadsheet needs a wider OAuth scope than the
 *   spreadsheets.currentonly the project runs on today: the scope is NOT widened in this change (see the handoff).
 */

/* ------------------------------------------------------------------ */
/* Config                                                               */
/* ------------------------------------------------------------------ */

var DEFAULT_APP_NAME = 'Trinity Hub';
var MAX_PAYLOAD_BYTES = 32 * 1024;

var CODE_TTL_MS = 10 * 60 * 1000;          // code valid 10 minutes
var CODE_MAX_TRIES = 5;                     // 5 tries per code
var CODE_MAX_PER_HOUR = 3;                  // 3 codes / email / hour
var CODE_MAX_PER_DAY = 10;                  // 10 codes / email / 24 hours (security batch 1)
var CODE_RESEND_COOLDOWN_MS = 60 * 1000;    // 60-second resend cooldown
var CODE_HOUR_MS = 60 * 60 * 1000;          // hourly window; verifyCode only looks at codes from the last hour
var CODE_GLOBAL_WINDOW_MS = 10 * 60 * 1000; // global cap: at most CODE_GLOBAL_MAX codes in any 10 minutes …
var CODE_GLOBAL_MAX = 60;                   // … across every email (known emails' Codes rows + unknown-email counters)

var DAY_MS = 24 * 60 * 60 * 1000;
var CODE_KEEP_MS = DAY_MS;                  // Codes rows are kept 24 h (the daily cap counts them), then pruned
var TOKEN_SLIDING_MS = 90 * DAY_MS;         // 90-day sliding lifetime
var TOKEN_ABSOLUTE_MS = 180 * DAY_MS;       // 180-day absolute lifetime
var ELDER_TOKEN_SLIDING_MS = 30 * DAY_MS;   // elders (they hold every permission): 30-day sliding …
var ELDER_TOKEN_ABSOLUTE_MS = 90 * DAY_MS;  // … and 90-day absolute lifetime
/* Unknown emails never get a Codes row; their rate limit lives in CacheService under this prefix (bounded, ≤ 6 h). */
var RC_CACHE_PREFIX = 'th_rc_';
var RC_CACHE_TTL_S = 21600;                 // CacheService maximum (6 hours)
var TOKEN_TOUCH_MS = DAY_MS;                // lastSeenAt/expiresAt updated at most once per 24h
var LOCK_WAIT_MS = 10000;
var LABEL_MAX = 60;
var NAME_MAX = 80;
var QUOTA_WARN_BELOW = 300;                 // 80% of the 1,500/day Workspace quota used
var DEFAULT_TIMEZONE = 'America/New_York';

var GENERIC_CODE_MESSAGE = 'If that email is on our list, a code is on its way.';

/**
 * Exact tab headers from spec Part 5 (+ Part 4 mini-spec: DesignRequests, Events).
 * Log.targetType: project | task | person | device | settings | design | event.
 *   design/event rows carry only the title (and status/date) in detail — never details, notes, links or emails.
 *   Step 3's getUpdates must return only project/task rows.
 */
var TABS = {
  People:   ['id', 'name', 'email', 'roles', 'active', 'assignmentEmails', 'createdAt', 'updatedAt'],
  Codes:    ['id', 'emailHash', 'codeHash', 'salt', 'createdAt', 'expiresAt', 'tries', 'usedAt'],
  Devices:  ['id', 'tokenHash', 'personId', 'label', 'createdAt', 'lastSeenAt', 'expiresAt', 'revoked'],
  Projects: ['id', 'title', 'notes', 'ownerId', 'dueDate', 'status', 'createdAt', 'updatedAt'],
  Tasks:    ['id', 'projectId', 'parentId', 'title', 'notes', 'assigneeId', 'notifiedAssigneeId', 'dueDate',
             'status', 'order', 'doneAt', 'deletedAt', 'createdAt', 'updatedAt'],
  Log:      ['id', 'at', 'actorId', 'action', 'targetType', 'targetId', 'projectId', 'affectedPersonId', 'detail'],
  Settings: ['key', 'value'],
  DesignRequests: ['id', 'title', 'details', 'neededBy', 'requesterId', 'assigneeId', 'status', 'fileLinks',
                   'createdAt', 'updatedAt', 'deletedAt'],
  Events:   ['id', 'title', 'date', 'startTime', 'endTime', 'location', 'notes', 'createdBy',
             'createdAt', 'updatedAt', 'deletedAt', 'source', 'externalId'],
  // Part 2: Community Groups (Dec 10, 2026). Group membership lives ONLY in CgMembers (explicit assignments); the
  // elder / group_leader roles on People grant access and never imply a membership. No lessons/quiz tab, by design.
  CgGroups:          ['id', 'name', 'meets', 'area', 'order', 'createdBy', 'createdAt', 'updatedAt', 'archivedAt', 'legacyId'],
  CgMembers:         ['id', 'groupId', 'personId', 'teamRole', 'createdBy', 'createdAt', 'updatedAt', 'removedAt'],
  CgHouseholds:      ['id', 'kind', 'lastName', 'status', 'ownHousehold', 'adultChild', 'fromHousehold',
                      'createdAt', 'updatedAt', 'removedAt', 'legacyId'],
  CgHouseholdPeople: ['id', 'householdId', 'name', 'isChild', 'age', 'phone', 'email', 'order',
                      'createdAt', 'updatedAt', 'removedAt', 'legacyId', 'personId'],   // personId = People.id or "" (link, Dec 16 2026)
  CgPlacements:      ['id', 'householdId', 'groupId', 'status', 'addedBy', 'addedByName', 'createdAt', 'updatedAt',
                      'removedAt', 'legacyId'],
  CgGuests:          ['id', 'groupId', 'name', 'contact', 'area', 'sunday', 'usher', 'note', 'status', 'loggedBy',
                      'loggedByName', 'createdAt', 'updatedAt', 'deletedAt', 'legacyId'],
  CgGuide:           ['id', 'kind', 'title', 'subtitle', 'body', 'url', 'note', 'featured', 'order', 'createdBy',
                      'createdAt', 'updatedAt', 'deletedAt', 'legacyId'],
  // Weekly discussion questions (Dec 30, 2026): one row per sermon date (sunday). Its own tab, so an older Code.gs still works.
  CgQuestions:       ['id', 'sunday', 'title', 'passage', 'preacher', 'body', 'emailedAt', 'createdBy', 'createdAt', 'updatedAt',
                      'deletedAt'],
  CgLegacyLeaders:   ['legacyId', 'name', 'groupId', 'groupName', 'teamRole', 'wasAdmin', 'note', 'importedAt'],
  // Journey Class (Dec 11, 2026; docs/journey-mini-spec.md). A term is a first-class record, so each cohort starts fresh
  // without cloning a sheet. demo = TRUE marks rows written by seedJourneyDemo(); purgeJourneyDemo() removes exactly those.
  JcTerms:      ['id', 'name', 'startDate', 'weeks', 'sessionsRequired', 'questionnaireDueWeek', 'classRoom',
                 'childcareRoom', 'status', 'demo', 'createdBy', 'createdAt', 'updatedAt'],
  JcWeeks:      ['id', 'termId', 'week', 'date', 'milestone', 'milestoneCore', 'milestoneOwner', 'teacherId', 'chapter',
                 'chapterTitle', 'announcements', 'demo', 'createdAt', 'updatedAt'],
  JcProspects:  ['id', 'name', 'phone', 'email', 'household', 'notes', 'firstSeen', 'source', 'externalId', 'status',
                 'statusBy', 'statusAt', 'claimedBy', 'claimedByName', 'claimedAt', 'studentId', 'demo', 'createdBy',
                 'createdAt', 'updatedAt', 'deletedAt'],
  JcStudents:   ['id', 'termId', 'prospectId', 'name', 'phone', 'email', 'household', 'pcProfile', 'source', 'externalId',
                 'questionnaireReceived', 'questionnaireDate', 'bgStatus', 'bgDate', 'interviewElderId',
                 'interviewLocation', 'interviewDate', 'interviewTime', 'joining', 'notes', 'demo', 'createdBy',
                 'createdAt', 'updatedAt', 'deletedAt'],
  JcChildren:   ['id', 'studentId', 'name', 'age', 'demo', 'createdAt', 'updatedAt', 'deletedAt'],
  JcAttendance: ['id', 'termId', 'week', 'personType', 'personId', 'present', 'markedBy', 'demo', 'createdAt', 'updatedAt'],
  JcChildcare:  ['id', 'termId', 'week', 'room', 'volunteer1', 'volunteer2', 'volunteer3', 'confirmed', 'notes', 'demo',
                 'createdAt', 'updatedAt'],
  JcVolunteers: ['id', 'name', 'phone', 'email', 'bgStatus', 'bgDate', 'demo', 'createdAt', 'updatedAt', 'deletedAt'],
  // Shepherding (Dec 18, 2026; docs/shepherding-handoff.md). Elder-only. demo = TRUE marks rows written by
  // seedShepherdingDemo() (and rows elders add about demo families); purgeShepherdingDemo() removes exactly those.
  // Names for demo claims live in the *Name columns (no real person is attached to demo data); real rows use the *Id columns.
  ShFamilies:   ['id', 'name', 'group', 'order', 'primaryPersonId', 'source', 'externalId', 'demo', 'createdAt', 'updatedAt',
                 'deletedAt'],
  ShPeople:     ['id', 'familyId', 'name', 'isChild', 'phone', 'email', 'order', 'source', 'externalId', 'demo', 'createdAt',
                 'updatedAt', 'deletedAt'],
  ShCare:       ['id', 'familyId', 'cycleKey', 'status', 'elderId', 'elderName', 'claimedAt', 'lastReached', 'prevReached',
                 'lastReachedById', 'lastReachedByName', 'followup', 'followupNote', 'followupById', 'followupByName',
                 'followupAt', 'resolvedById', 'resolvedAt', 'demo', 'createdAt', 'updatedAt', 'updatedById'],
  ShWeeks:      ['id', 'weekKey', 'familyIds', 'carriedIds', 'demo', 'createdAt'],
  ShPrayer:     ['id', 'familyId', 'personId', 'text', 'byId', 'byName', 'status', 'externalId', 'demo', 'createdAt', 'updatedAt',
                 'deletedAt'],
  ShNotes:      ['id', 'familyId', 'personId', 'text', 'kind', 'byId', 'byName', 'toPC', 'status', 'externalId', 'demo',
                 'createdAt', 'updatedAt', 'deletedAt'],
  ShRecentPrayer: ['id', 'familyId', 'name', 'date', 'text', 'externalId', 'demo', 'createdAt', 'deletedAt'],
  ShCandidates: ['id', 'name', 'since', 'household', 'phone', 'email', 'externalId', 'source', 'demo', 'createdAt', 'updatedAt',
                 'deletedAt'],
  ShInvites:    ['id', 'candidateId', 'status', 'byId', 'byName', 'demo', 'updatedAt'],
  // The audit trail: one row per Shepherding read or write (kind read | write). actorId + time + ids only, never note or
  // prayer text. Never purged, never returned by any action.
  ShAudit:      ['id', 'at', 'actorId', 'kind', 'action', 'targetId', 'detail'],
  // Preaching Calendar (Dec 19, 2026). Read-only in the app: every row is a copy made by syncPreachingCalendar
  // (source "preaching_sheet"; externalId = "YYYY-MM-DD#n", n = 0 for the first row of a date). Nothing in the hub writes it.
  PreachingCalendar: ['id', 'date', 'passage', 'series', 'preacher', 'notes', 'source', 'externalId', 'createdAt', 'updatedAt',
                      'deletedAt']
};
// Events.source: "" = added in the hub (manual), "planningcenter" = copied by syncPlanningCenter (read-only in the hub).
// Events.externalId: the Planning Center event instance id for synced rows, "" for manual rows.

/**
 * Tabs added after Step 2: created with headers on first use (ensureTab_), so a live 7-tab Sheet needs no initHub re-run.
 * (Community Groups tabs are also created by setupCommunityGroups(), which Cristian runs once from the editor.)
 */
var LAZY_TABS = { DesignRequests: true, Events: true, CgGroups: true, CgMembers: true, CgHouseholds: true,
  CgHouseholdPeople: true, CgPlacements: true, CgGuests: true, CgGuide: true, CgQuestions: true, CgLegacyLeaders: true,
  JcTerms: true, JcWeeks: true, JcProspects: true, JcStudents: true, JcChildren: true, JcAttendance: true,
  JcChildcare: true, JcVolunteers: true, ShFamilies: true, ShPeople: true, ShCare: true, ShWeeks: true, ShPrayer: true,
  ShNotes: true, ShRecentPrayer: true, ShCandidates: true, ShInvites: true, ShAudit: true, PreachingCalendar: true };

/**
 * Per-column cell caps for safeCell_ (default 2000). Only Community Groups guide pages need more: a guide page body is
 * a long reading (old lesson text). Every other column keeps the 2000-character cap exactly as before.
 */
var CELL_MAX = { CgGuide: { body: 20000 }, CgQuestions: { body: 20000 } };

/**
 * Role allowlist (spec Part 4; Elder role merge, Dec 10 2026). Empty roles = Projects-only team member
 * (once invited to a project). At Trinity elders and pastors are one office: "elder" is the top role.
 */
var ROLES = ['elder', 'group_leader', 'design', 'calendar'];

/**
 * Stored role names read as another role (normalize on read). Rows written before the merge may still hold
 * "pastor"; parseRoles_ turns it into "elder", and savePerson writes back only normalized roles.
 * Never accepted from a client: validateRoles_ checks ROLES only.
 */
var LEGACY_ROLE_ALIASES = { pastor: 'elder' };

/* Part 4 area permissions (docs/part4-mini-spec.md). */
var ADMIN_ROLE = 'elder';                                 // People and roles admin; last-elder guard
var PROJECT_SEE_ALL_ROLES = ['elder'];                    // always get Projects/Updates
var DESIGN_AREA_ROLES = ['elder', 'design'];              // see + submit design requests
var DESIGN_STATUS_ROLES = ['elder', 'design'];            // take / assign / change status
var DESIGN_EDIT_ROLES = ['elder'];                        // edit any request (plus its requester and assignee)
var DESIGN_DELETE_ROLES = ['elder'];                      // delete any request (plus its requester)
var DESIGN_STATUSES = ['open', 'taken', 'done'];
var CALENDAR_AREA_ROLES = ['elder', 'calendar'];          // see the calendar
var CALENDAR_EDIT_ROLES = ['elder', 'calendar'];          // add / edit / delete events
var EVENTS_PAST_DAYS = 7;                                 // listEvents default window: today − 7 …
var EVENTS_AHEAD_DAYS = 62;                               // … through today + 62
var EVENTS_RANGE_MAX_DAYS = 366;                          // longest from/to window a client may ask for
var TITLE_MAX = 200;
var TEXT_MAX = 2000;                                      // details / notes (safeCell_ default cap)
var LINKS_MAX = 2000;
var LINKS_MAX_LINES = 20;
var LINK_MAX = 500;
var LOCATION_MAX = 200;

/* Planning Center feed (Dec 10, 2026). The token lives ONLY in Script Properties (PC_APP_ID, PC_SECRET), never in code. */
var PC_CALENDAR_ID = '121340';  // Trinity's one Planning Center calendar (kept for reference; sync queries top-level event_instances)
var PC_API_BASE = 'https://api.planningcenteronline.com/calendar/v2';
var PC_SOURCE = 'planningcenter';   // Events.source for synced rows
var PC_SYNC_PAST_DAYS = 7;          // sync window: today − 7 days …
var PC_SYNC_AHEAD_DAYS = 180;       // … through today + 180 days (Settings.timezone)
var PC_PER_PAGE = 100;
var PC_MAX_PAGES = 50;              // safety stop for links.next (5,000 instances)
var PC_READONLY_MESSAGE = 'Planning Center events are edited in Planning Center.';

/**
 * Areas and which roles see each tile (spec Part 4) — the one server config object.
 * invite: true = Projects/Updates, shown only when hasProjectAccess_(person) (elder, or invited to a project).
 * state: 'built' | 'soon'. "updates" is the Updates tab, not a Home tile (the client draws no tile for it).
 */
var AREAS = [
  { key: 'projects',         title: 'Projects',         roles: PROJECT_SEE_ALL_ROLES, invite: true, state: 'built' },
  { key: 'updates',          title: 'Updates',          roles: PROJECT_SEE_ALL_ROLES, invite: true, state: 'built' },
  { key: 'shepherding',      title: 'Shepherding',      roles: ['elder'],                 state: 'built' },
  { key: 'community_groups', title: 'Community Groups', roles: ['elder', 'group_leader'], state: 'built' },
  { key: 'design_requests',  title: 'Design requests',  roles: DESIGN_AREA_ROLES,         state: 'built' },
  { key: 'calendar',         title: 'Calendar',         roles: CALENDAR_AREA_ROLES,       state: 'built' },
  { key: 'journey_class',    title: 'Journey Class',    roles: ['elder'],                 state: 'built' },
  { key: 'preaching',        title: 'Preaching',        roles: ['elder'],                 state: 'built' }   // = PREACHING_AREA_ROLES
];

/** Action allowlist. Only requestCode and verifyCode run without a token; every other action calls authenticate(). */
var ACTIONS = {
  // Step 1
  requestCode:       function (p) { return requestCode_(p); },
  verifyCode:        function (p) { return verifyCode_(p); },
  me:                function (p) { return me_(p); },
  signOut:           function (p) { return signOut_(p); },
  // Step 2
  getHome:           function (p) { return getHome_(p); },
  updatePreferences: function (p) { return updatePreferences_(p); },
  listPeopleAdmin:   function (p) { return listPeopleAdmin_(p); },   // elder only
  savePerson:        function (p) { return savePerson_(p); },        // elder only
  deactivatePerson:  function (p) { return deactivatePerson_(p); },  // elder only
  revokeDevice:      function (p) { return revokeDevice_(p); },      // own devices; elders: anyone's
  listMyDevices:     function (p) { return listMyDevices_(p); },     // the caller's own signed-in devices
  // Part 4 (pulled forward): Design requests + Calendar
  listDesignRequests:  function (p) { return listDesignRequests_(p); },   // elder, design
  saveDesignRequest:   function (p) { return saveDesignRequest_(p); },    // elder, design (edit: requester, assignee, elder)
  updateDesignStatus:  function (p) { return updateDesignStatus_(p); },   // elder, design; status/assigneeId only
  deleteDesignRequest: function (p) { return deleteDesignRequest_(p); },  // requester or elder
  listEvents:          function (p) { return listEvents_(p); },           // elder, calendar
  saveEvent:           function (p) { return saveEvent_(p); },            // elder, calendar
  deleteEvent:         function (p) { return deleteEvent_(p); },          // elder, calendar
  // Step 3: Projects, tasks, Updates (every call: authenticate → explicit project permission check)
  listDirectory:       function (p) { return listDirectory_(p); },        // anyone with Projects access
  listProjects:        function (p) { return listProjects_(p); },         // anyone with Projects access (scoped)
  getProject:          function (p) { return getProject_(p); },           // visible projects only
  saveProject:         function (p) { return saveProject_(p); },          // create: elders; edit: owner or elder
  saveTask:            function (p) { return saveTask_(p); },             // owner/elder; assignees: own subtasks only
  updateTaskStatus:    function (p) { return updateTaskStatus_(p); },     // assignee, owner or elder; status only
  deleteTask:          function (p) { return deleteTask_(p); },           // owner or elder (soft delete, cascades)
  getUpdates:          function (p) { return getUpdates_(p); },           // project/task Log rows of visible projects
  // Part 2: Community Groups (elder, group_leader; every call: authenticate → area role → group membership / elder).
  // No lesson or quiz actions exist, by design (Cristian, Dec 10 2026): guide pages are read-only reading.
  cgOverview:          function (p) { return cgOverview_(p); },           // my groups (+ all groups for elders)
  cgGetGroup:          function (p) { return cgGetGroup_(p); },           // members of that group, or elders
  cgListHouseholds:    function (p) { return cgListHouseholds_(p); },     // people picker (no contact details)
  cgPlace:             function (p) { return cgPlace_(p); },              // add a family/person to a group
  cgUpdatePlacement:   function (p) { return cgUpdatePlacement_(p); },    // status, or remove (soft)
  cgSaveGuest:         function (p) { return cgSaveGuest_(p); },          // log / edit a new guest
  cgDeleteGuest:       function (p) { return cgDeleteGuest_(p); },        // soft delete
  cgSaveGroup:         function (p) { return cgSaveGroup_(p); },          // create: elders; edit: elders or the group's leader
  cgArchiveGroup:      function (p) { return cgArchiveGroup_(p); },       // elders: remove (archive) / restore
  cgSaveMember:        function (p) { return cgSaveMember_(p); },         // elders: explicit group assignment
  cgRemoveMember:      function (p) { return cgRemoveMember_(p); },       // elders (soft)
  cgLinkHouseholdPerson: function (p) { return cgLinkHouseholdPerson_(p); }, // elders: link a church-list person to a hub account
  cgSetFamilyRole:     function (p) { return cgSetFamilyRole_(p); },      // elders, or a group's leader (never leader seats): role from the family list
  cgListGuide:         function (p) { return cgListGuide_(p); },          // guide pages + materials (read-only)
  cgSaveGuide:         function (p) { return cgSaveGuide_(p); },          // elders
  cgDeleteGuide:       function (p) { return cgDeleteGuide_(p); },        // elders (soft)
  cgSaveQuestions:     function (p) { return cgSaveQuestions_(p); },      // elders: post / edit a week's discussion questions (first post may email)
  cgDeleteQuestions:   function (p) { return cgDeleteQuestions_(p); },    // elders (soft)
  cgAdmin:             function (p) { return cgAdmin_(p); },              // elders: groups, assignments, guests
  // Journey Class (Dec 11, 2026). Every call: authenticate → JC_AREA_ROLES → the capability in JC_CAPS (all elder today).
  journeyGet:          function (p) { return journeyGet_(p); },           // the whole term bundle (+ prospects)
  jcSaveTerm:          function (p) { return jcSaveTerm_(p); },           // terms: add / edit / archive
  jcSaveWeek:          function (p) { return jcSaveWeek_(p); },           // schedule: one week
  jcSaveProspect:      function (p) { return jcSaveProspect_(p); },       // invite: add / edit a prospect
  jcClaimProspect:     function (p) { return jcClaimProspect_(p); },      // invite: claim / unclaim / assign
  jcSetProspectStatus: function (p) { return jcSetProspectStatus_(p); },  // invite: status marker (committed → student)
  jcSaveStudent:       function (p) { return jcSaveStudent_(p); },        // students: add / edit
  jcSaveInterview:     function (p) { return jcSaveInterview_(p); },      // interviews: membership pipeline fields
  jcSaveChild:         function (p) { return jcSaveChild_(p); },          // students: a student's child (childcare)
  jcSaveVolunteer:     function (p) { return jcSaveVolunteer_(p); },      // childcare: volunteer + background check
  jcDelete:            function (p) { return jcDelete_(p); },             // soft delete (prospect, student, child, volunteer)
  jcSetAttendance:     function (p) { return jcSetAttendance_(p); },      // attendance: one tap (student or child)
  jcSaveChildcare:     function (p) { return jcSaveChildcare_(p); },      // childcare: one week's room / volunteers
  // Shepherding (Dec 18, 2026). Every call: authenticate → SH_AREA_ROLES → the capability in SH_CAPS (all elder) →
  // an ShAudit row (read or write) before anything is returned or changed.
  shepherdingGet:      function (p) { return shepherdingGet_(p); },       // the whole bundle (families, week list, prayer, Journey Class tab)
  shSetCare:           function (p) { return shSetCare_(p); },            // claim / release / reached / undo / flag / resolve
  shSaveNote:          function (p) { return shSaveNote_(p); },           // quick note (optionally queued for Elder Notes)
  shSavePrayer:        function (p) { return shSavePrayer_(p); },         // prayer request for the prayer team
  shSetInvite:         function (p) { return shSetInvite_(p); },          // Journey Class tab: invitation marker
  // Preaching Calendar (Dec 19, 2026). Elders only; read-only (the calendar is edited in the owner's Google Sheet).
  getPreaching:        function (p) { return getPreaching_(p); }          // next sermon + this year's list
};

/* Test hooks. TEST_MODE routes email into sentEmails[] instead of MailApp. */
var TEST_MODE = false;
var sentEmails = [];
var TEST_CLOCK_OFFSET_MS = 0;
/* Planning Center test seam: in TEST_MODE fetchJson_ serves these pages and pcCredentials_ returns TEST_PC_CREDS
   (fake placeholders set by runTests, or null for "not configured"). No network call ever happens in TEST_MODE. */
var TEST_PC_PAGES = [];
var TEST_PC_CREDS = null;
var TEST_PC_FETCHES = [];
/* Step 3 test seam: in TEST_MODE mailQuota_() returns this instead of MailApp.getRemainingDailyQuota(). */
var TEST_MAIL_QUOTA = 1500;
/* Security batch 1 test seams.
   TEST_CACHE_: in TEST_MODE the sign-in rate-limit cache is this in-memory map (never the live CacheService).
   TEST_CREATED_: {tab: {id: true}} for every row appended while TEST_MODE is on; cleanupTestData_ deletes exactly these.
   TEST_ALLOW_RESERVED_: runTests sets it so its own __test__ names pass the reserved-name check in the save actions. */
var TEST_CACHE_ = {};
var TEST_CREATED_ = null;
var TEST_REGISTRY_DIRTY_ = false;
var TEST_ALLOW_RESERVED_ = false;
/* TEST_MODE only: called between authenticate's lock-free device check and its locked daily touch (race test for L2). */
var TEST_AUTH_BEFORE_TOUCH_ = null;
/* Journey Class Planning Center seam: in TEST_MODE jcPcSettings_() returns this instead of the Script Properties
   ({enabled, registrationId, termId, memberValues}); null = switched off. */
var TEST_JC_PC = null;
/* Preaching Calendar seams (runTests only; no spreadsheet is ever opened in TEST_MODE). TEST_PREACHING_ID stands in for the
   PREACHING_SHEET_ID property ('' = unset); TEST_PREACHING_SOURCE = {tz, tabs: [{name: '2031', values: [[A..E], ...]}]}. */
var TEST_PREACHING_ID = '';
var TEST_PREACHING_SOURCE = null;

/* ------------------------------------------------------------------ */
/* Setup                                                                */
/* ------------------------------------------------------------------ */

/**
 * Convenience wrapper so initHub can be run from the editor's Run button
 * (the Run button cannot pass arguments). Edit the two placeholders, run once,
 * then put the placeholders back before sharing the file anywhere.
 */
function setupHub() {
  initHub('YOUR NAME', 'you@your-workspace-domain.org');
}

/**
 * Creates every tab in TABS with exact headers (frozen row 1, plain text), seeds Settings,
 * generates AUTH_SALT if absent, and seeds one active elder row. Safe to re-run.
 * (An existing Sheet does not need this re-run: DesignRequests/Events and the Community Groups tabs are created on first
 * use, and setupCommunityGroups() creates the Community Groups tabs on their own.)
 */
function initHub(name, email) {
  var cleanName = String(name == null ? '' : name).trim();
  var normEmail = normEmail_(email);
  if (!cleanName) throw new Error('initHub: name is required.');
  if (!isEmail_(normEmail)) throw new Error('initHub: a valid email is required.');
  if (cleanName === 'YOUR NAME' || normEmail === 'you@your-workspace-domain.org') {
    throw new Error('initHub: replace the placeholders in setupHub() with your real name and email first.');
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) throw new Error('initHub: busy, try again.');
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    Object.keys(TABS).forEach(function (tabName) { setupTab_(ss, tabName); });

    // Remove the default empty "Sheet1" if present.
    var def = ss.getSheetByName('Sheet1');
    if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);

    // Settings (never overwrite an existing value).
    var settings = readTable_('Settings');
    var have = {};
    settings.rows.forEach(function (r) { have[r.key] = true; });
    [['timezone', 'America/New_York'], ['app_url', ''], ['app_name', DEFAULT_APP_NAME]].forEach(function (kv) {
      if (!have[kv[0]]) appendRow_('Settings', { key: kv[0], value: kv[1] });
    });

    // AUTH_SALT (32 bytes) in Script Properties, generated once.
    var props = PropertiesService.getScriptProperties();
    if (!props.getProperty('AUTH_SALT')) {
      props.setProperty('AUTH_SALT', randomB64_());
    }

    // Seed elder row (idempotent on email).
    var people = readTable_('People');
    var found = null;
    people.rows.forEach(function (r) { if (normEmail_(r.email) === normEmail) found = r; });
    var now = isoNow_();
    if (!found) {
      appendRow_('People', {
        id: Utilities.getUuid(), name: cleanName, email: normEmail, roles: ADMIN_ROLE,
        active: true, assignmentEmails: true, createdAt: now, updatedAt: now
      });
      Logger.log('initHub: seeded elder row.');
    } else {
      Logger.log('initHub: a People row with that email already exists; left unchanged.');
    }
    Logger.log('initHub: done. Tabs ready, Settings seeded, AUTH_SALT present.');
    return 'ok';
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

/**
 * Creates (or verifies) one tab: exact headers in bold, frozen row 1, plain text (@) data columns.
 * Throws if the tab exists with different headers. Call with the script lock held.
 */
function setupTab_(ss, tabName) {
  var headers = TABS[tabName];
  var sheet = ss.getSheetByName(tabName) || ss.insertSheet(tabName);
  if (sheet.getMaxColumns() < headers.length) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), headers.length - sheet.getMaxColumns());
  }
  // Plain text (@) for every data column so IDs, dates and booleans never get coerced.
  sheet.getRange(1, 1, sheet.getMaxRows(), headers.length).setNumberFormat('@');
  var width = Math.max(headers.length, sheet.getLastColumn());
  var existing = sheet.getRange(1, 1, 1, width).getValues()[0].map(function (v) { return v === null ? '' : String(v); });
  var have = 0;                                     // leading non-blank header cells
  while (have < existing.length && existing[have] !== '') have++;
  var n = Math.min(have, headers.length);
  var ok = existing.slice(0, n).join('|') === headers.slice(0, n).join('|') &&
    (have >= headers.length || existing.slice(have).every(function (v) { return v === ''; }));
  if (!ok) throw new Error('Tab "' + tabName + '" has unexpected headers: ' + existing.slice(0, have).join(', '));
  if (have < headers.length) {
    // Empty tab → every header. Older tab (e.g. Events before source/externalId) → only the missing trailing headers;
    // existing rows read "" in the new columns (Events: "" source = manual).
    sheet.getRange(1, have + 1, 1, headers.length - have).setValues([headers.slice(have)]).setFontWeight('bold');
    if (have > 0) console.log('setupTab_: added columns to ' + tabName + ': ' + headers.slice(have).join(', '));
  }
  sheet.setFrozenRows(1);
  return sheet;
}

/** Lock-free check: row 1 starts with exactly TABS[name] (anything to the right is ignored, as before). */
function tabHeadersOk_(sheet, name) {
  var headers = TABS[name];
  if (sheet.getLastColumn() < headers.length) return false;
  return sheet.getRange(1, 1, 1, headers.length).getValues()[0].join('|') === headers.join('|');
}

/**
 * Makes sure a lazily-added tab (DesignRequests, Events) exists with all of its headers: creates it on first use, and
 * appends missing trailing headers to an older copy (Events gained source + externalId for the Planning Center feed),
 * so the live Sheet never needs initHub re-run. Lock-free when the tab is already complete (checked once per execution).
 * Call OUTSIDE any held lock. Returns false only if the lock was busy.
 */
var ensuredTabs_ = {};
function ensureTab_(name) {
  if (ensuredTabs_[name]) return true;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var existing = ss.getSheetByName(name);
  if (existing && tabHeadersOk_(existing, name)) { ensuredTabs_[name] = true; return true; }
  var lock = scriptLock_(LOCK_WAIT_MS);
  if (!lock) return false;
  try {
    var sheet = ss.getSheetByName(name);
    if (!sheet || !tabHeadersOk_(sheet, name)) {
      setupTab_(ss, name);
      if (!sheet) console.log('ensureTab_: created tab ' + name);
    }
    ensuredTabs_[name] = true;
  } finally {
    try { flush_(); } finally { lock.releaseLock(); }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* HTTP entry points                                                    */
/* ------------------------------------------------------------------ */

function doPost(e) {
  try {
    var raw = (e && e.postData && typeof e.postData.contents === 'string') ? e.postData.contents : '';
    if (raw.length > MAX_PAYLOAD_BYTES || Utilities.newBlob(raw).getBytes().length > MAX_PAYLOAD_BYTES) {
      return json_(fail_('validation-error', 'Request is too large.'));
    }
    var payload;
    try { payload = JSON.parse(raw); } catch (parseErr) {
      return json_(fail_('validation-error', 'Request was not valid JSON.'));
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return json_(fail_('validation-error', 'Request must be a JSON object.'));
    }
    var action = payload.action;
    if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(ACTIONS, action)) {
      return json_(fail_('validation-error', 'Unknown action.'));
    }
    return json_(ACTIONS[action](payload));
  } catch (err) {
    console.error('doPost error: ' + (err && err.stack ? err.stack : err));
    return json_(fail_('server-error', 'Something went wrong. Please try again.'));
  }
}

/** Health check only; never returns data. */
function doGet() {
  return json_({ ok: true, service: 'trinity-hub-api' });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function fail_(error, message, extra) {
  var out = { ok: false, error: error };
  if (message) out.message = message;
  if (extra) Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
  return out;
}

/* ------------------------------------------------------------------ */
/* Actions                                                              */
/* ------------------------------------------------------------------ */

/**
 * requestCode {email} → always the same generic reply unless rate-limited/busy/invalid format.
 * Security batch 1: a Codes row is written ONLY for an active person's email. Unknown (or inactive) emails are
 * rate-limited from a bounded CacheService record instead (rcRecordGet_), with the same checks in the same order and
 * the same replies, so the answer still never says whether an email is on the list. Limits per email: 60-second
 * cooldown, 3 per hour, 10 per 24 hours. Global: at most CODE_GLOBAL_MAX codes in any 10 minutes across all emails.
 */
function requestCode_(p) {
  var email = normEmail_(p.email);
  if (!isEmail_(email)) return fail_('validation-error', 'Please enter a valid email address.');

  var emailHash = hmac_('email:' + email);
  var toSend = null;

  var result = withLock_(function () {
    var nowMs = nowMs_();
    var nowIso = new Date(nowMs).toISOString();
    var codes = readTable_('Codes');
    var person = findActivePersonByEmail_(email);
    var cache = rcCache_();
    var mine = codes.rows.filter(function (r) { return r.emailHash === emailHash; });
    var rec = person ? null : rcRecordGet_(cache, emailHash, nowMs);

    // Per-email limits, from Codes rows (known email) or the cache record (unknown email). Both inside the lock.
    var times = person ? mine.map(function (r) { return parseMs_(r.createdAt); }) : rec.t;
    var limited = codeRateLimit_(times, nowMs);
    if (limited) return limited;

    // Global cap (identical for known and unknown emails): Codes rows + unknown-email requests in the last 10 minutes.
    var globalTimes = codes.rows.map(function (r) { return parseMs_(r.createdAt); }).concat(rcGlobalGet_(cache, nowMs));
    var inWindow = globalTimes.filter(function (t) { return t && t <= nowMs && nowMs - t < CODE_GLOBAL_WINDOW_MS; });
    if (inWindow.length >= CODE_GLOBAL_MAX) {
      var first = Math.min.apply(null, inWindow);
      return fail_('rate-limited', 'Sign-in is very busy right now. Please try again in a few minutes.',
        { retryAfterSec: Math.max(60, Math.ceil((first + CODE_GLOBAL_WINDOW_MS - nowMs) / 1000)) });
    }

    var code = generateCode_();
    if (person) {
      // Max 1 active code per email: invalidate any prior unused code.
      mine.forEach(function (r) {
        if (!r.usedAt) updateRow_(codes, r, { usedAt: nowIso });
      });
      var salt = randomHex_(); // hex so it never starts with a formula character
      appendRow_('Codes', {
        id: Utilities.getUuid(),
        emailHash: emailHash,
        codeHash: codeHash_(emailHash, salt, code),
        salt: salt,
        createdAt: nowIso,
        expiresAt: new Date(nowMs + CODE_TTL_MS).toISOString(),
        tries: 0,
        usedAt: ''
      });
      toSend = code;
    } else {
      // Unknown email: no Codes row and no email. The cache record stands in for the row, so the rate limit and
      // verifyCode's tries / expiry answers match a known email's exactly. The generated code is thrown away.
      rec.t.push(nowMs);
      rec.c = { c: nowMs, x: nowMs + CODE_TTL_MS, n: 0, u: 0 };
      rcRecordPut_(cache, emailHash, rec);
      rcGlobalAdd_(cache, nowMs);
    }
    pruneCodes_(nowMs);
    return { ok: true, message: GENERIC_CODE_MESSAGE };
  });

  // Send outside the lock so mail latency never holds it.
  if (result.ok && toSend) {
    var appName = appName_();
    try {
      sendEmail_(email, 'Your ' + appName + ' code',
        'Your ' + appName + ' code: ' + toSend + '\n\n' +
        'It works for 10 minutes.\n\n' +
        'If you didn\'t ask for this, you can ignore it.');
    } catch (mailErr) {
      console.error('requestCode: email send failed: ' + mailErr);
    }
  }
  return result;
}

/** verifyCode {email, code, label?} → {token, me, areas} on success. */
function verifyCode_(p) {
  var email = normEmail_(p.email);
  var code = String(p.code == null ? '' : p.code).trim();
  if (!isEmail_(email)) return fail_('validation-error', 'Please enter a valid email address.');
  if (!/^\d{6}$/.test(code)) return fail_('invalid-code', 'Enter the 6-digit code from your email.');
  var label = sanitizeLabel_(p.label);
  var emailHash = hmac_('email:' + email);

  var notice = null;
  var result = withLock_(function () {
    var nowMs = nowMs_();
    var nowIso = new Date(nowMs).toISOString();
    var codes = readTable_('Codes');
    // Only codes from the last hour count (rows are now kept 24 h for the daily cap; before, they were pruned at 1 h).
    var latest = null;
    codes.rows.forEach(function (r) {
      if (r.emailHash !== emailHash) return;
      var created = parseMs_(r.createdAt);
      if (!created || nowMs - created >= CODE_HOUR_MS) return;
      if (!latest || created >= parseMs_(latest.createdAt)) latest = r;
    });

    // One "code record" for both paths: a Codes row (known email), or the cache stand-in for an unknown email, which
    // walks through exactly the same tries / expiry / used states and simply never matches.
    var rec = null;
    if (latest) {
      rec = {
        tries: toInt_(latest.tries), used: !!latest.usedAt, expiresMs: parseMs_(latest.expiresAt),
        matches: function () { return safeEqual_(codeHash_(emailHash, latest.salt, code), latest.codeHash); },
        save: function (tries, used) {
          var patch = { tries: tries };
          if (used) patch.usedAt = nowIso;
          updateRow_(codes, latest, patch);
        }
      };
    } else {
      var cache = rcCache_();
      var crec = rcRecordGet_(cache, emailHash, nowMs);
      var pc = crec.c;
      if (pc && nowMs - pc.c < CODE_HOUR_MS) {
        rec = {
          tries: toInt_(pc.n), used: !!pc.u, expiresMs: pc.x,
          matches: function () { codeHash_(emailHash, 'none', code); return false; },   // same HMAC work, never a match
          save: function (tries, used) {
            pc.n = tries;
            if (used) pc.u = nowMs;
            rcRecordPut_(cache, emailHash, crec);
          }
        };
      }
    }

    if (!rec) return fail_('invalid-code', 'That code didn\'t match. Check your email and try again.');

    var tries = rec.tries;
    if (rec.used) {
      if (tries >= CODE_MAX_TRIES) return fail_('too-many-tries', 'Too many tries. Ask for a new code.');
      return fail_('code-expired', 'That code is no longer active. Ask for a new code.');
    }
    if (nowMs > rec.expiresMs) {
      rec.save(tries, true);
      pruneCodes_(nowMs);
      return fail_('code-expired', 'That code has expired. Ask for a new code.');
    }
    if (tries >= CODE_MAX_TRIES) {
      rec.save(tries, true);
      pruneCodes_(nowMs);
      return fail_('too-many-tries', 'Too many tries. Ask for a new code.');
    }

    tries += 1;
    if (!rec.matches()) {
      if (tries >= CODE_MAX_TRIES) {
        rec.save(tries, true);
        pruneCodes_(nowMs);
        return fail_('too-many-tries', 'Too many tries. Ask for a new code.');
      }
      rec.save(tries, false);
      return fail_('invalid-code', 'That code didn\'t match. Check your email and try again.',
        { triesLeft: CODE_MAX_TRIES - tries });
    }

    // Correct code: one use only.
    rec.save(tries, true);
    pruneCodes_(nowMs);

    var person = findActivePersonByEmail_(email);
    if (!person) {
      // Unknown or deactivated person: indistinguishable from a wrong code.
      return fail_('invalid-code', 'That code didn\'t match. Check your email and try again.');
    }

    var token = newToken_();
    var deviceId = Utilities.getUuid();
    var life = tokenLifetimes_(parseRoles_(person.roles));
    appendRow_('Devices', {
      id: deviceId,
      tokenHash: hmac_('tok:' + token),
      personId: person.id,
      label: label,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      expiresAt: new Date(nowMs + life.sliding).toISOString(),
      revoked: false
    });
    // Log the device id and label only (never the code, token or email).
    log_(person.id, 'auth.signin', 'device', deviceId, person.id, 'label=' + label);
    pruneDevices_(nowMs);
    notice = { to: normEmail_(person.email), name: person.name, label: label, atMs: nowMs };
    return { ok: true, token: token, me: publicMe_(person), areas: areasFor_(person) };
  });

  // New-device email, outside the lock. It never fails the sign-in.
  if (result.ok && notice) sendNewDeviceEmail_(notice);
  return result;
}

/**
 * "New sign-in" email: device label and time only (no code, token or link to act on). Skipped when the daily email
 * quota is below QUOTA_WARN_BELOW, the same guard as assignment emails, so sign-in codes keep their share.
 */
function sendNewDeviceEmail_(n) {
  try {
    if (!isEmail_(n.to)) return 'failed';
    var q = mailQuota_();
    if (q === null || q < QUOTA_WARN_BELOW) {
      console.log('New-device email skipped: daily email quota is low (' + q + ' left).');
      return 'paused';
    }
    var appName = appName_();
    var when = Utilities.formatDate(new Date(n.atMs), hubTimezone_(), 'EEE, MMM d, yyyy \'at\' h:mm a z');
    sendEmail_(n.to, 'New sign-in to ' + appName, [
      'Hi ' + (String(n.name || '').split(' ')[0] || 'there') + ',',
      '',
      'Your ' + appName + ' account was just signed in on a device.',
      '',
      'Device: ' + n.label,
      'When: ' + when,
      '',
      'If this was you, there is nothing to do.',
      'If it wasn\'t you, open ' + appName + ', go to Me › Your devices and sign that device out, then tell an elder.'
    ].join('\n'));
    return 'sent';
  } catch (e) {
    console.error('New-device email failed: ' + e);
    return 'failed';
  }
}

/** Per-email limits on a list of request times (ms): 60 s cooldown, 3 per hour, 10 per 24 h. Returns a fail or null. */
function codeRateLimit_(times, nowMs) {
  var day = times.filter(function (t) { return t && t <= nowMs && nowMs - t < DAY_MS; });
  var hour = day.filter(function (t) { return nowMs - t < CODE_HOUR_MS; });
  var newest = day.length ? Math.max.apply(null, day) : 0;
  if (newest && nowMs - newest < CODE_RESEND_COOLDOWN_MS) {
    return fail_('rate-limited', 'Please wait a minute before asking for another code.',
      { retryAfterSec: Math.ceil((CODE_RESEND_COOLDOWN_MS - (nowMs - newest)) / 1000) });
  }
  if (hour.length >= CODE_MAX_PER_HOUR) {
    return fail_('rate-limited', 'Too many codes requested. Please try again later.',
      { retryAfterSec: Math.max(60, Math.ceil((Math.min.apply(null, hour) + CODE_HOUR_MS - nowMs) / 1000)) });
  }
  if (day.length >= CODE_MAX_PER_DAY) {
    return fail_('rate-limited', 'Too many codes requested today. Please try again tomorrow.',
      { retryAfterSec: Math.max(60, Math.ceil((Math.min.apply(null, day) + DAY_MS - nowMs) / 1000)) });
  }
  return null;
}

/* ---- Sign-in rate-limit cache (unknown emails only). Bounded: one small record per email, one global list. ---- */

/** CacheService script cache; in TEST_MODE an in-memory map (runTests never touches the live counters). */
function rcCache_() {
  if (TEST_MODE) {
    return {
      get: function (k) { return Object.prototype.hasOwnProperty.call(TEST_CACHE_, k) ? TEST_CACHE_[k] : null; },
      put: function (k, v) { TEST_CACHE_[k] = v; }
    };
  }
  return CacheService.getScriptCache();
}

/**
 * Unknown email's record {t: [request times in the last 24 h], c: {c: created, x: expires, n: tries, u: usedAt} | null}.
 * Cache entries live at most 6 hours after the last request (CacheService limit), see docs/security-batch1-handoff.md.
 */
function rcRecordGet_(cache, emailHash, nowMs) {
  var rec = null;
  try { rec = JSON.parse(cache.get(RC_CACHE_PREFIX + 'e_' + emailHash) || 'null'); } catch (e) { rec = null; }
  if (!rec || typeof rec !== 'object' || !Array.isArray(rec.t)) rec = { t: [], c: null };
  rec.t = rec.t.filter(function (t) { return typeof t === 'number' && t <= nowMs && nowMs - t < DAY_MS; })
    .slice(-(CODE_MAX_PER_DAY + 2));
  if (!rec.c || typeof rec.c !== 'object') rec.c = null;
  return rec;
}

function rcRecordPut_(cache, emailHash, rec) {
  rec.t = rec.t.slice(-(CODE_MAX_PER_DAY + 2));
  cache.put(RC_CACHE_PREFIX + 'e_' + emailHash, JSON.stringify(rec), RC_CACHE_TTL_S);
}

/** Times of unknown-email code requests in the last 10 minutes (at most CODE_GLOBAL_MAX kept). */
function rcGlobalGet_(cache, nowMs) {
  var list = null;
  try { list = JSON.parse(cache.get(RC_CACHE_PREFIX + 'global') || 'null'); } catch (e) { list = null; }
  if (!Array.isArray(list)) return [];
  return list.filter(function (t) { return typeof t === 'number' && t <= nowMs && nowMs - t < CODE_GLOBAL_WINDOW_MS; });
}

function rcGlobalAdd_(cache, nowMs) {
  var list = rcGlobalGet_(cache, nowMs);
  list.push(nowMs);
  cache.put(RC_CACHE_PREFIX + 'global', JSON.stringify(list.slice(-CODE_GLOBAL_MAX)), RC_CACHE_TTL_S);
}

/** me {token} → {me, areas}. */
function me_(p) {
  var auth = authenticate(p.token);
  if (!auth) return fail_('signed-out', 'Please sign in again.');
  return { ok: true, me: publicMe_(auth.person), areas: areasFor_(auth.person) };
}

/** signOut {token} → revokes this device server-side. */
function signOut_(p) {
  var auth = authenticate(p.token);
  if (!auth) return fail_('signed-out', 'Please sign in again.');
  return withLock_(function () {
    var devices = readTable_('Devices');
    var row = null;
    devices.rows.forEach(function (r) { if (r.id === auth.device.id) row = r; });
    if (row) updateRow_(devices, row, { revoked: true });
    log_(auth.person.id, 'auth.signout', 'device', auth.device.id, auth.person.id, 'label=' + (row ? row.label : ''));
    return { ok: true };
  });
}

/* ------------------------------------------------------------------ */
/* Step 2 actions: Home, preferences, People and roles                 */
/* ------------------------------------------------------------------ */

/**
 * getHome {token} → {me, areas, thisWeek: {dueThisWeek, waiting}, topProject, device}.
 * Counts only the caller's own tasks/subtasks in active projects (spec Part 6 Home).
 */
function getHome_(p) {
  var auth = authenticate(p.token);
  if (!auth) return signedOut_();
  var meId = auth.person.id;
  var today = todayIn_(hubTimezone_());
  var limit = addDaysYmd_(today, 7);

  var projects = readTable_('Projects').rows;
  var tasks = liveTasks_();
  var taskById = {};
  tasks.forEach(function (t) { taskById[t.id] = t; });
  var activeById = {};
  projects.forEach(function (pr) { if (status_(pr.status) === 'active') activeById[pr.id] = pr; });

  var dueThisWeek = 0;
  var waiting = 0;
  var dueTasks = [];                                       // Step 3: the caller's due/overdue tasks for the card
  tasks.forEach(function (t) {
    if (t.assigneeId !== meId || !activeById[t.projectId]) return;
    var st = status_(t.status);
    if (st !== 'open' && st !== 'waiting') return;
    var parent = null;
    if (t.parentId) {
      parent = taskById[t.parentId];
      if (!parent) return; // parent missing or soft-deleted
    }
    if (st === 'waiting') waiting++;
    if (parent && status_(parent.status) === 'done') return; // subtasks of a done parent are not "due"
    var due = ymd_(t.dueDate);
    if (due && due <= limit) {                             // includes overdue
      dueThisWeek++;
      dueTasks.push({
        id: t.id, projectId: t.projectId, projectTitle: activeById[t.projectId].title, title: t.title,
        parentTitle: parent ? parent.title : '', dueDate: due, status: st, overdue: due < today
      });
    }
  });
  dueTasks.sort(function (a, b) {
    if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
    return String(a.title).toLowerCase() < String(b.title).toLowerCase() ? -1 : 1;
  });

  // Visible active projects: elders see all; everyone else owned or with a task/subtask of theirs.
  var seesAll = hasAnyRole_(auth.roles, PROJECT_SEE_ALL_ROLES);
  var involved = {};
  tasks.forEach(function (t) { if (t.assigneeId === meId) involved[t.projectId] = true; });
  var top = null;
  Object.keys(activeById).forEach(function (id) {
    var pr = activeById[id];
    if (!seesAll && pr.ownerId !== meId && !involved[pr.id]) return;
    if (!top) { top = pr; return; }
    var a = ymd_(pr.dueDate);
    var b = ymd_(top.dueDate);
    if (a && !b) { top = pr; return; }                     // earliest dueDate wins
    if (!a && b) return;
    if (a && b && a !== b) { if (a < b) top = pr; return; }
    if (parseMs_(pr.updatedAt) > parseMs_(top.updatedAt)) top = pr; // fallback: most recently updated
  });

  var topProject = null;
  if (top) {
    var total = 0;
    var done = 0;
    tasks.forEach(function (t) {
      if (t.projectId !== top.id || t.parentId) return;    // top-level, non-deleted only
      total++;
      if (status_(t.status) === 'done') done++;
    });
    topProject = {
      id: top.id,
      title: top.title,
      dueDate: ymd_(top.dueDate),
      done: done,
      total: total,
      progress: total === 0 ? 0 : done / total
    };
  }

  return {
    ok: true,
    me: publicMe_(auth.person),
    areas: areasFor_(auth.person, { projects: projects, tasks: tasks }),
    thisWeek: { dueThisWeek: dueThisWeek, waiting: waiting, today: today, tasks: dueTasks.slice(0, HOME_TASKS_MAX) },
    topProject: topProject,
    questions: hasAnyRole_(auth.roles, CG_AREA_ROLES) ? cgLatestQuestions_() : null,   // the Home tile's "New questions"
    device: publicDevice_(auth.device)
  };
}

/** updatePreferences {token, assignmentEmails: boolean} → {me}. Always the caller's own row; any id in the payload is ignored. */
function updatePreferences_(p) {
  var auth = authenticate(p.token);
  if (!auth) return signedOut_();
  if (typeof p.assignmentEmails !== 'boolean') {
    return fail_('validation-error', 'assignmentEmails must be true or false.');
  }
  var meId = auth.person.id;
  return withLock_(function () {
    var people = readTable_('People');
    var row = findById_(people.rows, meId);
    if (!row || !bool_(row.active)) return signedOut_();
    updateRow_(people, row, { assignmentEmails: p.assignmentEmails, updatedAt: isoNow_() });
    log_(meId, 'person.preferences', 'person', meId, meId, 'assignmentEmails=' + (p.assignmentEmails ? 'on' : 'off'));
    return { ok: true, me: publicMe_(row) };
  });
}

/** listPeopleAdmin {token} (elder only) → {people, emailQuota, roles, roleAreas}. */
function listPeopleAdmin_(p) {
  var g = requireElder_(p);
  if (g.error) return g.error;
  var devices = readTable_('Devices').rows;
  var people = readTable_('People').rows.map(function (r) {
    return adminPerson_(r, devices, g.auth.device.id);
  });
  people.sort(function (a, b) {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0;
  });
  return { ok: true, people: people, emailQuota: emailQuota_(), roles: ROLES.slice(), roleAreas: roleAreas_() };
}

/**
 * Name + email checks shared by every path that writes a People row: cleanName_, normEmail_, isEmail_ and the __test__
 * reservation, in the same order and with the same replies savePerson always had. → {name, email} or {error}.
 */
function personIdentity_(nameIn, emailIn) {
  var name = cleanName_(nameIn);
  if (!name) return { error: fail_('validation-error', 'Please enter a name.', { field: 'name' }) };
  var email = normEmail_(emailIn);
  if (!isEmail_(email)) return { error: fail_('validation-error', 'Please enter a valid email address.', { field: 'email' }) };
  if (reservedTestText_(name)) return { error: reservedFail_('name') };
  if (reservedTestText_(email)) return { error: reservedFail_('email') };
  return { name: name, email: email };
}

/** True when any People row (active or not) other than exceptId already uses email. */
function emailTaken_(rows, email, exceptId) {
  return rows.some(function (r) { return r.id !== exceptId && normEmail_(r.email) === email; });
}

function emailClashFail_() {
  return fail_('validation-error', 'Someone already uses that email.', { field: 'email' });
}

/**
 * The account-create path of savePerson, also used by cgSetFamilyRole. Call inside the lock with the People table read
 * in that lock. ident = personIdentity_ result; roles = validated array. Uniqueness is checked across ALL rows, active
 * and inactive. Logs person.add (roles only, never a name or email); via = "cg" adds "; via=cg".
 * → {id, row} or {error}. The stored row is also pushed onto people.rows.
 */
function createPerson_(actorId, people, ident, roles, active, via) {
  if (emailTaken_(people.rows, ident.email, '')) return { error: emailClashFail_() };
  var now = isoNow_();
  var id = Utilities.getUuid();
  var obj = { id: id, name: ident.name, email: ident.email, roles: roles.join(','), active: active,
    assignmentEmails: true, createdAt: now, updatedAt: now };
  var rowNum = appendRow_('People', obj);
  var row = asStored_('People', obj, rowNum);
  people.rows.push(row);
  log_(actorId, 'person.add', 'person', id, id, 'roles=' + (roles.join(',') || 'none') + (via ? '; via=' + via : ''));
  return { id: id, row: row };
}

/**
 * savePerson {token, id?, name, email, roles[], active?} (elder only) → {person, revokedDevices}.
 * No id = add. Email is unique across ALL People rows. Editing an email invalidates the person's
 * pending codes and revokes their other devices. Last-elder guard applies. Roles are always written back
 * normalized (a stored legacy "pastor" becomes "elder" the first time the row is saved); "pastor" in the
 * payload is refused as an unknown role.
 */
function savePerson_(p) {
  var g = requireElder_(p);
  if (g.error) return g.error;
  var actor = g.auth;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && typeof p.id !== 'string') return fail_('validation-error', 'Unknown person.');
  var ident = personIdentity_(p.name, p.email);
  if (ident.error) return ident.error;
  var name = ident.name;
  var email = ident.email;
  var roles = validateRoles_(p.roles);
  if (!roles) return fail_('validation-error', 'Roles must come from: ' + ROLES.join(', ') + '.', { field: 'roles' });
  if (p.active !== undefined && typeof p.active !== 'boolean') {
    return fail_('validation-error', 'active must be true or false.');
  }

  return withLock_(function () {
    var people = readTable_('People');
    var row = null;
    if (!isNew) {
      row = findById_(people.rows, p.id);
      if (!row) return fail_('not-found', 'That person was not found.');
    }
    if (isNew) {
      var made = createPerson_(actor.person.id, people, ident, roles, p.active === undefined ? true : p.active, '');
      if (made.error) return made.error;
      var fresh = findById_(readTable_('People').rows, made.id);
      return { ok: true, person: adminPerson_(fresh, [], actor.device.id), revokedDevices: 0 };
    }
    if (emailTaken_(people.rows, email, row.id)) return emailClashFail_();

    var now = isoNow_();

    var oldRoles = parseRoles_(row.roles);
    var wasActive = bool_(row.active);
    var willBeActive = p.active === undefined ? wasActive : p.active;
    var wasElder = wasActive && oldRoles.indexOf(ADMIN_ROLE) !== -1;
    var staysElder = willBeActive && roles.indexOf(ADMIN_ROLE) !== -1;
    if (wasElder && !staysElder && otherActiveElders_(people.rows, row.id) < 1) {
      return lastElderFail_();
    }

    var oldEmail = normEmail_(row.email);
    var emailChanged = oldEmail !== email;
    var changes = [];
    if (row.name !== name) changes.push('name');
    if (emailChanged) changes.push('email');
    if (oldRoles.join(',') !== roles.join(',')) changes.push('roles=' + (roles.join(',') || 'none'));
    else if (String(row.roles == null ? '' : row.roles) !== roles.join(',')) {
      changes.push('roles normalized=' + (roles.join(',') || 'none'));  // e.g. legacy "pastor" → "elder"
    }
    if (wasActive !== willBeActive) changes.push('active=' + willBeActive);

    updateRow_(people, row, { name: name, email: email, roles: roles.join(','), active: willBeActive, updatedAt: now });

    var revoked = 0;
    if (emailChanged) {
      invalidateCodes_(hmac_('email:' + oldEmail), now);
      // "Other" devices: keep only the device making this call (when an elder edits their own email).
      revoked += revokeDevicesFor_(row.id, row.id === actor.person.id ? actor.device.id : null);
    }
    if (wasActive && !willBeActive) revoked += revokeDevicesFor_(row.id, null);

    log_(actor.person.id, 'person.update', 'person', row.id, row.id,
      (changes.join('; ') || 'no changes') + (revoked ? '; revokedDevices=' + revoked : ''));
    return { ok: true, person: adminPerson_(row, readTable_('Devices').rows, actor.device.id), revokedDevices: revoked };
  });
}

/**
 * deactivatePerson {token, id, preview?} (elder only) → {activeOwnedProjects, openAssignedTasks, revokedDevices, person}.
 * preview: true returns the counts (and runs the last-elder guard) without changing anything,
 * so the UI can show the warning in its confirm step. Never deletes the People row.
 */
function deactivatePerson_(p) {
  var g = requireElder_(p);
  if (g.error) return g.error;
  var actor = g.auth;
  if (typeof p.id !== 'string' || !p.id) return fail_('validation-error', 'Unknown person.');
  var preview = p.preview === true;

  var run = function () {
    var people = readTable_('People');
    var row = findById_(people.rows, p.id);
    if (!row) return fail_('not-found', 'That person was not found.');
    var wasActive = bool_(row.active);
    if (wasActive && parseRoles_(row.roles).indexOf(ADMIN_ROLE) !== -1 && otherActiveElders_(people.rows, row.id) < 1) {
      return lastElderFail_();
    }
    var counts = workloadCounts_(row.id);
    if (preview) {
      return {
        ok: true, preview: true, alreadyInactive: !wasActive,
        activeOwnedProjects: counts.activeOwnedProjects, openAssignedTasks: counts.openAssignedTasks
      };
    }
    if (wasActive) updateRow_(people, row, { active: false, updatedAt: isoNow_() });
    var revoked = revokeDevicesFor_(row.id, null);
    log_(actor.person.id, 'person.deactivate', 'person', row.id, row.id, 'revokedDevices=' + revoked);
    return {
      ok: true,
      activeOwnedProjects: counts.activeOwnedProjects,
      openAssignedTasks: counts.openAssignedTasks,
      revokedDevices: revoked,
      person: adminPerson_(row, readTable_('Devices').rows, actor.device.id)
    };
  };
  return preview ? run() : withLock_(run);
}

/**
 * revokeDevice {token, deviceId} → {device, signedOutSelf}. Anyone may sign out their OWN devices (Me › Your devices);
 * elders may sign out anyone's. For a non-elder, a device that isn't theirs and a device that doesn't exist get the
 * same forbidden reply (no way to probe device ids).
 */
function revokeDevice_(p) {
  var actor = authenticate(p.token);
  if (!actor) return signedOut_();
  var elder = actor.roles.indexOf(ADMIN_ROLE) !== -1;
  if (typeof p.deviceId !== 'string' || !p.deviceId) return fail_('validation-error', 'Unknown device.');
  return withLock_(function () {
    var devices = readTable_('Devices');
    var row = findById_(devices.rows, p.deviceId);
    if (!elder && (!row || row.personId !== actor.person.id)) {
      return fail_('forbidden', 'You can only sign out your own devices.');
    }
    if (!row) return fail_('not-found', 'That device was not found.');
    var already = bool_(row.revoked);
    if (!already) updateRow_(devices, row, { revoked: true });
    log_(actor.person.id, 'device.revoke', 'device', row.id, row.personId, already ? 'already revoked' : 'revoked');
    var out = publicDevice_(row);
    out.current = row.id === actor.device.id;
    return { ok: true, device: out, signedOutSelf: row.id === actor.device.id };
  });
}

/**
 * listMyDevices {token} → {devices}. The caller's own devices that can still sign in (not signed out, not expired),
 * this device first, then by last seen. Never token hashes.
 */
function listMyDevices_(p) {
  var auth = authenticate(p.token);
  if (!auth) return signedOut_();
  var nowMs = nowMs_();
  var life = tokenLifetimes_(auth.roles);
  var devices = readTable_('Devices').rows.filter(function (d) {
    return d.id && d.personId === auth.person.id && !bool_(d.revoked) && !deviceExpired_(d, nowMs, life);
  }).map(function (d) {
    var o = publicDevice_(d);
    o.current = d.id === auth.device.id;
    return o;
  });
  devices.sort(function (a, b) {
    if (a.current !== b.current) return a.current ? -1 : 1;
    return parseMs_(b.lastSeenAt) - parseMs_(a.lastSeenAt);
  });
  return { ok: true, devices: devices };
}

/* ---- Step 2 helpers ---- */

function signedOut_() {
  return fail_('signed-out', 'Please sign in again.');
}

function lastElderFail_() {
  return fail_('cannot-remove-last-elder', 'There must always be at least one active elder.');
}

/** Authenticates and requires the elder role (fresh from People; a stored "pastor" counts). Returns {auth} or {error}. */
function requireElder_(p) {
  var auth = authenticate(p.token);
  if (!auth) return { error: signedOut_() };
  if (auth.roles.indexOf(ADMIN_ROLE) === -1) return { error: fail_('forbidden', 'Only elders can do that.') };
  return { auth: auth };
}

function findById_(rows, id) {
  for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i];
  return null;
}

/**
 * Active elders other than excludeId (a stored legacy "pastor" counts, via parseRoles_). In TEST_MODE only
 * __test__ people count, so runTests() can exercise the last-elder guard without touching the real elder rows.
 */
function otherActiveElders_(rows, excludeId) {
  return rows.filter(function (r) {
    if (r.id === excludeId || !bool_(r.active)) return false;
    if (parseRoles_(r.roles).indexOf(ADMIN_ROLE) === -1) return false;
    return !TEST_MODE || isTestPerson_(r);
  }).length;
}

function isTestPerson_(r) {
  return String(r.id).indexOf(TEST_PREFIX) === 0 || normEmail_(r.email).indexOf(TEST_PREFIX) === 0;
}

/**
 * Names, emails and titles starting with "__test__" are reserved for runTests() (security batch 1): the save actions
 * refuse them, so real data can never look like test data. runTests itself sets TEST_ALLOW_RESERVED_.
 */
function reservedTestText_(v) {
  if (TEST_MODE && TEST_ALLOW_RESERVED_) return false;
  return String(v == null ? '' : v).replace(/^['\s]+/, '').toLowerCase().indexOf(TEST_PREFIX) === 0;
}

function reservedFail_(field) {
  return fail_('validation-error', 'Names starting with ' + TEST_PREFIX + ' are reserved for automated tests.', { field: field });
}

/** Roles payload → deduped array in allowlist order, or null if not an array / unknown role (incl. legacy "pastor"). */
function validateRoles_(v) {
  if (v === undefined || v === null) v = [];
  if (!Array.isArray(v) || v.length > 20) return null;
  var picked = {};
  for (var i = 0; i < v.length; i++) {
    if (typeof v[i] !== 'string') return null;
    var r = v[i].trim().toLowerCase();
    if (ROLES.indexOf(r) === -1) return null;
    picked[r] = true;
  }
  return ROLES.filter(function (r) { return picked[r]; });
}

/** Person name: strip control chars and <>, collapse whitespace, cap length. */
function cleanName_(v) {
  if (typeof v !== 'string') return '';
  var s = v.replace(/[\u0000-\u001f\u007f-\u009f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > NAME_MAX) s = s.slice(0, NAME_MAX).trim();
  return s;
}

function publicDevice_(d) {
  return {
    id: d.id,
    label: d.label,
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt,
    revoked: bool_(d.revoked)
  };
}

/** Device lifetimes for a role list: elders 30-day sliding / 90-day absolute; everyone else 90 / 180 days. */
function tokenLifetimes_(roles) {
  return hasAnyRole_(roles || [], [ADMIN_ROLE])
    ? { sliding: ELDER_TOKEN_SLIDING_MS, absolute: ELDER_TOKEN_ABSOLUTE_MS }
    : { sliding: TOKEN_SLIDING_MS, absolute: TOKEN_ABSOLUTE_MS };
}

/**
 * True when a device can no longer sign in: past expiresAt, past createdAt + absolute, or idle (lastSeenAt) longer than
 * the sliding lifetime. life defaults to the longest (non-elder) lifetimes.
 */
function deviceExpired_(d, nowMs, life) {
  life = life || { sliding: TOKEN_SLIDING_MS, absolute: TOKEN_ABSOLUTE_MS };
  var created = parseMs_(d.createdAt);
  var expires = parseMs_(d.expiresAt);
  var seen = parseMs_(d.lastSeenAt);
  if (!created || !expires || nowMs >= expires || nowMs >= created + life.absolute) return true;
  return !!seen && nowMs >= seen + life.sliding;
}

/** Admin view of a person (elders only): never includes token hashes. */
function adminPerson_(r, deviceRows, currentDeviceId) {
  var nowMs = nowMs_();
  var life = tokenLifetimes_(parseRoles_(r.roles));
  var devices = deviceRows.filter(function (d) { return d.personId === r.id; }).map(function (d) {
    var o = publicDevice_(d);
    o.expired = deviceExpired_(d, nowMs, life);
    o.current = d.id === currentDeviceId;
    return o;
  });
  devices.sort(function (a, b) {
    var aLive = !a.revoked && !a.expired;
    var bLive = !b.revoked && !b.expired;
    if (aLive !== bLive) return aLive ? -1 : 1;
    return parseMs_(b.lastSeenAt) - parseMs_(a.lastSeenAt);
  });
  return {
    id: r.id,
    name: r.name,
    email: normEmail_(r.email),
    roles: parseRoles_(r.roles),
    active: bool_(r.active),
    assignmentEmails: bool_(r.assignmentEmails),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    devices: devices
  };
}

/** Revokes every live device for personId except keepDeviceId. Call inside the lock. Returns count. */
function revokeDevicesFor_(personId, keepDeviceId) {
  var devices = readTable_('Devices');
  var n = 0;
  devices.rows.forEach(function (d) {
    if (d.personId !== personId || d.id === keepDeviceId || bool_(d.revoked)) return;
    updateRow_(devices, d, { revoked: true });
    n++;
  });
  return n;
}

/** Marks every unused Codes row for emailHash as used. Call inside the lock. */
function invalidateCodes_(emailHash, nowIso) {
  var codes = readTable_('Codes');
  codes.rows.forEach(function (r) {
    if (r.emailHash === emailHash && !r.usedAt) updateRow_(codes, r, { usedAt: nowIso });
  });
}

/** Counts for the deactivation warning: active projects they own, open/waiting non-deleted tasks in active projects. */
function workloadCounts_(personId) {
  var active = {};
  var owned = 0;
  readTable_('Projects').rows.forEach(function (pr) {
    if (status_(pr.status) !== 'active') return;
    active[pr.id] = true;
    if (pr.ownerId === personId) owned++;
  });
  var open = 0;
  liveTasks_().forEach(function (t) {
    if (t.assigneeId === personId && active[t.projectId] && status_(t.status) !== 'done') open++;
  });
  return { activeOwnedProjects: owned, openAssignedTasks: open };
}

/** Non-deleted Tasks rows. */
function liveTasks_() {
  return readTable_('Tasks').rows.filter(function (t) { return !t.deletedAt; });
}

function status_(v) {
  return String(v == null ? '' : v).trim().toLowerCase();
}

/** Email quota status for the People and roles banner (warning below 300 = 80% used). */
function emailQuota_() {
  try {
    var remaining = MailApp.getRemainingDailyQuota();
    return { remaining: remaining, warning: remaining < QUOTA_WARN_BELOW };
  } catch (e) {
    console.error('emailQuota_: ' + e);
    return { remaining: null, warning: false };
  }
}

/**
 * "What each role sees": one row per role plus role: null for people with no roles. From the AREAS config.
 * Invitation-only areas (Projects, Updates) are listed for every role; for roles that don't get them
 * automatically they carry inviteOnly: true ("if invited to a project").
 */
function roleAreas_() {
  var forRoles = function (roles) {
    var auto = hasAnyRole_(roles, PROJECT_SEE_ALL_ROLES);
    return areasForRoles_(roles, true).map(function (a) {
      if (!auto && areaByKey_(a.key).invite) a.inviteOnly = true;
      return a;
    });
  };
  return ROLES.map(function (r) { return { role: r, areas: forRoles([r]) }; })
    .concat([{ role: null, areas: forRoles([]) }]);
}

/** Appends a Log row. Never pass emails, codes or tokens in detail. projectId: project/task rows only (Step 3). */
function log_(actorId, action, targetType, targetId, affectedPersonId, detail, projectId) {
  appendRow_('Log', {
    id: Utilities.getUuid(),
    at: isoNow_(),
    actorId: actorId,
    action: action,
    targetType: targetType,
    targetId: targetId,
    projectId: projectId || '',
    affectedPersonId: affectedPersonId || '',
    detail: String(detail || '').slice(0, 500)
  });
}

/* ---- Dates (Settings.timezone) ---- */

function hubTimezone_() {
  var tz = String(setting_('timezone', DEFAULT_TIMEZONE)).trim();
  return /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+)*$/.test(tz) ? tz : DEFAULT_TIMEZONE;
}

/** Today's calendar date (YYYY-MM-DD) in the hub timezone. */
function todayIn_(tz) {
  return Utilities.formatDate(new Date(nowMs_()), tz, 'yyyy-MM-dd');
}

function addDaysYmd_(ymd, n) {
  var d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Normalizes a dueDate cell to YYYY-MM-DD ('' if blank or malformed). */
function ymd_(v) {
  var m = /^'?(\d{4}-\d{2}-\d{2})/.exec(String(v == null ? '' : v).trim());
  return m ? m[1] : '';
}

/* ------------------------------------------------------------------ */
/* Part 4 (pulled forward): Design requests + Calendar                  */
/* docs/part4-mini-spec.md. Every action: authenticate → explicit role  */
/* check → ensureTab_ → (writes) inside withLock_ via safeCell_ → Log.  */
/* ------------------------------------------------------------------ */

/** Authenticates and requires at least one of roles (fresh from People). Returns {auth} or {error}. */
function requireRoles_(p, roles, message) {
  var auth = authenticate(p.token);
  if (!auth) return { error: signedOut_() };
  if (!hasAnyRole_(auth.roles, roles)) return { error: fail_('forbidden', message) };
  return { auth: auth };
}

function busy_() {
  return fail_('busy', 'The hub is busy. Please try again in a moment.');
}

function invalid_(message, field) {
  return fail_('validation-error', message, field ? { field: field } : null);
}

function indexById_(rows) {
  var out = {};
  rows.forEach(function (r) { out[r.id] = r; });
  return out;
}

/** Optional string field: undefined/null → '', string → itself, anything else → null (invalid). */
function optStr_(v) {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : null;
}

/** One-line text: control chars and <> → space, whitespace collapsed, capped. */
function cleanLine_(v, max) {
  if (typeof v !== 'string') return '';
  var s = v.replace(/[\u0000-\u001f\u007f-\u009f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}

/** Multi-line text: keeps newlines, strips other control chars, at most 2 blank lines in a row, capped. */
function cleanText_(v, max) {
  if (typeof v !== 'string') return '';
  var s = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}

/**
 * fileLinks: a string (one link per line) or an array of strings. Blank lines dropped. Each link must be an
 * https:// URL without spaces (≤ 500 chars), ≤ 20 links, ≤ 2000 chars total. Returns the newline-joined text or null.
 * (Security batch 1: https only; plain http:// is refused on save and no longer shown as a link.)
 */
function cleanLinks_(v) {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) {
    if (v.some(function (x) { return typeof x !== 'string'; })) return null;
    v = v.join('\n');
  }
  if (typeof v !== 'string') return null;
  var lines = v.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
  if (lines.length > LINKS_MAX_LINES) return null;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].length > LINK_MAX || !/^https:\/\/[^\s<>"'`]+$/i.test(lines[i])) return null;
  }
  var out = lines.join('\n');
  return out.length > LINKS_MAX ? null : out;
}

function splitLinks_(v) {
  return String(v == null ? '' : v).split('\n').map(function (s) { return s.trim(); })
    .filter(function (s) { return /^https:\/\/[^\s<>"'`]+$/i.test(s); });
}

/** Strict calendar date YYYY-MM-DD (rejects 2026-02-30). */
function validYmd_(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  var d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Strict 24h time HH:MM. */
function validHm_(s) {
  return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

/** Normalizes a time cell to HH:MM ('' if blank or malformed). */
function hm_(v) {
  var m = /^'?(\d{1,2}):(\d{2})/.exec(String(v == null ? '' : v).trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return '';
  return ('0' + m[1]).slice(-2) + ':' + m[2];
}

/** Assignee must be '' or an existing active person. */
function assigneeOk_(peopleById, id) {
  if (id === '') return true;
  var r = peopleById[id];
  return !!(r && bool_(r.active));
}

/* ---- Design requests ---- */

function designStatus_(v) {
  var s = status_(v);
  return DESIGN_STATUSES.indexOf(s) === -1 ? 'open' : s;
}

function canEditDesign_(row, auth) {
  var me = auth.person.id;
  return row.requesterId === me || (!!row.assigneeId && row.assigneeId === me) ||
    hasAnyRole_(auth.roles, DESIGN_EDIT_ROLES);
}

function canDeleteDesign_(row, auth) {
  return row.requesterId === auth.person.id || hasAnyRole_(auth.roles, DESIGN_DELETE_ROLES);
}

/** Public shape of a DesignRequests row (names resolved; never emails). */
function publicDesign_(r, peopleById, auth) {
  var req = peopleById[r.requesterId];
  var asg = r.assigneeId ? peopleById[r.assigneeId] : null;
  return {
    id: r.id,
    title: unq_(r.title),
    details: unq_(r.details),
    neededBy: ymd_(r.neededBy),
    requesterId: r.requesterId,
    requesterName: req ? req.name : 'Unknown',
    requesterActive: !!(req && bool_(req.active)),
    assigneeId: r.assigneeId || '',
    assigneeName: asg ? asg.name : '',
    assigneeActive: !!(asg && bool_(asg.active)),
    status: designStatus_(r.status),
    fileLinks: splitLinks_(r.fileLinks),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    canEdit: canEditDesign_(r, auth),
    canDelete: canDeleteDesign_(r, auth)
  };
}

/** Assignee picker: active people {id, name, design} — design-role people first, then everyone else, by name. */
function designAssignees_(peopleRows) {
  return peopleRows.filter(function (r) { return bool_(r.active); }).map(function (r) {
    return { id: r.id, name: r.name, design: parseRoles_(r.roles).indexOf('design') !== -1 };
  }).sort(function (a, b) {
    if (a.design !== b.design) return a.design ? -1 : 1;
    var x = String(a.name).toLowerCase();
    var y = String(b.name).toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

var DESIGN_FORBIDDEN = 'Design requests are for elders and the design team.';

/** listDesignRequests {token} → {requests (non-deleted, newest first), assignees, canChangeStatus}. */
function listDesignRequests_(p) {
  var g = requireRoles_(p, DESIGN_AREA_ROLES, DESIGN_FORBIDDEN);
  if (g.error) return g.error;
  if (!ensureTab_('DesignRequests')) return busy_();
  var people = readTable_('People').rows;
  var byId = indexById_(people);
  var rows = readTable_('DesignRequests').rows.filter(function (r) { return r.id && !r.deletedAt; });
  rows.sort(function (a, b) { return parseMs_(b.createdAt) - parseMs_(a.createdAt) || b._row - a._row; });
  return {
    ok: true,
    requests: rows.map(function (r) { return publicDesign_(r, byId, g.auth); }),
    assignees: designAssignees_(people),
    canChangeStatus: hasAnyRole_(g.auth.roles, DESIGN_STATUS_ROLES)
  };
}

/**
 * saveDesignRequest {token, id?, title, details?, neededBy?, assigneeId?, fileLinks?, status?} → {request}.
 * No id = create (requesterId = caller; status = given status, else "taken" if assigned, else "open").
 * With id = edit (requester, assignee, elders); every editable field is replaced by the payload.
 */
function saveDesignRequest_(p) {
  var g = requireRoles_(p, DESIGN_AREA_ROLES, DESIGN_FORBIDDEN);
  if (g.error) return g.error;
  var auth = g.auth;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && typeof p.id !== 'string') return invalid_('Unknown request.');
  var title = cleanLine_(p.title, TITLE_MAX);
  if (!title) return invalid_('Please give the request a title.', 'title');
  if (reservedTestText_(title)) return reservedFail_('title');
  var detailsRaw = optStr_(p.details);
  if (detailsRaw === null) return invalid_('Details must be text.', 'details');
  var details = cleanText_(detailsRaw, TEXT_MAX);
  var neededBy = optStr_(p.neededBy);
  if (neededBy === null || (neededBy.trim() && !validYmd_(neededBy.trim()))) {
    return invalid_('Needed-by must be a date (YYYY-MM-DD) or blank.', 'neededBy');
  }
  neededBy = neededBy.trim();
  var links = cleanLinks_(p.fileLinks);
  if (links === null) {
    return invalid_('File links: one link per line, each starting with https:// (up to ' + LINKS_MAX_LINES + ').', 'fileLinks');
  }
  var assigneeId = optStr_(p.assigneeId);
  if (assigneeId === null) return invalid_('Unknown assignee.', 'assigneeId');
  var status = optStr_(p.status);
  if (status === null || (status && DESIGN_STATUSES.indexOf(status) === -1)) {
    return invalid_('Status must be open, taken or done.', 'status');
  }
  // Explicit: only design/elder may set status or assign (today that is everyone in the area).
  if ((status || assigneeId) && !hasAnyRole_(auth.roles, DESIGN_STATUS_ROLES)) {
    return fail_('forbidden', 'Only the design team and elders can assign requests or change their status.');
  }
  if (!ensureTab_('DesignRequests')) return busy_();

  return withLock_(function () {
    var byId = indexById_(readTable_('People').rows);
    if (!assigneeOk_(byId, assigneeId)) return invalid_('Pick someone who is active on the hub.', 'assigneeId');
    var table = readTable_('DesignRequests');
    var now = isoNow_();
    if (isNew) {
      var id = Utilities.getUuid();
      var st = status || (assigneeId ? 'taken' : 'open');
      appendRow_('DesignRequests', {
        id: id, title: title, details: details, neededBy: neededBy, requesterId: auth.person.id,
        assigneeId: assigneeId, status: st, fileLinks: links, createdAt: now, updatedAt: now, deletedAt: ''
      });
      log_(auth.person.id, 'design.add', 'design', id, assigneeId, 'title=' + title + '; status=' + st);
      var fresh = findById_(readTable_('DesignRequests').rows, id);
      return { ok: true, request: publicDesign_(fresh, byId, auth) };
    }
    var row = findById_(table.rows, p.id);
    if (!row || row.deletedAt) return fail_('not-found', 'That request was not found. It may have been deleted.');
    if (!canEditDesign_(row, auth)) {
      return fail_('forbidden', 'Only the person who asked, the person it is assigned to, and elders can edit this request.');
    }
    var patch = { title: title, details: details, neededBy: neededBy, assigneeId: assigneeId, fileLinks: links, updatedAt: now };
    if (status) patch.status = status;
    var changes = ['title=' + title];
    if (status && status !== designStatus_(row.status)) changes.push('status=' + status);
    if (assigneeId !== (row.assigneeId || '')) changes.push(assigneeId ? 'assigned' : 'unassigned');
    updateRow_(table, row, patch);
    log_(auth.person.id, 'design.update', 'design', row.id, assigneeId, changes.join('; '));
    return { ok: true, request: publicDesign_(row, byId, auth) };
  });
}

/**
 * updateDesignStatus {token, id, take?: true, status?, assigneeId?} → {request}.
 * Field-whitelisted: only status and/or assigneeId change. take: true = assign to caller + status "taken".
 * Security batch 1: the request's requester, its current assignee and elders may change status and (re)assign.
 * Any other design-team member may only take (take: true, or assigneeId = themselves) a request that is open AND
 * unassigned; everything else is forbidden for them.
 */
function updateDesignStatus_(p) {
  var g = requireRoles_(p, DESIGN_AREA_ROLES, DESIGN_FORBIDDEN);
  if (g.error) return g.error;
  var auth = g.auth;
  if (!hasAnyRole_(auth.roles, DESIGN_STATUS_ROLES)) {
    return fail_('forbidden', 'Only the design team and elders can take, assign or change the status of requests.');
  }
  if (typeof p.id !== 'string' || !p.id) return invalid_('Unknown request.');
  var patch = {};
  if (p.take === true) {
    patch.assigneeId = auth.person.id;
    patch.status = 'taken';
  } else {
    if (p.status !== undefined) {
      if (typeof p.status !== 'string' || DESIGN_STATUSES.indexOf(p.status) === -1) {
        return invalid_('Status must be open, taken or done.', 'status');
      }
      patch.status = p.status;
    }
    if (p.assigneeId !== undefined) {
      if (p.assigneeId !== null && typeof p.assigneeId !== 'string') return invalid_('Unknown assignee.', 'assigneeId');
      patch.assigneeId = p.assigneeId || '';
    }
  }
  if (!Object.keys(patch).length) return invalid_('Nothing to change.');
  if (!ensureTab_('DesignRequests')) return busy_();

  return withLock_(function () {
    var byId = indexById_(readTable_('People').rows);
    if (patch.assigneeId !== undefined && !assigneeOk_(byId, patch.assigneeId)) {
      return invalid_('Pick someone who is active on the hub.', 'assigneeId');
    }
    var table = readTable_('DesignRequests');
    var row = findById_(table.rows, p.id);
    if (!row || row.deletedAt) return fail_('not-found', 'That request was not found. It may have been deleted.');
    var me = auth.person.id;
    var involved = hasAnyRole_(auth.roles, DESIGN_EDIT_ROLES) || row.requesterId === me ||
      (!!row.assigneeId && row.assigneeId === me);
    if (!involved) {
      var selfTake = patch.assigneeId === me && (patch.status === undefined || patch.status === 'taken');
      if (!selfTake) {
        return fail_('forbidden', 'Only the person who asked, the person it is assigned to, and elders can change this request. You can take an open request that nobody has yet.');
      }
      if (row.assigneeId || designStatus_(row.status) !== 'open') {
        return fail_('forbidden', 'Someone already has this request, or it is not open. Only the person who asked, the person it is assigned to, and elders can reassign it.');
      }
    }
    var detail = ['title=' + row.title];
    if (patch.status !== undefined) detail.push('status=' + patch.status);
    if (patch.assigneeId !== undefined) detail.push(p.take === true ? 'taken' : patch.assigneeId ? 'assigned' : 'unassigned');
    patch.updatedAt = isoNow_();
    updateRow_(table, row, patch);
    log_(auth.person.id, 'design.status', 'design', row.id, row.assigneeId, detail.join('; '));
    return { ok: true, request: publicDesign_(row, byId, auth) };
  });
}

/** deleteDesignRequest {token, id} → {id}. Soft delete (deletedAt = now); requester or elder only. */
function deleteDesignRequest_(p) {
  var g = requireRoles_(p, DESIGN_AREA_ROLES, DESIGN_FORBIDDEN);
  if (g.error) return g.error;
  var auth = g.auth;
  if (typeof p.id !== 'string' || !p.id) return invalid_('Unknown request.');
  if (!ensureTab_('DesignRequests')) return busy_();
  return withLock_(function () {
    var table = readTable_('DesignRequests');
    var row = findById_(table.rows, p.id);
    if (!row || row.deletedAt) return fail_('not-found', 'That request was not found. It may have been deleted.');
    if (!canDeleteDesign_(row, auth)) {
      return fail_('forbidden', 'Only the person who asked, or an elder, can delete this request.');
    }
    var now = isoNow_();
    updateRow_(table, row, { deletedAt: now, updatedAt: now });
    log_(auth.person.id, 'design.delete', 'design', row.id, row.assigneeId, 'title=' + row.title);
    return { ok: true, id: row.id };
  });
}

/* ---- Calendar ---- */

var CALENDAR_FORBIDDEN = 'The calendar is for elders and the calendar team.';
var CALENDAR_EDIT_FORBIDDEN = 'Only elders and the calendar team can add or change events.';

function isSyncedEvent_(r) {
  return String(r.source == null ? '' : r.source).trim() === PC_SOURCE;
}

function publicEvent_(r, peopleById) {
  var by = peopleById[r.createdBy];
  var synced = isSyncedEvent_(r);
  return {
    id: r.id,
    title: r.title,
    date: ymd_(r.date),
    startTime: hm_(r.startTime),
    endTime: hm_(r.endTime),
    location: r.location,
    notes: r.notes,
    createdBy: r.createdBy,
    createdByName: by ? by.name : (synced ? '' : 'Unknown'),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    source: synced ? PC_SOURCE : ''           // "planningcenter" = synced, read-only in the hub
  };
}

/**
 * listEvents {token, from?, to?} → {today, from, to, events, canEdit}.
 * Non-deleted events with from <= date <= to, sorted by date, then startTime (all-day first), then createdAt.
 * No from/to: today − 7 days through today + 62 days (Settings.timezone).
 * from/to (YYYY-MM-DD) must be sent together, from <= to, spanning at most EVENTS_RANGE_MAX_DAYS days.
 */
function listEvents_(p) {
  var g = requireRoles_(p, CALENDAR_AREA_ROLES, CALENDAR_FORBIDDEN);
  if (g.error) return g.error;
  var today = todayIn_(hubTimezone_());
  var from = addDaysYmd_(today, -EVENTS_PAST_DAYS);
  var to = addDaysYmd_(today, EVENTS_AHEAD_DAYS);
  var hasFrom = p.from !== undefined && p.from !== null && p.from !== '';
  var hasTo = p.to !== undefined && p.to !== null && p.to !== '';
  if (hasFrom || hasTo) {
    if (!hasFrom || !hasTo || !validYmd_(p.from) || !validYmd_(p.to) || p.from > p.to ||
        p.to > addDaysYmd_(p.from, EVENTS_RANGE_MAX_DAYS - 1)) {
      return invalid_('That date range is not valid.', 'from');
    }
    from = p.from;
    to = p.to;
  }
  if (!ensureTab_('Events')) return busy_();
  var byId = indexById_(readTable_('People').rows);
  var events = readTable_('Events').rows.filter(function (r) {
    var d = ymd_(r.date);
    return r.id && !r.deletedAt && d && d >= from && d <= to;
  }).map(function (r) {
    var e = publicEvent_(r, byId);
    e._ms = parseMs_(r.createdAt);
    return e;
  });
  events.sort(function (a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.startTime !== b.startTime) return a.startTime < b.startTime ? -1 : 1;
    return a._ms - b._ms;
  });
  events.forEach(function (e) { delete e._ms; });
  return { ok: true, today: today, from: from, to: to, events: events,
    canEdit: hasAnyRole_(g.auth.roles, CALENDAR_EDIT_ROLES) };
}

/** saveEvent {token, id?, title, date, startTime?, endTime?, location?, notes?} → {event}. Elder or calendar role. */
function saveEvent_(p) {
  var g = requireRoles_(p, CALENDAR_EDIT_ROLES, CALENDAR_EDIT_FORBIDDEN);
  if (g.error) return g.error;
  var auth = g.auth;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && typeof p.id !== 'string') return invalid_('Unknown event.');
  var title = cleanLine_(p.title, TITLE_MAX);
  if (!title) return invalid_('Please give the event a title.', 'title');
  if (reservedTestText_(title)) return reservedFail_('title');
  var date = typeof p.date === 'string' ? p.date.trim() : '';
  if (!validYmd_(date)) return invalid_('Please pick a date.', 'date');
  var start = optStr_(p.startTime);
  var end = optStr_(p.endTime);
  if (start === null || (start && !validHm_(start))) return invalid_('Start time must be HH:MM (24-hour) or blank.', 'startTime');
  if (end === null || (end && !validHm_(end))) return invalid_('End time must be HH:MM (24-hour) or blank.', 'endTime');
  if (end && !start) return invalid_('Add a start time before an end time.', 'startTime');
  if (start && end && end < start) return invalid_('The event can\'t end before it starts.', 'endTime');
  var locRaw = optStr_(p.location);
  var notesRaw = optStr_(p.notes);
  if (locRaw === null) return invalid_('Location must be text.', 'location');
  if (notesRaw === null) return invalid_('Notes must be text.', 'notes');
  var location = cleanLine_(locRaw, LOCATION_MAX);
  var notes = cleanText_(notesRaw, TEXT_MAX);
  if (!ensureTab_('Events')) return busy_();

  return withLock_(function () {
    var byId = indexById_(readTable_('People').rows);
    var table = readTable_('Events');
    var now = isoNow_();
    var fields = { title: title, date: date, startTime: start, endTime: end, location: location, notes: notes };
    if (isNew) {
      var id = Utilities.getUuid();
      var obj = { id: id, createdBy: auth.person.id, createdAt: now, updatedAt: now, deletedAt: '', source: '', externalId: '' };
      Object.keys(fields).forEach(function (k) { obj[k] = fields[k]; });
      appendRow_('Events', obj);
      log_(auth.person.id, 'event.add', 'event', id, '', 'title=' + title + '; date=' + date);
      return { ok: true, event: publicEvent_(findById_(readTable_('Events').rows, id), byId) };
    }
    var row = findById_(table.rows, p.id);
    if (!row || row.deletedAt) return fail_('not-found', 'That event was not found. It may have been deleted.');
    if (isSyncedEvent_(row)) return invalid_(PC_READONLY_MESSAGE);
    fields.updatedAt = now;
    updateRow_(table, row, fields);
    log_(auth.person.id, 'event.update', 'event', row.id, '', 'title=' + title + '; date=' + date);
    return { ok: true, event: publicEvent_(row, byId) };
  });
}

/** deleteEvent {token, id} → {id}. Soft delete; elder or calendar role. */
function deleteEvent_(p) {
  var g = requireRoles_(p, CALENDAR_EDIT_ROLES, CALENDAR_EDIT_FORBIDDEN);
  if (g.error) return g.error;
  if (typeof p.id !== 'string' || !p.id) return invalid_('Unknown event.');
  if (!ensureTab_('Events')) return busy_();
  return withLock_(function () {
    var table = readTable_('Events');
    var row = findById_(table.rows, p.id);
    if (!row || row.deletedAt) return fail_('not-found', 'That event was not found. It may have been deleted.');
    if (isSyncedEvent_(row)) return invalid_(PC_READONLY_MESSAGE);
    var now = isoNow_();
    updateRow_(table, row, { deletedAt: now, updatedAt: now });
    log_(g.auth.person.id, 'event.delete', 'event', row.id, '', 'title=' + row.title + '; date=' + ymd_(row.date));
    return { ok: true, id: row.id };
  });
}

/* ------------------------------------------------------------------ */
/* Step 3: Projects, tasks, Updates, assignment emails                  */
/* Spec Parts 4–7. Every action: authenticate → explicit project        */
/* permission check → (writes) inside withLock_ via safeCell_ → Log     */
/* (with projectId) → assignment email AFTER the lock, in its own try.  */
/* ------------------------------------------------------------------ */

var PROJECT_STATUSES = ['active', 'done', 'archived'];
var TASK_STATUSES = ['open', 'waiting', 'done'];
var PROJECT_CREATE_ROLES = ['elder'];          // spec Part 4: elders create projects
var PROJECT_EDIT_ROLES = ['elder'];            // plus the project's owner (Elder role merge: elders hold former pastor rights)
var UPDATES_SCAN_ROWS = 500;                   // getUpdates reads only the last 500 Log rows …
var UPDATES_MAX = 50;                          // … and returns the newest 50 it may show
var HOME_TASKS_MAX = 5;                        // due/overdue tasks listed on Home's This week card
var DEFAULT_APP_URL = 'https://xianmos007.github.io/trinity-hub/';  // email link when Settings.app_url is blank
var PROJECTS_FORBIDDEN = 'Projects are for elders and people who have been added to a project.';
var PROJECT_NOT_YOURS = 'You aren’t part of this project.';
var PROJECT_EDIT_FORBIDDEN = 'Only the project owner and elders can change this project.';
var TASK_EDIT_FORBIDDEN = 'Only the project owner and elders can edit or delete tasks. You can change the status of your own tasks.';
var SUBTASK_FORBIDDEN = 'You can add subtasks to a task assigned to you, for yourself or unassigned.';

function projectStatus_(v) {
  var s = status_(v);
  return PROJECT_STATUSES.indexOf(s) === -1 ? 'active' : s;
}

function taskStatus_(v) {
  var s = status_(v);
  return TASK_STATUSES.indexOf(s) === -1 ? 'open' : s;
}

/** One read of everything a Projects action needs. Keeps the tables so writes can use updateRow_ on the same rows. */
function projectData_() {
  var projectsT = readTable_('Projects');
  var tasksT = readTable_('Tasks');
  var people = readTable_('People').rows;
  var d = { projectsT: projectsT, tasksT: tasksT, people: people, peopleById: indexById_(people) };
  d.projects = projectsT.rows.filter(function (r) { return r.id; });
  refreshTasks_(d);
  return d;
}

/** Recomputes d.tasks = non-deleted Tasks rows (after a write changed deletedAt). */
function refreshTasks_(d) {
  d.tasks = d.tasksT.rows.filter(function (t) { return t.id && !t.deletedAt; });
}

function canEditProject_(pr, auth) {
  return pr.ownerId === auth.person.id || hasAnyRole_(auth.roles, PROJECT_EDIT_ROLES);
}

/** Spec Part 4: never archived; elders see all, everyone else owns it or has a live task/subtask in it. */
function canSeeProject_(pr, auth, tasks) {
  if (projectStatus_(pr.status) === 'archived') return false;
  var me = auth.person.id;
  if (hasAnyRole_(auth.roles, PROJECT_SEE_ALL_ROLES) || pr.ownerId === me) return true;
  for (var i = 0; i < tasks.length; i++) {
    if (tasks[i].projectId === pr.id && tasks[i].assigneeId === me) return true;
  }
  return false;
}

/** getProject also opens an archived project for its owner and elders (so an archive can be undone). */
function canOpenProject_(pr, auth, tasks) {
  return canSeeProject_(pr, auth, tasks) || (projectStatus_(pr.status) === 'archived' && canEditProject_(pr, auth));
}

/** Live tasks of one project, skipping orphan subtasks (parent missing or deleted), sorted order ASC, createdAt ASC. */
function projectTasks_(d, projectId) {
  var mine = d.tasks.filter(function (t) { return t.projectId === projectId; });
  var live = {};
  mine.forEach(function (t) { if (!t.parentId) live[t.id] = true; });
  return mine.filter(function (t) { return !t.parentId || live[t.parentId]; }).sort(sortTasks_);
}

function sortTasks_(a, b) {
  return (toInt_(a.order) - toInt_(b.order)) || (parseMs_(a.createdAt) - parseMs_(b.createdAt)) || (a._row - b._row);
}

/** Spec Part 5: total === 0 ? 0 : done / total over live top-level tasks. */
function progressOf_(tasks) {
  var top = tasks.filter(function (t) { return !t.parentId; });
  var done = top.filter(function (t) { return taskStatus_(t.status) === 'done'; }).length;
  return { done: done, total: top.length, progress: top.length === 0 ? 0 : done / top.length };
}

function personRef_(byId, id) {
  var r = byId[id];
  return { id: id, name: r ? r.name : 'Unknown', active: !!(r && bool_(r.active)) };
}

/** Active people {id, name} by name: the assignee/owner picker. Never emails, roles or inactive rows. */
function directory_(peopleRows) {
  return peopleRows.filter(function (r) { return r.id && bool_(r.active); })
    .map(function (r) { return { id: r.id, name: r.name }; })
    .sort(function (a, b) {
      var x = String(a.name).toLowerCase();
      var y = String(b.name).toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
}

/** Project card shape (list + detail header). people = distinct {owner} ∪ {task/subtask assignees}, owner first. */
function projectSummary_(pr, d, auth) {
  var me = auth.person.id;
  var tasks = projectTasks_(d, pr.id);
  var prog = progressOf_(tasks);
  var ids = [pr.ownerId];
  tasks.forEach(function (t) { if (t.assigneeId && ids.indexOf(t.assigneeId) === -1) ids.push(t.assigneeId); });
  var owner = personRef_(d.peopleById, pr.ownerId);
  return {
    id: pr.id,
    title: pr.title,
    notes: pr.notes,
    ownerId: pr.ownerId,
    ownerName: owner.name,
    ownerActive: owner.active,
    dueDate: ymd_(pr.dueDate),
    status: projectStatus_(pr.status),
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    done: prog.done,
    total: prog.total,
    progress: prog.progress,
    people: ids.filter(Boolean).map(function (id) { return personRef_(d.peopleById, id); }),
    mine: pr.ownerId === me || tasks.some(function (t) { return t.assigneeId === me; }),
    canEdit: canEditProject_(pr, auth)
  };
}

function publicTask_(t, d, auth, canEdit) {
  var me = auth.person.id;
  var a = t.assigneeId ? d.peopleById[t.assigneeId] : null;
  return {
    id: t.id,
    projectId: t.projectId,
    parentId: t.parentId || '',
    title: t.title,
    notes: t.notes,
    assigneeId: t.assigneeId || '',
    assigneeName: a ? a.name : (t.assigneeId ? 'Unknown' : ''),
    assigneeActive: !!(a && bool_(a.active)),
    dueDate: ymd_(t.dueDate),
    status: taskStatus_(t.status),
    order: toInt_(t.order),
    doneAt: t.doneAt,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    canEdit: canEdit,                                                  // full edit + delete (owner/elder)
    canStatus: canEdit || (!!t.assigneeId && t.assigneeId === me)      // updateTaskStatus
  };
}

/** {project, tasks}: top-level tasks with their subtasks nested, subtask counters and per-task permissions. */
function projectDetail_(pr, d, auth) {
  var canEdit = canEditProject_(pr, auth);
  var me = auth.person.id;
  var tasks = projectTasks_(d, pr.id);
  var kids = {};
  tasks.forEach(function (t) { if (t.parentId) (kids[t.parentId] = kids[t.parentId] || []).push(t); });
  var top = tasks.filter(function (t) { return !t.parentId; }).map(function (t) {
    var o = publicTask_(t, d, auth, canEdit);
    o.subtasks = (kids[t.id] || []).map(function (s) { return publicTask_(s, d, auth, canEdit); });
    o.totalSubtasks = o.subtasks.length;
    o.doneSubtasks = o.subtasks.filter(function (s) { return s.status === 'done'; }).length;
    o.canAddSubtask = canEdit || (!!t.assigneeId && t.assigneeId === me);
    return o;
  });
  return { project: projectSummary_(pr, d, auth), tasks: top };
}

/** Authenticates and requires the Projects area (elder or invited). Returns {auth, d} or {error}. */
function requireProjectArea_(p) {
  var auth = authenticate(p.token);
  if (!auth) return { error: signedOut_() };
  var d = projectData_();
  if (!hasProjectAccess_(auth.person, d)) return { error: fail_('forbidden', PROJECTS_FORBIDDEN) };
  return { auth: auth, d: d };
}

/** Row object as it is stored (every cell through safeCell_), so a fresh row can join d without re-reading. */
function asStored_(name, obj, rowNum) {
  var out = { _row: rowNum };
  TABS[name].forEach(function (h) { out[h] = safeCell_(obj[h], cellMax_(name, h)); });
  return out;
}

/** Log detail: tokens first, title last, so a title containing "; " never breaks parsing (getUpdates). */
function detail_(tokens, title) {
  return tokens.filter(Boolean).concat(['title=' + title]).join('; ');
}

/** listDirectory {token} → {people: [{id, name}]} (active only). Needs Projects access. */
function listDirectory_(p) {
  var g = requireProjectArea_(p);
  if (g.error) return g.error;
  return { ok: true, people: directory_(g.d.people) };
}

/**
 * listProjects {token} → {projects, canCreate, seesAll, today}. Every non-archived project the caller may see (active and
 * done); the client splits them into Mine / All / Done. Sorted by dueDate (no date last), then most recently updated.
 */
function listProjects_(p) {
  var g = requireProjectArea_(p);
  if (g.error) return g.error;
  var list = g.d.projects.filter(function (pr) { return canSeeProject_(pr, g.auth, g.d.tasks); })
    .map(function (pr) { return projectSummary_(pr, g.d, g.auth); });
  list.sort(function (a, b) {
    if (a.dueDate !== b.dueDate) {
      if (!a.dueDate) return 1;
      if (!b.dueDate) return -1;
      return a.dueDate < b.dueDate ? -1 : 1;
    }
    return parseMs_(b.updatedAt) - parseMs_(a.updatedAt);
  });
  return {
    ok: true,
    projects: list,
    canCreate: hasAnyRole_(g.auth.roles, PROJECT_CREATE_ROLES),
    seesAll: hasAnyRole_(g.auth.roles, PROJECT_SEE_ALL_ROLES),
    today: todayIn_(hubTimezone_())
  };
}

/** getProject {token, id} → {project, tasks, directory, today}. Not visible → forbidden (spec Part 8 test). */
function getProject_(p) {
  var auth = authenticate(p.token);
  if (!auth) return signedOut_();
  if (typeof p.id !== 'string' || !p.id) return invalid_('Unknown project.');
  var d = projectData_();
  var pr = findById_(d.projects, p.id);
  if (!pr) return fail_('not-found', 'That project was not found.');
  if (!canOpenProject_(pr, auth, d.tasks)) return fail_('forbidden', PROJECT_NOT_YOURS);
  var out = projectDetail_(pr, d, auth);
  out.ok = true;
  out.directory = directory_(d.people);
  out.today = todayIn_(hubTimezone_());
  return out;
}

/**
 * saveProject {token, id?, title, notes?, dueDate?, status?, ownerId?} → {project, tasks}.
 * Create: elders only; owner = ownerId (an active person) or the caller; status active (or the given one).
 * Edit: owner or elder; every editable field is replaced. ownerId must be active when it changes.
 */
function saveProject_(p) {
  var auth = authenticate(p.token);
  if (!auth) return signedOut_();
  var me = auth.person.id;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && typeof p.id !== 'string') return invalid_('Unknown project.');
  if (isNew && !hasAnyRole_(auth.roles, PROJECT_CREATE_ROLES)) return fail_('forbidden', 'Only elders can create projects.');
  var title = cleanLine_(p.title, TITLE_MAX);
  if (!title) return invalid_('Please give the project a title.', 'title');
  if (reservedTestText_(title)) return reservedFail_('title');
  var notesRaw = optStr_(p.notes);
  if (notesRaw === null) return invalid_('Notes must be text.', 'notes');
  var notes = cleanText_(notesRaw, TEXT_MAX);
  var dueDate = optStr_(p.dueDate);
  if (dueDate === null || (dueDate.trim() && !validYmd_(dueDate.trim()))) {
    return invalid_('Due date must be a date (YYYY-MM-DD) or blank.', 'dueDate');
  }
  dueDate = dueDate.trim();
  var status = optStr_(p.status);
  if (status === null || (status && PROJECT_STATUSES.indexOf(status) === -1)) {
    return invalid_('Status must be active, done or archived.', 'status');
  }
  var ownerIn = optStr_(p.ownerId);
  if (ownerIn === null) return invalid_('Unknown owner.', 'ownerId');

  return withLock_(function () {
    var d = projectData_();
    var now = isoNow_();
    if (isNew) {
      var ownerId = ownerIn || me;
      if (!assigneeOk_(d.peopleById, ownerId)) return invalid_('Pick an owner who is active on the hub.', 'ownerId');
      var id = Utilities.getUuid();
      var st = status || 'active';
      var obj = { id: id, title: title, notes: notes, ownerId: ownerId, dueDate: dueDate, status: st,
        createdAt: now, updatedAt: now };
      var rowNum = appendRow_('Projects', obj);
      log_(me, 'project.add', 'project', id, ownerId, detail_(['status=' + st, ownerId !== me ? 'owner' : ''], title), id);
      var stored = asStored_('Projects', obj, rowNum);
      d.projects.push(stored);
      var out = projectDetail_(stored, d, auth);
      out.ok = true;
      return out;
    }
    var row = findById_(d.projects, p.id);
    if (!row) return fail_('not-found', 'That project was not found.');
    if (!canOpenProject_(row, auth, d.tasks)) return fail_('forbidden', PROJECT_NOT_YOURS);
    if (!canEditProject_(row, auth)) return fail_('forbidden', PROJECT_EDIT_FORBIDDEN);
    var newOwner = ownerIn || row.ownerId;
    if (newOwner !== row.ownerId && !assigneeOk_(d.peopleById, newOwner)) {
      return invalid_('Pick an owner who is active on the hub.', 'ownerId');
    }
    var newStatus = status || projectStatus_(row.status);
    var tokens = [];
    if (newStatus !== projectStatus_(row.status)) tokens.push('status=' + newStatus);
    if (newOwner !== row.ownerId) tokens.push('owner');
    if (dueDate !== ymd_(row.dueDate)) tokens.push('due');
    updateRow_(d.projectsT, row, { title: title, notes: notes, dueDate: dueDate, status: newStatus, ownerId: newOwner,
      updatedAt: now });
    log_(me, 'project.update', 'project', row.id, newOwner, detail_(tokens, title), row.id);
    var res = projectDetail_(row, d, auth);
    res.ok = true;
    return res;
  });
}

/**
 * saveTask {token, id?, projectId (create), parentId?, title, notes?, assigneeId?, dueDate?, status?} → {project, tasks, task, email}.
 * Owner/elders: create and edit anything, assign any active person. Non-editor assignees: create only a subtask under
 * their own top-level task, assigned to themselves or unassigned (spec Part 4). Subtasks are 1 level deep (spec Part 5).
 * Assignment email (spec Part 7) is sent after the lock; notifiedAssigneeId is always set on assign and cleared on unassign.
 */
function saveTask_(p) {
  var auth = authenticate(p.token);
  if (!auth) return signedOut_();
  var me = auth.person.id;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && typeof p.id !== 'string') return invalid_('Unknown task.');
  if (isNew && (typeof p.projectId !== 'string' || !p.projectId)) return invalid_('Unknown project.', 'projectId');
  var title = cleanLine_(p.title, TITLE_MAX);
  if (!title) return invalid_('Please give the task a title.', 'title');
  if (reservedTestText_(title)) return reservedFail_('title');
  var notesRaw = optStr_(p.notes);
  if (notesRaw === null) return invalid_('Notes must be text.', 'notes');
  var notes = cleanText_(notesRaw, TEXT_MAX);
  var dueDate = optStr_(p.dueDate);
  if (dueDate === null || (dueDate.trim() && !validYmd_(dueDate.trim()))) {
    return invalid_('Due date must be a date (YYYY-MM-DD) or blank.', 'dueDate');
  }
  dueDate = dueDate.trim();
  var status = optStr_(p.status);
  if (status === null || (status && TASK_STATUSES.indexOf(status) === -1)) {
    return invalid_('Status must be open, waiting or done.', 'status');
  }
  var assigneeId = optStr_(p.assigneeId);
  if (assigneeId === null) return invalid_('Unknown assignee.', 'assigneeId');
  var parentIn = p.parentId === undefined ? undefined : optStr_(p.parentId);
  if (parentIn === null) return invalid_('Unknown parent task.', 'parentId');

  var mail = null;
  var result = withLock_(function () {
    var d = projectData_();
    var row = null;
    if (!isNew) {
      row = findById_(d.tasks, p.id);
      if (!row) return fail_('not-found', 'That task was not found. It may have been deleted.');
    }
    var pr = findById_(d.projects, isNew ? p.projectId : row.projectId);
    if (!pr) return fail_('not-found', 'That project was not found.');
    if (!canOpenProject_(pr, auth, d.tasks)) return fail_('forbidden', PROJECT_NOT_YOURS);
    if (projectStatus_(pr.status) === 'archived') return invalid_('This project is archived. Make it active to change its tasks.');
    var canEdit = canEditProject_(pr, auth);
    var parentId = isNew ? (parentIn || '') : (parentIn === undefined ? (row.parentId || '') : parentIn);
    var parent = parentId ? findById_(d.tasks, parentId) : null;

    // Explicit permission check for people who aren't the owner or an elder.
    if (!canEdit) {
      if (!isNew) return fail_('forbidden', TASK_EDIT_FORBIDDEN);
      if (!parent || parent.parentId || parent.projectId !== pr.id || parent.assigneeId !== me ||
          (assigneeId !== '' && assigneeId !== me)) {
        return fail_('forbidden', SUBTASK_FORBIDDEN);
      }
    }
    // Assignee: '' or an active person (an unchanged inactive assignee may stay on an edit).
    if (assigneeId && (isNew || assigneeId !== row.assigneeId) && !assigneeOk_(d.peopleById, assigneeId)) {
      return invalid_('Pick someone who is active on the hub.', 'assigneeId');
    }
    // 1-level-deep subtasks (spec Part 5).
    if (parentId) {
      if (!parent) return invalid_('That parent task was not found.', 'parentId');
      if (parent.parentId) return invalid_('Subtasks can’t have their own subtasks.', 'parentId');
      if (parent.projectId !== pr.id) return invalid_('The parent task is in a different project.', 'parentId');
      if (!isNew && parentId === row.id) return invalid_('A task can’t be its own subtask.', 'parentId');
      if (!isNew && parentId !== (row.parentId || '') &&
          d.tasks.some(function (t) { return t.parentId === row.id; })) {
        return invalid_('This task has subtasks, so it can’t become a subtask.', 'parentId');
      }
    }

    var now = isoNow_();
    var oldStatus = isNew ? '' : taskStatus_(row.status);
    var newStatus = status || (isNew ? 'open' : oldStatus);
    var doneAt = newStatus === 'done' ? (oldStatus === 'done' ? row.doneAt : now) : '';
    var oldAssignee = isNew ? '' : (row.assigneeId || '');
    var prevNotified = isNew ? '' : (row.notifiedAssigneeId || '');
    var tokens = [parentId ? 'subtask' : ''];
    if (isNew || newStatus !== oldStatus) tokens.push('status=' + newStatus);
    if (assigneeId !== oldAssignee) tokens.push(assigneeId ? 'assigned' : 'unassigned');

    var fields = { parentId: parentId, title: title, notes: notes, assigneeId: assigneeId,
      notifiedAssigneeId: assigneeId,            // always set on assign (even self/opt-out); '' when unassigned
      dueDate: dueDate, status: newStatus, doneAt: doneAt, updatedAt: now };
    var saved;
    if (isNew || parentId !== (row.parentId || '')) fields.order = nextOrder_(d, pr.id, parentId);
    if (isNew) {
      var obj = { id: Utilities.getUuid(), projectId: pr.id, deletedAt: '', createdAt: now };
      Object.keys(fields).forEach(function (k) { obj[k] = fields[k]; });
      var rowNum = appendRow_('Tasks', obj);
      saved = asStored_('Tasks', obj, rowNum);
      d.tasksT.rows.push(saved);
    } else {
      updateRow_(d.tasksT, row, fields);
      saved = row;
    }
    refreshTasks_(d);
    updateRow_(d.projectsT, pr, { updatedAt: now });
    log_(me, isNew ? 'task.add' : 'task.update', 'task', saved.id, assigneeId, detail_(tokens, title), pr.id);

    // Spec Part 7 send rules (the quota check happens right before sending, outside the lock).
    if (assigneeId && assigneeId !== me && assigneeId !== prevNotified) {
      var who = d.peopleById[assigneeId];
      mail = {
        to: who ? normEmail_(who.email) : '',
        ok: !!(who && bool_(who.active) && bool_(who.assignmentEmails)),
        firstName: who ? String(who.name).split(' ')[0] : '',
        taskTitle: title, parentTitle: parent ? parent.title : '', projectTitle: pr.title, projectId: pr.id,
        dueDate: dueDate, actorName: auth.person.name
      };
    }
    var out = projectDetail_(pr, d, auth);
    out.ok = true;
    out.task = publicTask_(saved, d, auth, canEdit);
    out.email = 'none';
    return out;
  });

  if (result.ok && mail) result.email = mail.ok ? sendAssignmentEmail_(mail) : 'off';
  return result;
}

/** Next order value in (projectId, parentId): max + 1 over every row in that group (deleted rows included). */
function nextOrder_(d, projectId, parentId) {
  var max = 0;
  d.tasksT.rows.forEach(function (t) {
    if (t.projectId === projectId && (t.parentId || '') === parentId) max = Math.max(max, toInt_(t.order));
  });
  return max + 1;
}

/**
 * updateTaskStatus {token, id, status} → {project, tasks, task}. Field-whitelisted: only status (and doneAt) change.
 * Allowed for the task's assignee, the project owner and elders.
 */
function updateTaskStatus_(p) {
  var auth = authenticate(p.token);
  if (!auth) return signedOut_();
  if (typeof p.id !== 'string' || !p.id) return invalid_('Unknown task.');
  if (typeof p.status !== 'string' || TASK_STATUSES.indexOf(p.status) === -1) {
    return invalid_('Status must be open, waiting or done.', 'status');
  }
  var me = auth.person.id;
  return withLock_(function () {
    var d = projectData_();
    var row = findById_(d.tasks, p.id);
    if (row && row.parentId && !findById_(d.tasks, row.parentId)) row = null;   // orphan subtask = deleted
    if (!row) return fail_('not-found', 'That task was not found. It may have been deleted.');
    var pr = findById_(d.projects, row.projectId);
    if (!pr) return fail_('not-found', 'That project was not found.');
    if (!canOpenProject_(pr, auth, d.tasks)) return fail_('forbidden', PROJECT_NOT_YOURS);
    var canEdit = canEditProject_(pr, auth);
    if (!canEdit && !(row.assigneeId && row.assigneeId === me)) {
      return fail_('forbidden', 'Only the person it is assigned to, the project owner and elders can change its status.');
    }
    if (projectStatus_(pr.status) === 'archived') return invalid_('This project is archived. Make it active to change its tasks.');
    var now = isoNow_();
    var oldStatus = taskStatus_(row.status);
    if (p.status !== oldStatus) {
      updateRow_(d.tasksT, row, { status: p.status, doneAt: p.status === 'done' ? now : '', updatedAt: now });
      updateRow_(d.projectsT, pr, { updatedAt: now });
      log_(me, 'task.status', 'task', row.id, row.assigneeId, detail_([row.parentId ? 'subtask' : '', 'status=' + p.status], row.title), pr.id);
    }
    var out = projectDetail_(pr, d, auth);
    out.ok = true;
    out.task = publicTask_(row, d, auth, canEdit);
    return out;
  });
}

/**
 * deleteTask {token, id} → {project, tasks, deleted}. Owner or elder. Soft delete; cascades to the task's subtasks.
 * An archived project's tasks are frozen, exactly as in saveTask (security batch 1).
 */
function deleteTask_(p) {
  var auth = authenticate(p.token);
  if (!auth) return signedOut_();
  if (typeof p.id !== 'string' || !p.id) return invalid_('Unknown task.');
  return withLock_(function () {
    var d = projectData_();
    var row = findById_(d.tasks, p.id);
    if (!row) return fail_('not-found', 'That task was not found. It may have been deleted.');
    var pr = findById_(d.projects, row.projectId);
    if (!pr) return fail_('not-found', 'That project was not found.');
    if (!canOpenProject_(pr, auth, d.tasks)) return fail_('forbidden', PROJECT_NOT_YOURS);
    if (projectStatus_(pr.status) === 'archived') return invalid_('This project is archived. Make it active to change its tasks.');
    if (!canEditProject_(pr, auth)) return fail_('forbidden', TASK_EDIT_FORBIDDEN);
    var now = isoNow_();
    var n = 0;
    d.tasks.forEach(function (t) {
      if (t.id === row.id || t.parentId === row.id) {
        updateRow_(d.tasksT, t, { deletedAt: now, updatedAt: now });
        n++;
      }
    });
    refreshTasks_(d);
    updateRow_(d.projectsT, pr, { updatedAt: now });
    log_(auth.person.id, 'task.delete', 'task', row.id, row.assigneeId,
      detail_([row.parentId ? 'subtask' : '', n > 1 ? 'subtasks=' + (n - 1) : ''], row.title), pr.id);
    var out = projectDetail_(pr, d, auth);
    out.ok = true;
    out.deleted = n;
    return out;
  });
}

/**
 * getUpdates {token} → {updates, today}. Reads only the last 500 Log rows; keeps targetType project|task rows whose
 * projectId is a project the caller can see right now (never archived; never person/device/settings/design/event rows);
 * returns the newest 50. Names and titles are resolved from the current rows; emails never appear.
 */
function getUpdates_(p) {
  var g = requireProjectArea_(p);
  if (g.error) return g.error;
  var d = g.d;
  var visible = {};
  d.projects.forEach(function (pr) { if (canSeeProject_(pr, g.auth, d.tasks)) visible[pr.id] = pr; });
  var taskById = indexById_(d.tasksT.rows.filter(function (t) { return t.id; }));
  var rows = readLogTail_(UPDATES_SCAN_ROWS).filter(function (r) {
    return (r.targetType === 'project' || r.targetType === 'task') && !!visible[r.projectId];
  });
  rows.sort(function (a, b) { return (parseMs_(b.at) - parseMs_(a.at)) || (b._row - a._row); });
  var updates = rows.slice(0, UPDATES_MAX).map(function (r) {
    var detail = String(r.detail || '');
    var at = detail.indexOf('title=');
    var tokens = (at === -1 ? detail : detail.slice(0, at)).split(';')
      .map(function (s) { return s.trim(); }).filter(Boolean);
    var loggedTitle = at === -1 ? '' : detail.slice(at + 6);
    var statusTok = tokens.filter(function (s) { return s.indexOf('status=') === 0; })[0];
    var pr = visible[r.projectId];
    var t = r.targetType === 'task' ? taskById[r.targetId] : null;
    var actor = personRef_(d.peopleById, r.actorId);
    var asg = r.affectedPersonId ? personRef_(d.peopleById, r.affectedPersonId) : null;
    return {
      id: r.id,
      at: r.at,
      action: r.action,
      kind: r.targetType,
      targetId: r.targetId,
      projectId: r.projectId,
      projectTitle: pr.title,
      title: r.targetType === 'project' ? pr.title : (t ? t.title : loggedTitle),
      subtask: tokens.indexOf('subtask') !== -1,
      status: statusTok ? statusTok.slice(7) : '',
      assigned: tokens.indexOf('assigned') !== -1,
      unassigned: tokens.indexOf('unassigned') !== -1,
      ownerChanged: tokens.indexOf('owner') !== -1,
      actorId: r.actorId,
      actorName: actor.name,
      personId: asg ? asg.id : '',
      personName: asg ? asg.name : ''
    };
  });
  return { ok: true, updates: updates, today: todayIn_(hubTimezone_()) };
}

/** The last n Log rows (lock-free read of just that range). */
function readLogTail_(n) {
  var sheet = getSheet_('Log');
  var headers = TABS.Log;
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var start = Math.max(2, last - n + 1);
  var values = sheet.getRange(start, 1, last - start + 1, headers.length).getValues();
  return values.map(function (v, i) {
    var obj = { _row: start + i };
    for (var c = 0; c < headers.length; c++) obj[headers[c]] = readCell_(v[c]);
    return obj;
  }).filter(function (r) { return r.id; });
}

/* ---- Assignment emails (spec Part 7) ---- */

/** Link base for emails: Settings.app_url when it is a real https page URL, else the GitHub Pages address. */
function appUrl_() {
  var u = String(setting_('app_url', '') || '').trim().replace(/#.*$/, '');
  // The Apps Script /exec URL is not the app; never send people there.
  if (!/^https:\/\/[^\s<>"'`]+$/i.test(u) || /script\.google(usercontent)?\.com/i.test(u)) u = DEFAULT_APP_URL;
  return u;
}

/** Remaining daily email quota (TEST_MODE: TEST_MAIL_QUOTA), or null if Google won't say. */
function mailQuota_() {
  if (TEST_MODE) return TEST_MAIL_QUOTA;
  try {
    return MailApp.getRemainingDailyQuota();
  } catch (e) {
    console.error('mailQuota_: ' + e);
    return null;
  }
}

/**
 * Sends one "New task" email. Returns 'sent' | 'paused' (quota below 300 — sign-in codes come first) | 'failed'.
 * Never throws: an email problem must never fail a task save.
 */
function sendAssignmentEmail_(m) {
  try {
    if (!isEmail_(m.to)) return 'failed';
    var q = mailQuota_();
    if (q === null || q < QUOTA_WARN_BELOW) {
      console.log('Assignment email paused: daily email quota is low (' + q + ' left).');
      return 'paused';
    }
    var appName = appName_();
    var due = m.dueDate ? Utilities.formatDate(new Date(m.dueDate + 'T12:00:00Z'), 'UTC', 'EEE, MMM d, yyyy') : 'No due date';
    var lines = [
      'Hi ' + (m.firstName || 'there') + ',',
      '',
      m.actorName + ' assigned you a task in ' + appName + '.',
      '',
      'Project: ' + m.projectTitle,
      'Task: ' + m.taskTitle
    ];
    if (m.parentTitle) lines.push('Part of: ' + m.parentTitle);
    lines.push('Due: ' + due, 'Assigned by: ' + m.actorName, '',
      'Open ' + appName + ' from your Home Screen to view this task (or open in browser: ' +
      appUrl_() + '#project/' + m.projectId + ').');
    sendEmail_(m.to, 'New task: ' + m.taskTitle, lines.join('\n'));
    return 'sent';
  } catch (e) {
    console.error('Assignment email failed: ' + e);
    return 'failed';
  }
}

/* ------------------------------------------------------------------ */
/* Planning Center feed (Cristian, Dec 10 2026)                         */
/* Read-only copy of the church's Planning Center calendar into Events. */
/* The token is read from Script Properties and never logged or stored. */
/* ------------------------------------------------------------------ */

var PC_FIELDS = ['title', 'date', 'startTime', 'endTime', 'location', 'notes'];

/**
 * Run ONCE from the editor (Run › setupPlanningCenterSync) after adding PC_APP_ID and PC_SECRET under
 * Project Settings › Script properties. Removes any existing syncPlanningCenter trigger, creates one hourly trigger,
 * then runs one sync straight away and logs the counts.
 */
function setupPlanningCenterSync() {
  if (!pcCredentials_()) {
    console.log('Planning Center: NOT set up. Add PC_APP_ID and PC_SECRET under Project Settings › Script properties, ' +
      'then run setupPlanningCenterSync again.');
    return 'not configured';
  }
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncPlanningCenter') { ScriptApp.deleteTrigger(t); removed++; }
  });
  ScriptApp.newTrigger('syncPlanningCenter').timeBased().everyHours(1).create();
  console.log('Planning Center: hourly sync trigger created' + (removed ? ' (replaced ' + removed + ' old trigger' +
    (removed === 1 ? '' : 's') + ').' : '.'));
  console.log('Planning Center: running the first sync now…');
  var r = syncPlanningCenter();
  if (r && r.ok && !r.skipped) {
    console.log('Planning Center: it worked. ' + r.fetched + ' events from Planning Center between ' + r.from + ' and ' +
      r.to + ': ' + r.inserted + ' added, ' + r.updated + ' updated, ' + r.deleted + ' removed, ' + r.unchanged +
      ' unchanged. It will now sync every hour.');
  } else {
    console.log('Planning Center: the first sync did not finish (the hub was busy). The hourly trigger will try again.');
  }
  return r;
}

/**
 * Hourly trigger target (also safe to run by hand). Missing Script Properties → one log line, no error.
 * Any Planning Center/HTTP error → one log line, no Sheet changes, and the error is rethrown so Apps Script's
 * trigger-failure email tells Cristian. Returns {ok, skipped?, from, to, fetched, inserted, updated, deleted, unchanged}.
 */
function syncPlanningCenter() {
  var r;
  if (!TEST_MODE) remindQuestions_();   // Thursday reminder for discussion questions (does nothing at any other time)
  try {
    r = syncPlanningCenter_();
  } catch (err) {
    console.error('syncPlanningCenter: failed, nothing changed. ' + (err && err.message ? err.message : err));
    throw err;
  }
  if (r.skipped) return r;
  if (!r.ok) {
    console.error('syncPlanningCenter: the hub was busy, nothing changed; the next run will catch up.');
    return r;
  }
  console.log('syncPlanningCenter: window ' + r.from + '..' + r.to + ' fetched=' + r.fetched + ' inserted=' + r.inserted +
    ' updated=' + r.updated + ' deleted=' + r.deleted + ' unchanged=' + r.unchanged);
  return r;
}

function syncPlanningCenter_() {
  var creds = pcCredentials_();
  if (!creds) {
    console.log('syncPlanningCenter: skipped (PC_APP_ID / PC_SECRET not set in Script properties).');
    return { ok: true, skipped: true };
  }
  if (!ensureTab_('Events')) return busy_();
  var tz = hubTimezone_();
  var today = todayIn_(tz);
  var from = addDaysYmd_(today, -PC_SYNC_PAST_DAYS);
  var to = addDaysYmd_(today, PC_SYNC_AHEAD_DAYS);

  // Ask for one extra UTC day on each side, then keep only instances whose LOCAL date (Settings.timezone) is in
  // from..to — so the window is exact in the hub's timezone without any offset arithmetic.
  var q = function (k, v) { return encodeURIComponent(k) + '=' + encodeURIComponent(v); };
  // Top-level event_instances: Planning Center has no /calendars/{id}/event_instances edge (it 404s),
  // and Trinity has exactly one calendar, so the window query is the whole church calendar.
  var url = PC_API_BASE + '/event_instances?' + [
    q('where[starts_at][gte]', addDaysYmd_(from, -1) + 'T00:00:00Z'),
    q('where[starts_at][lte]', addDaysYmd_(to, 1) + 'T23:59:59Z'),
    q('filter', 'not_canceled'),
    q('per_page', String(PC_PER_PAGE)),
    q('order', 'starts_at')
  ].join('&');

  // Fetch every page first (outside the lock). Any failure throws before a single Sheet write.
  var instances = [];
  for (var pages = 0; url; pages++) {
    if (pages >= PC_MAX_PAGES) throw new Error('more than ' + PC_MAX_PAGES + ' pages from Planning Center; stopped.');
    var page = fetchJson_(url, creds);
    if (!page || !Array.isArray(page.data)) throw new Error('unexpected reply from Planning Center.');
    instances = instances.concat(page.data);
    url = page.links && typeof page.links.next === 'string' ? page.links.next : '';
  }

  var mapped = {};
  var order = [];
  instances.forEach(function (inst) {
    var ev = mapPcInstance_(inst, tz);
    if (!ev || ev.date < from || ev.date > to || mapped[ev.externalId]) return;
    mapped[ev.externalId] = ev;
    order.push(ev.externalId);
  });

  var counts = withLock_(function () { return upsertPcEvents_(mapped, order, from, to); });
  if (counts.ok) { counts.from = from; counts.to = to; }
  return counts;
}

/**
 * One Planning Center event instance → Events fields (or null if unusable). Times are converted from UTC to
 * Settings.timezone. all_day_event → blank start/end. An end on a later local date (multi-day event) → blank endTime,
 * so endTime ≥ startTime always holds. location null → "". notes always "".
 */
function mapPcInstance_(inst, tz) {
  if (!inst || inst.id === undefined || inst.id === null || inst.id === '') return null;
  var a = inst.attributes || inst;
  var start = new Date(String(a.starts_at || ''));
  if (isNaN(start.getTime())) return null;
  var allDay = a.all_day_event === true;
  var end = a.ends_at ? new Date(String(a.ends_at)) : null;
  var date = Utilities.formatDate(start, tz, 'yyyy-MM-dd');
  var endTime = '';
  if (!allDay && end && !isNaN(end.getTime()) && end.getTime() > start.getTime() &&
      Utilities.formatDate(end, tz, 'yyyy-MM-dd') === date) {
    endTime = Utilities.formatDate(end, tz, 'HH:mm');
  }
  return {
    externalId: String(inst.id).slice(0, 100),
    title: cleanLine_(String(a.name == null ? '' : a.name), TITLE_MAX) || 'Untitled event',
    date: date,
    startTime: allDay ? '' : Utilities.formatDate(start, tz, 'HH:mm'),
    endTime: endTime,
    location: cleanLine_(a.location == null ? '' : String(a.location), LOCATION_MAX),
    notes: ''
  };
}

/**
 * Upsert by externalId. Call inside the lock. Only synced rows (source "planningcenter") are ever read for matching
 * or changed; manual rows are never touched. Inserts new instances, updates changed fields (reviving a soft-deleted
 * row that came back), and soft-deletes synced rows dated inside from..to whose instance was not returned.
 */
function upsertPcEvents_(mapped, order, from, to) {
  var table = readTable_('Events');
  var now = isoNow_();
  var counts = { ok: true, fetched: order.length, inserted: 0, updated: 0, deleted: 0, unchanged: 0 };
  var byExt = {};
  table.rows.forEach(function (r) {
    if (!r.id || !isSyncedEvent_(r) || !pcRowInScope_(r)) return;
    var ext = String(r.externalId || '').replace(/^'/, '');
    if (!ext) return;
    var cur = byExt[ext];
    if (!cur || (cur.deletedAt && !r.deletedAt)) byExt[ext] = r;   // prefer a live row
  });

  var fresh = [];
  var seen = {};
  order.forEach(function (ext) {
    var ev = mapped[ext];
    seen[ext] = true;
    var row = byExt[ext];
    if (!row) {
      var obj = { id: Utilities.getUuid(), createdBy: '', createdAt: now, updatedAt: now, deletedAt: '',
        source: PC_SOURCE, externalId: ext };
      PC_FIELDS.forEach(function (k) { obj[k] = ev[k]; });
      fresh.push(obj);
      counts.inserted++;
      return;
    }
    var patch = {};
    PC_FIELDS.forEach(function (k) { if (!sameCell_(row[k], ev[k])) patch[k] = ev[k]; });
    if (row.deletedAt) patch.deletedAt = '';
    if (Object.keys(patch).length) {
      patch.updatedAt = now;
      updateRow_(table, row, patch);
      counts.updated++;
    } else {
      counts.unchanged++;
    }
  });

  Object.keys(byExt).forEach(function (ext) {
    var row = byExt[ext];
    if (seen[ext] || row.deletedAt) return;
    var d = ymd_(row.date);
    if (!d || d < from || d > to) return;            // outside the window: Planning Center wasn't asked about it
    updateRow_(table, row, { deletedAt: now, updatedAt: now });
    counts.deleted++;
  });

  appendRows_('Events', fresh);
  return counts;
}

/**
 * Which synced rows a sync may touch: live runs ignore __test__ rows and runTests touches only __test__ rows,
 * so a test sync can never soft-delete the real Planning Center rows (and the hourly trigger never sees test rows).
 */
function pcRowInScope_(r) {
  var isTestRow = String(r.externalId || '').indexOf(TEST_PREFIX) === 0;
  return TEST_MODE ? isTestRow : !isTestRow;
}

/** Stored cell vs the value we would write (safeCell_ may add a leading ' that the Sheet can strip). */
function sameCell_(stored, value) {
  var s = safeCell_(value);
  stored = String(stored == null ? '' : stored);
  return stored === s || stored === s.replace(/^'/, '');
}

/** PC_APP_ID + PC_SECRET from Script Properties, or null if either is missing. TEST_MODE: TEST_PC_CREDS (fake). */
function pcCredentials_() {
  if (TEST_MODE) return TEST_PC_CREDS;
  var props = PropertiesService.getScriptProperties();
  var appId = String(props.getProperty('PC_APP_ID') || '').trim();
  var secret = String(props.getProperty('PC_SECRET') || '').trim();
  return appId && secret ? { appId: appId, secret: secret } : null;
}

/**
 * GET a Planning Center JSON page (Basic auth). Only api.planningcenteronline.com URLs get the credentials.
 * TEST_MODE: never touches the network — records the URL and serves TEST_PC_PAGES[offset / per_page].
 * Errors carry the HTTP status only (never the token or the response body).
 */
function fetchJson_(url, creds) {
  if (String(url).indexOf('https://api.planningcenteronline.com/') !== 0) {
    throw new Error('refusing to send Planning Center credentials to another host.');
  }
  if (TEST_MODE) {
    TEST_PC_FETCHES.push(url);
    var m = /[?&]offset=(\d+)/.exec(url);
    var page = TEST_PC_PAGES[m ? Math.floor(Number(m[1]) / PC_PER_PAGE) : 0];
    return page ? JSON.parse(JSON.stringify(page)) : { data: [], links: {} };
  }
  var res = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: {
      Authorization: 'Basic ' + Utilities.base64Encode(creds.appId + ':' + creds.secret),
      Accept: 'application/json'
    },
    muteHttpExceptions: true,
    followRedirects: false
  });
  var code = res.getResponseCode();
  if (code !== 200) {
    throw new Error('Planning Center answered HTTP ' + code +
      (code === 401 || code === 403 ? ' (check PC_APP_ID / PC_SECRET in Script properties).' : '.'));
  }
  return JSON.parse(res.getContentText());
}

/* ------------------------------------------------------------------ */
/* Part 2: Community Groups (Cristian, Dec 10 2026)                     */
/* The old Community Groups app's data and screens become the hub's     */
/* Community Groups area. Rules baked in here:                          */
/*  - Roles grant access (elder, group_leader). Group membership is     */
/*    ONLY an explicit CgMembers row; no role change ever creates one,  */
/*    and creating a group never makes its creator a member.            */
/*  - "My group" = a live group the caller has a CgMembers row in.      */
/*    Elders browsing any other group get that group's own name.        */
/*  - Groups are added / edited / archived in the app; there is no      */
/*    fixed group list or count anywhere.                               */
/*  - No lessons, quizzes or progress: old lesson text can only become  */
/*    read-only guide pages (CgGuide kind "page").                      */
/* ------------------------------------------------------------------ */

var CG_AREA_ROLES = ['elder', 'group_leader'];          // see the area at all (same as AREAS)
var CG_ADMIN_ROLES = ['elder'];                         // every group + admin (groups, assignments, guide, guests)
var CG_TEAM_ROLES = ['leader', 'support', 'connector', 'member'];   // member = plain participant, no team duties
var CG_MANAGE_TEAM_ROLES = ['leader', 'support', 'connector'];     // may manage people + guests (security batch 1)
var CG_ASSIGN_TEAM_ROLES = ['leader'];                              // non-elders who may assign team roles from the family list (widen here only)
var CG_SET_ROLES = ['leader', 'support', 'connector', 'member', 'none'];   // cgSetFamilyRole teamRole allowlist ("none" = remove)
var CG_PLACE_MAX_PER_HOUR = 15;                                     // cgPlace rate limit per non-elder (security batch 1)
var CG_MEMBER_MAX_PER_HOUR = 10;                                    // cgSetFamilyRole: new CgMembers rows per non-elder per hour
var CG_TEAM_RANK = { leader: 0, support: 1, connector: 2, member: 3 };
var CG_PLACEMENT_STATUSES = ['committed', 'reached', 'notnow'];
var CG_GUEST_STATUSES = ['new', 'reached', 'came'];
var CG_GUIDE_KINDS = ['page', 'link'];                  // page = readable guide page; link = material (Drive / web link)
var CG_TABS = ['CgGroups', 'CgMembers', 'CgHouseholds', 'CgHouseholdPeople', 'CgPlacements', 'CgGuests', 'CgGuide',
  'CgQuestions', 'CgLegacyLeaders'];
var CG_GROUP_NAME_MAX = 60;
var CG_FIELD_MAX = 80;                                  // meets, area, guest name/area/usher
var CG_CONTACT_MAX = 120;
var CG_NOTE_MAX = 500;
var CG_GUIDE_TITLE_MAX = 120;
var CG_GUIDE_SUB_MAX = 200;
var CG_BODY_MAX = 20000;                                // = CELL_MAX.CgGuide.body
var CG_MY_GROUP_LABEL = 'My group';
var CG_FORBIDDEN = 'Community Groups is for elders and group leaders.';
var CG_ADMIN_FORBIDDEN = 'Only elders can do that in Community Groups.';
var CG_NOT_YOUR_GROUP = 'You can only open the groups you belong to.';
var CG_GROUP_GONE = 'That group was not found. It may have been removed.';
var CG_GROUP_EDIT_FORBIDDEN = 'Only elders and the group’s leader can change the group’s name and meeting details.';
var CG_MANAGE_FORBIDDEN = 'Only the group’s leaders, support leaders and connectors (and elders) can change who is in the group or its guests.';
var CG_ASSIGN_FORBIDDEN = 'Only elders and the group’s leader can give people a role in the group.';
var CG_LEADER_SEAT_FORBIDDEN = 'Only elders can make someone a leader, or change a leader.';
var CG_SELF_FORBIDDEN = 'You can’t change your own role. Ask an elder.';
var CG_ELDER_ROW_FORBIDDEN = 'Elders’ roles can only be changed by an elder.';
var CG_NO_EMAIL = 'There is no email for them on the church list. Ask an elder to link their hub account.';
var CG_SHARED_EMAIL = 'That email is shared by more than one person on the church list. Ask an elder to link their hub account.';
var CG_ACCOUNT_OFF = 'Their hub account is turned off. An elder can turn it back on in Admin.';
var CG_DUPLICATE_NAME = 'There’s already a hub account with this name; ask an elder to link it.';
var CG_CHILD_REFUSED = 'Children don’t get hub accounts or roles.';
var CG_NOT_IN_GROUP_LIST = 'That person is not in this group’s family list.';
var CG_MEMBER_RATE = 'You’ve given a lot of roles in the last hour. Please wait a little and try again.';

/** Stored text as it was typed: strips the ' that safeCell_ adds in front of a formula-like value (display only). */
function unq_(v) {
  var s = String(v == null ? '' : v);
  return /^'[\s]*[=+\-@]/.test(s) ? s.slice(1) : s;
}

function cgIdOk_(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 100;
}

function cgByName_(a, b) {
  var x = String(a.name || '').toLowerCase();
  var y = String(b.name || '').toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

function cgTeamRole_(v) {
  var s = status_(v);
  return CG_TEAM_ROLES.indexOf(s) === -1 ? 'member' : s;
}

function cgPlacementStatus_(v) {
  var s = status_(v);
  return CG_PLACEMENT_STATUSES.indexOf(s) === -1 ? 'reached' : s;
}

function cgGuestStatus_(v) {
  var s = status_(v);
  return CG_GUEST_STATUSES.indexOf(s) === -1 ? 'new' : s;
}

function cgSortGroups_(a, b) {
  return (toInt_(a.order) - toInt_(b.order)) || cgByName_(a, b) || (a._row - b._row);
}

/** Creates any missing Community Groups tab (lock-free once they exist). False only if the lock was busy. */
function ensureCgTabs_() {
  for (var i = 0; i < CG_TABS.length; i++) if (!ensureTab_(CG_TABS[i])) return false;
  return true;
}

/** Authenticates, requires an area role (elder or group_leader), and makes sure the tabs exist. {auth} or {error}. */
function requireCg_(p) {
  var g = requireRoles_(p, CG_AREA_ROLES, CG_FORBIDDEN);
  if (g.error) return g;
  if (!ensureCgTabs_()) return { error: busy_() };
  return g;
}

/** requireCg_ + elder. */
function requireCgAdmin_(p) {
  var g = requireCg_(p);
  if (g.error) return g;
  if (!hasAnyRole_(g.auth.roles, CG_ADMIN_ROLES)) return { error: fail_('forbidden', CG_ADMIN_FORBIDDEN) };
  return g;
}

/**
 * One read of groups, team assignments and People. d.mine = {groupId: teamRole} for the caller's LIVE memberships
 * (explicit CgMembers rows only — never derived from roles). Placements / guests / households load on demand.
 */
function cgLoad_(auth) {
  var d = { auth: auth, me: auth.person.id, elder: hasAnyRole_(auth.roles, CG_ADMIN_ROLES) };
  d.groupsT = readTable_('CgGroups');
  d.membersT = readTable_('CgMembers');
  d.peopleT = readTable_('People');      // kept so a write action can update a People row (cgSetFamilyRole)
  d.people = d.peopleT.rows;
  d.peopleById = indexById_(d.people);
  cgDerive_(d);
  return d;
}

/** Recomputes the live views of every loaded table (after a write changed a row in memory). */
function cgDerive_(d) {
  d.groups = d.groupsT.rows.filter(function (r) { return r.id; });
  d.liveGroups = d.groups.filter(function (r) { return !r.archivedAt; });
  d.groupById = indexById_(d.liveGroups);
  d.members = d.membersT.rows.filter(function (m) { return m.id && !m.removedAt && !!d.groupById[m.groupId]; });
  d.mine = {};
  d.members.forEach(function (m) {
    if (m.personId !== d.me) return;
    var cur = d.mine[m.groupId];
    var role = cgTeamRole_(m.teamRole);
    if (!cur || CG_TEAM_RANK[role] < CG_TEAM_RANK[cur]) d.mine[m.groupId] = role;
  });
  if (d.placementsT) {
    // A placement counts only while its group is live: archiving a group frees its families in the picker.
    d.placements = d.placementsT.rows.filter(function (r) { return r.id && !r.removedAt && !!d.groupById[r.groupId]; });
  }
  if (d.guestsT) {
    d.guests = d.guestsT.rows.filter(function (r) { return r.id && !r.deletedAt && !!d.groupById[r.groupId]; });
  }
  if (d.householdsT) {
    d.households = d.householdsT.rows.filter(function (r) { return r.id && !r.removedAt; });
    d.householdById = indexById_(d.households);
    d.hhPeople = {};
    d.hhPeopleT.rows.forEach(function (x) {
      if (!x.id || x.removedAt || !x.householdId) return;
      (d.hhPeople[x.householdId] = d.hhPeople[x.householdId] || []).push(x);
    });
    Object.keys(d.hhPeople).forEach(function (k) {
      d.hhPeople[k].sort(function (a, b) { return (toInt_(a.order) - toInt_(b.order)) || (a._row - b._row); });
    });
  }
}

function cgLoadPlacements_(d) {
  if (!d.placementsT) { d.placementsT = readTable_('CgPlacements'); cgDerive_(d); }
}

function cgLoadGuests_(d) {
  if (!d.guestsT) { d.guestsT = readTable_('CgGuests'); cgDerive_(d); }
}

function cgLoadHouseholds_(d) {
  if (!d.householdsT) {
    d.householdsT = readTable_('CgHouseholds');
    d.hhPeopleT = readTable_('CgHouseholdPeople');
    cgDerive_(d);
  }
}

/** Elders see every live group; everyone else only the groups they belong to (explicit membership). */
function cgCanSee_(d, groupId) {
  return d.elder || !!d.mine[groupId];
}

/** Group name / meeting details: elders, or the group's own leader (as in the old app). */
function cgCanEditDetails_(d, groupId) {
  return d.elder || d.mine[groupId] === 'leader';
}

/**
 * Manage a group's people and guests (picker, place, status, remove, guests): elders, or the group's leader, support
 * leader or connector. A plain team "member" can only view the group, without contact details or guest notes.
 */
function cgCanManage_(d, groupId) {
  return d.elder || CG_MANAGE_TEAM_ROLES.indexOf(d.mine[groupId] || '') !== -1;
}

/**
 * Give people a team role from the family list (cgSetFamilyRole): elders, or the group's own leader. Support leaders
 * and connectors manage people and guests but never assign roles (CG_ASSIGN_TEAM_ROLES; widen it there).
 */
function cgCanAssign_(d, groupId) {
  return d.elder || CG_ASSIGN_TEAM_ROLES.indexOf(d.mine[groupId] || '') !== -1;
}

/** null when the caller may manage groupId; otherwise the forbidden reply (not in the group vs only a member). */
function cgManageError_(d, groupId) {
  if (!cgCanSee_(d, groupId)) return fail_('forbidden', CG_NOT_YOUR_GROUP);
  if (!cgCanManage_(d, groupId)) return fail_('forbidden', CG_MANAGE_FORBIDDEN);
  return null;
}

function cgPersonName_(d, id, fallback) {
  var r = id ? d.peopleById[id] : null;
  return r ? r.name : (fallback || '');
}

/** Team of a live group: explicit assignments only, leaders first. */
function cgTeam_(d, groupId) {
  return d.members.filter(function (m) { return m.groupId === groupId; }).map(function (m) {
    var r = d.peopleById[m.personId];
    return { id: m.id, personId: m.personId, name: r ? r.name : 'Unknown', active: !!(r && bool_(r.active)),
      teamRole: cgTeamRole_(m.teamRole) };
  }).sort(function (a, b) { return (CG_TEAM_RANK[a.teamRole] - CG_TEAM_RANK[b.teamRole]) || cgByName_(a, b); });
}

/**
 * Group card / header. label = "My group" only when the caller has a live membership in it; otherwise the group's own
 * name (an elder's admin view). counts need placements + guests loaded.
 */
function cgGroupSummary_(g, d) {
  var counts = { committed: 0, reached: 0, notnow: 0, newGuests: 0 };
  (d.placements || []).forEach(function (p) { if (p.groupId === g.id) counts[cgPlacementStatus_(p.status)]++; });
  (d.guests || []).forEach(function (x) { if (x.groupId === g.id && cgGuestStatus_(x.status) === 'new') counts.newGuests++; });
  var mine = !g.archivedAt && !!d.mine[g.id];
  return {
    id: g.id,
    name: unq_(g.name),
    meets: unq_(g.meets),
    area: unq_(g.area),
    order: toInt_(g.order),
    archived: !!g.archivedAt,
    archivedAt: g.archivedAt || '',
    team: g.archivedAt ? [] : cgTeam_(d, g.id),
    counts: counts,
    mine: mine,
    myTeamRole: mine ? d.mine[g.id] : '',
    canEditDetails: !g.archivedAt && cgCanEditDetails_(d, g.id),
    canManage: !g.archivedAt && cgCanManage_(d, g.id),
    canAssignRoles: !g.archivedAt && cgCanAssign_(d, g.id),
    label: mine ? CG_MY_GROUP_LABEL : unq_(g.name)
  };
}

/**
 * Team badge for one church-list person in one group: "" unless the person is linked to an ACTIVE account that has a
 * LIVE CgMembers row in that group (roleOf = {personId: teamRole}). A link or a placement alone never makes a badge.
 * Removed people / households never reach here (cgDerive_ drops them).
 */
function cgFamilyTeamRole_(x, d, roleOf) {
  if (!x.personId) return '';
  var acct = d.peopleById[x.personId];
  if (!acct || !bool_(acct.active)) return '';
  return roleOf[x.personId] || '';
}

/** {personId: best live team role} for one group. */
function cgRoleMap_(d, groupId) {
  var out = {};
  d.members.forEach(function (m) {
    if (m.groupId !== groupId) return;
    var role = cgTeamRole_(m.teamRole);
    if (!out[m.personId] || CG_TEAM_RANK[role] < CG_TEAM_RANK[out[m.personId]]) out[m.personId] = role;
  });
  return out;
}

/** "Smith family" / "Pat Lee" + a short line, like the old app's entryName / entrySub. Contact only when allowed. */
function cgPublicHousehold_(hh, d, withContact, roleOf) {
  var ppl = d.hhPeople[hh.id] || [];
  var kind = status_(hh.kind) === 'family' ? 'family' : 'person';
  var people = ppl.map(function (x) {
    var o = { name: unq_(x.name), child: bool_(x.isChild), age: unq_(x.age) };
    if (withContact) { o.phone = unq_(x.phone); o.email = unq_(x.email); }
    if (roleOf) o.teamRole = cgFamilyTeamRole_(x, d, roleOf);   // group screen only; picker passes no roleOf
    if (withContact) { o.id = x.id; o.linked = !!(x.personId && d.peopleById[x.personId]); }   // managers only
    return o;
  });
  var last = unq_(hh.lastName);
  var name = kind === 'family' ? (last ? last + ' family' : 'Family') : ((people[0] && people[0].name) || last || 'Unnamed');
  var sub;
  if (kind === 'family') {
    var adults = people.filter(function (x) { return !x.child; }).map(function (x) { return String(x.name).split(/\s+/)[0]; });
    var kids = people.filter(function (x) { return x.child; }).length;
    sub = adults.join(' & ') + (kids ? (adults.length ? ' · ' : '') + kids + (kids > 1 ? ' kids' : ' kid') : '');
  } else if (bool_(hh.ownHousehold)) {
    sub = (bool_(hh.adultChild) ? 'Adult child' : 'On their own') + (hh.fromHousehold ? ' · ' + unq_(hh.fromHousehold) + ' household' : '');
  } else {
    var st = status_(hh.status);
    sub = st === 'member' ? 'Member' : st === 'visitor' ? 'Visitor' : 'Attender';
  }
  return { id: hh.id, kind: kind, name: name, sub: sub, people: people };
}

function cgPublicGuest_(x, d) {
  var g = d.groupById[x.groupId];
  return {
    id: x.id, groupId: x.groupId, groupName: g ? unq_(g.name) : '',
    name: unq_(x.name), contact: unq_(x.contact), area: unq_(x.area), sunday: ymd_(x.sunday), usher: unq_(x.usher),
    note: unq_(x.note), status: cgGuestStatus_(x.status),
    loggedByName: cgPersonName_(d, x.loggedBy, unq_(x.loggedByName)),
    createdAt: x.createdAt, updatedAt: x.updatedAt
  };
}

function cgSortGuests_(a, b) {
  if (a.sunday !== b.sunday) return a.sunday < b.sunday ? 1 : -1;
  return parseMs_(b.createdAt) - parseMs_(a.createdAt);
}

/**
 * Everything the group screen needs: header, team, placed families and new guests. Contact details (phones, emails)
 * and guest contact / notes go only to people who can manage the group (cgCanManage_); a plain team "member" gets
 * names, statuses and counts only (security batch 1).
 */
function cgGroupDetail_(g, d) {
  cgLoadPlacements_(d);
  cgLoadGuests_(d);
  cgLoadHouseholds_(d);
  var manage = cgCanManage_(d, g.id);
  var roleOf = cgRoleMap_(d, g.id);
  var placements = d.placements.filter(function (p) { return p.groupId === g.id && !!d.householdById[p.householdId]; })
    .map(function (p) {
      return {
        id: p.id, householdId: p.householdId, status: cgPlacementStatus_(p.status),
        addedByName: cgPersonName_(d, p.addedBy, unq_(p.addedByName)), addedAt: p.createdAt, updatedAt: p.updatedAt,
        household: cgPublicHousehold_(d.householdById[p.householdId], d, manage, roleOf)
      };
    }).sort(function (a, b) { return cgByName_(a.household, b.household); });
  var guests = d.guests.filter(function (x) { return x.groupId === g.id; })
    .map(function (x) {
      var o = cgPublicGuest_(x, d);
      if (!manage) { o.contact = ''; o.note = ''; }
      return o;
    }).sort(cgSortGuests_);
  return { group: cgGroupSummary_(g, d), placements: placements, guests: guests, isAdmin: d.elder, canManage: manage };
}

/** Write helper: append a row, mirror it into the loaded table, re-derive. Returns the stored row. */
function cgAppend_(d, tableKey, name, obj) {
  var rowNum = appendRow_(name, obj);
  var stored = asStored_(name, obj, rowNum);
  d[tableKey].rows.push(stored);
  cgDerive_(d);
  return stored;
}

/* ---- read actions ---- */

/**
 * cgOverview {token} → {isAdmin, myGroups, groups, featured, guidePages}. myGroups = live groups the caller belongs to
 * (explicit membership; empty for an elder who belongs to none). groups = every live group for elders, else myGroups.
 */
function cgOverview_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  var d = cgLoad_(g.auth);
  cgLoadPlacements_(d);
  cgLoadGuests_(d);
  var all = d.liveGroups.slice().sort(cgSortGroups_);
  var mine = all.filter(function (gr) { return !!d.mine[gr.id]; }).map(function (gr) { return cgGroupSummary_(gr, d); });
  var guide = readTable_('CgGuide').rows.filter(function (r) { return r.id && !r.deletedAt; });
  var featured = guide.filter(function (r) {
    return status_(r.kind) === 'link' && bool_(r.featured) && /^https:\/\//i.test(String(r.url));
  }).sort(function (a, b) { return parseMs_(b.updatedAt) - parseMs_(a.updatedAt); })[0];
  return {
    ok: true,
    isAdmin: d.elder,
    myGroups: mine,
    groups: d.elder ? all.map(function (gr) { return cgGroupSummary_(gr, d); }) : mine,
    featured: featured ? cgPublicGuide_(featured) : null,
    questions: cgLatestQuestions_(),
    guidePages: guide.filter(function (r) { return status_(r.kind) === 'page'; }).length
  };
}

/** cgGetGroup {token, groupId} → {group, placements, guests, isAdmin}. Members of the group and elders only. */
function cgGetGroup_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.groupId)) return invalid_('Unknown group.');
  var d = cgLoad_(g.auth);
  var gr = d.groupById[p.groupId];
  if (!gr) return fail_('not-found', CG_GROUP_GONE);
  if (!cgCanSee_(d, gr.id)) return fail_('forbidden', CG_NOT_YOUR_GROUP);
  var out = cgGroupDetail_(gr, d);
  out.ok = true;
  return out;
}

/**
 * cgListHouseholds {token, groupId} → {households, available, total}. The "Add people" picker for one group: every
 * family / person with whether they are already in a (live) group. Names only — no phone numbers or emails.
 * Only people who can manage the group (cgCanManage_). A family placed in ANOTHER group shows only that group's name
 * (no status, no placement id); the status is given only for this group's own placements (security batch 1).
 */
function cgListHouseholds_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.groupId)) return invalid_('Unknown group.');
  var d = cgLoad_(g.auth);
  var gr = d.groupById[p.groupId];
  if (!gr) return fail_('not-found', CG_GROUP_GONE);
  var denied = cgManageError_(d, gr.id);
  if (denied) return denied;
  cgLoadPlacements_(d);
  cgLoadHouseholds_(d);
  var placed = {};
  d.placements.forEach(function (pl) { placed[pl.householdId] = pl; });
  var list = d.households.map(function (hh) {
    var o = cgPublicHousehold_(hh, d, false);
    var pl = placed[hh.id];
    if (!pl) o.placement = null;
    else if (pl.groupId === gr.id) {
      o.placement = { placementId: pl.id, groupId: pl.groupId, groupName: unq_(gr.name), here: true,
        status: cgPlacementStatus_(pl.status) };
    } else {
      o.placement = { placementId: '', groupId: pl.groupId, groupName: unq_(d.groupById[pl.groupId].name), here: false };
    }
    return o;
  }).sort(function (a, b) { return (!!a.placement - !!b.placement) || cgByName_(a, b); });
  var available = list.filter(function (x) { return !x.placement; }).length;
  return { ok: true, groupId: gr.id, groupName: unq_(gr.name), households: list, total: list.length, available: available };
}

/* ---- people in a group ---- */

/**
 * cgPlace {token, groupId, householdId} → group detail (+ placementId). A family can be in one live group at a time.
 * Managers of the group only. Non-elders may add at most CG_PLACE_MAX_PER_HOUR families per hour (rate-limited).
 * Log.detail carries the household id (an id, never a name or contact detail).
 */
function cgPlace_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.groupId)) return invalid_('Unknown group.');
  if (!cgIdOk_(p.householdId)) return invalid_('Unknown person or family.', 'householdId');
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    var gr = d.groupById[p.groupId];
    if (!gr) return fail_('not-found', CG_GROUP_GONE);
    var denied = cgManageError_(d, gr.id);
    if (denied) return denied;
    cgLoadPlacements_(d);
    cgLoadHouseholds_(d);
    var hh = d.householdById[p.householdId];
    if (!hh) return fail_('not-found', 'That person or family was not found.');
    var cur = d.placements.filter(function (x) { return x.householdId === hh.id; })[0];
    var placementId;
    if (cur && cur.groupId === gr.id) {
      placementId = cur.id;                                   // already here: nothing to write
    } else if (cur) {
      return invalid_('Already in ' + unq_(d.groupById[cur.groupId].name) + '.', 'householdId');
    } else {
      var nowMs = nowMs_();
      if (!d.elder) {
        // Rate limit (non-elders): placements this person created in the last hour, removed ones included.
        var recent = d.placementsT.rows.filter(function (r) {
          var t = parseMs_(r.createdAt);
          return r.id && r.addedBy === d.me && t && t <= nowMs && nowMs - t < CODE_HOUR_MS;
        }).map(function (r) { return parseMs_(r.createdAt); });
        if (recent.length >= CG_PLACE_MAX_PER_HOUR) {
          return fail_('rate-limited', 'You’ve added a lot of people in the last hour. Please wait a little and try again.',
            { retryAfterSec: Math.max(60, Math.ceil((Math.min.apply(null, recent) + CODE_HOUR_MS - nowMs) / 1000)) });
        }
      }
      var now = new Date(nowMs).toISOString();
      var row = cgAppend_(d, 'placementsT', 'CgPlacements', { id: Utilities.getUuid(), householdId: hh.id, groupId: gr.id,
        status: 'reached', addedBy: d.me, addedByName: '', createdAt: now, updatedAt: now, removedAt: '', legacyId: '' });
      placementId = row.id;
      log_(d.me, 'cg.place', 'cg', row.id, '', 'group=' + unq_(gr.name) + '; status=reached; householdId=' + hh.id);
    }
    var out = cgGroupDetail_(gr, d);
    out.ok = true;
    out.placementId = placementId;
    return out;
  });
}

/**
 * cgUpdatePlacement {token, id, status} or {token, id, remove: true} → group detail. Field-whitelisted. Managers of
 * the placement's group only; the remove Log row carries the household id.
 */
function cgUpdatePlacement_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.id)) return invalid_('Unknown placement.');
  var remove = p.remove === true;
  if (!remove && (typeof p.status !== 'string' || CG_PLACEMENT_STATUSES.indexOf(p.status) === -1)) {
    return invalid_('Status must be committed, reached or notnow.', 'status');
  }
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    cgLoadPlacements_(d);
    var row = findById_(d.placements, p.id);
    if (!row) return fail_('not-found', 'That person or family is no longer in this group.');
    var denied = cgManageError_(d, row.groupId);
    if (denied) return denied;
    var gr = d.groupById[row.groupId];
    var now = isoNow_();
    if (remove) {
      updateRow_(d.placementsT, row, { removedAt: now, updatedAt: now });
      log_(d.me, 'cg.unplace', 'cg', row.id, '', 'group=' + unq_(gr.name) + '; householdId=' + row.householdId);
    } else if (cgPlacementStatus_(row.status) !== p.status) {
      updateRow_(d.placementsT, row, { status: p.status, updatedAt: now });
      log_(d.me, 'cg.status', 'cg', row.id, '', 'group=' + unq_(gr.name) + '; status=' + p.status);
    }
    cgDerive_(d);
    var out = cgGroupDetail_(gr, d);
    out.ok = true;
    return out;
  });
}

/* ---- new guests (handoff list) ---- */

/**
 * cgSaveGuest {token, id?, groupId, name, contact?, area?, sunday?, usher?, note?, status?} → group detail + guest.
 * The group's managers (leader / support / connector, cgCanManage_) and elders log and edit guests. Handing a guest to another group (groupId change) is elders only.
 */
function cgSaveGuest_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && !cgIdOk_(p.id)) return invalid_('Unknown guest.');
  var groupIn = optStr_(p.groupId);
  if (groupIn === null || (isNew && !groupIn)) return invalid_('Pick a group.', 'groupId');
  var fields = {};
  var spec = [['name', CG_FIELD_MAX], ['contact', CG_CONTACT_MAX], ['area', CG_FIELD_MAX], ['usher', CG_FIELD_MAX]];
  for (var i = 0; i < spec.length; i++) {
    var raw = optStr_(p[spec[i][0]]);
    if (raw === null) return invalid_('That field must be text.', spec[i][0]);
    fields[spec[i][0]] = cleanLine_(raw, spec[i][1]);
  }
  if (!fields.name) return invalid_('Add their name.', 'name');
  if (reservedTestText_(fields.name)) return reservedFail_('name');
  var noteRaw = optStr_(p.note);
  if (noteRaw === null) return invalid_('Note must be text.', 'note');
  fields.note = cleanText_(noteRaw, CG_NOTE_MAX);
  var sunday = optStr_(p.sunday);
  if (sunday === null || (sunday.trim() && !validYmd_(sunday.trim()))) return invalid_('Pick the Sunday they visited, or leave it blank.', 'sunday');
  fields.sunday = sunday.trim();
  var status = optStr_(p.status);
  if (status === null || (status && CG_GUEST_STATUSES.indexOf(status) === -1)) {
    return invalid_('Status must be new, reached or came.', 'status');
  }
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    cgLoadGuests_(d);
    var now = isoNow_();
    var row;
    var target;
    if (isNew) {
      target = d.groupById[groupIn];
      if (!target) return fail_('not-found', CG_GROUP_GONE);
      var deniedNew = cgManageError_(d, target.id);
      if (deniedNew) return deniedNew;
      var obj ={ id: Utilities.getUuid(), groupId: target.id, status: status || 'new', loggedBy: d.me, loggedByName: '',
        createdAt: now, updatedAt: now, deletedAt: '', legacyId: '' };
      Object.keys(fields).forEach(function (k) { obj[k] = fields[k]; });
      row = cgAppend_(d, 'guestsT', 'CgGuests', obj);
      log_(d.me, 'cg.guest.add', 'cg', row.id, '', 'group=' + unq_(target.name));
    } else {
      row = findById_(d.guests, p.id);
      if (!row) return fail_('not-found', 'That guest was not found. They may have been deleted.');
      var deniedEdit = cgManageError_(d, row.groupId);
      if (deniedEdit) return deniedEdit;
      target = d.groupById[groupIn || row.groupId];
      if (!target) return fail_('not-found', CG_GROUP_GONE);
      if (target.id !== row.groupId && !d.elder) return fail_('forbidden', 'Only elders can hand a guest to another group.');
      var patch = { groupId: target.id, updatedAt: now };
      Object.keys(fields).forEach(function (k) { patch[k] = fields[k]; });
      if (status) patch.status = status;
      updateRow_(d.guestsT, row, patch);
      cgDerive_(d);
      log_(d.me, 'cg.guest.update', 'cg', row.id, '', 'group=' + unq_(target.name) + (status ? '; status=' + status : ''));
    }
    var out = cgGroupDetail_(target, d);
    out.ok = true;
    out.guest = cgPublicGuest_(row, d);
    return out;
  });
}

/** cgDeleteGuest {token, id} → group detail. Soft delete (deletedAt). Managers of the guest's group and elders. */
function cgDeleteGuest_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.id)) return invalid_('Unknown guest.');
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    cgLoadGuests_(d);
    var row = findById_(d.guests, p.id);
    if (!row) return fail_('not-found', 'That guest was not found. They may have been deleted.');
    var denied = cgManageError_(d, row.groupId);
    if (denied) return denied;
    var gr = d.groupById[row.groupId];
    var now = isoNow_();
    updateRow_(d.guestsT, row, { deletedAt: now, updatedAt: now });
    cgDerive_(d);
    log_(d.me, 'cg.guest.delete', 'cg', row.id, '', 'group=' + unq_(gr.name));
    var out = cgGroupDetail_(gr, d);
    out.ok = true;
    out.id = row.id;
    return out;
  });
}

/* ---- groups (elders add / remove anytime; no fixed list) ---- */

/**
 * cgSaveGroup {token, id?, name, meets?, area?} → {group}. Create: elders only; the new group starts EMPTY (the creator
 * is not made a member; leaders and members are assigned afterwards with cgSaveMember). Edit: elders, or the group's
 * own leader. Live group names are unique (case-insensitive).
 */
function cgSaveGroup_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && !cgIdOk_(p.id)) return invalid_('Unknown group.');
  if (isNew && !hasAnyRole_(g.auth.roles, CG_ADMIN_ROLES)) return fail_('forbidden', 'Only elders can add groups.');
  var nameRaw = optStr_(p.name);
  var meetsRaw = optStr_(p.meets);
  var areaRaw = optStr_(p.area);
  if (nameRaw === null) return invalid_('Group name must be text.', 'name');
  if (meetsRaw === null) return invalid_('Meeting time must be text.', 'meets');
  if (areaRaw === null) return invalid_('Area must be text.', 'area');
  var name = cleanLine_(nameRaw, CG_GROUP_NAME_MAX);
  if (!name) return invalid_('Give the group a name.', 'name');
  if (reservedTestText_(name)) return reservedFail_('name');
  var meets = cleanLine_(meetsRaw, CG_FIELD_MAX);
  var area = cleanLine_(areaRaw, CG_FIELD_MAX);
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    // Existence and permission first, so the name check can't be used to learn other groups' names (security batch 1).
    var row = null;
    if (!isNew) {
      row = d.groupById[p.id];
      if (!row) return fail_('not-found', CG_GROUP_GONE);
      if (!cgCanEditDetails_(d, row.id)) return fail_('forbidden', CG_GROUP_EDIT_FORBIDDEN);
    }
    var selfId = isNew ? '' : p.id;
    var clash = d.liveGroups.some(function (x) {
      return x.id !== selfId && unq_(x.name).toLowerCase() === name.toLowerCase();
    });
    if (clash) return invalid_('Another group already has that name.', 'name');
    var now = isoNow_();
    if (isNew) {
      var maxOrder = 0;
      d.groups.forEach(function (x) { maxOrder = Math.max(maxOrder, toInt_(x.order)); });
      row = cgAppend_(d, 'groupsT', 'CgGroups', { id: Utilities.getUuid(), name: name, meets: meets, area: area,
        order: maxOrder + 1, createdBy: d.me, createdAt: now, updatedAt: now, archivedAt: '', legacyId: '' });
      log_(d.me, 'cg.group.add', 'cg', row.id, '', 'name=' + name);
      // Deliberately no CgMembers row here: creating a group never makes anyone a member of it.
    } else {
      updateRow_(d.groupsT, row, { name: name, meets: meets, area: area, updatedAt: now });
      cgDerive_(d);
      log_(d.me, 'cg.group.update', 'cg', row.id, '', 'name=' + name);
    }
    cgLoadPlacements_(d);
    cgLoadGuests_(d);
    return { ok: true, group: cgGroupSummary_(row, d) };
  });
}

/**
 * cgArchiveGroup {token, id, archived: boolean} → {group, released}. Elders only. Soft delete: archived = true sets
 * archivedAt (the group leaves every list; its families become free to place elsewhere). Nothing is deleted: People,
 * families, team assignments, placements and guests rows all stay. archived = false restores it; any of its families
 * that were placed in another group meanwhile stay there (`released` counts them).
 */
function cgArchiveGroup_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.id)) return invalid_('Unknown group.');
  if (typeof p.archived !== 'boolean') return invalid_('archived must be true or false.');
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    var row = findById_(d.groups, p.id);
    if (!row) return fail_('not-found', CG_GROUP_GONE);
    var now = isoNow_();
    var released = 0;
    if (p.archived && !row.archivedAt) {
      updateRow_(d.groupsT, row, { archivedAt: now, updatedAt: now });
      log_(d.me, 'cg.group.archive', 'cg', row.id, '', 'name=' + unq_(row.name));
    } else if (!p.archived && row.archivedAt) {
      if (d.liveGroups.some(function (x) { return unq_(x.name).toLowerCase() === unq_(row.name).toLowerCase(); })) {
        return invalid_('A live group already has this name. Rename that group first.', 'name');
      }
      updateRow_(d.groupsT, row, { archivedAt: '', updatedAt: now });
      cgDerive_(d);
      cgLoadPlacements_(d);
      // Families placed elsewhere while this group was archived stay where they are now.
      var elsewhere = {};
      d.placements.forEach(function (x) { if (x.groupId !== row.id) elsewhere[x.householdId] = true; });
      d.placements.filter(function (x) { return x.groupId === row.id && elsewhere[x.householdId]; }).forEach(function (x) {
        updateRow_(d.placementsT, x, { removedAt: now, updatedAt: now });
        released++;
      });
      log_(d.me, 'cg.group.restore', 'cg', row.id, '', 'name=' + unq_(row.name) + (released ? '; released=' + released : ''));
    }
    cgDerive_(d);
    cgLoadPlacements_(d);
    cgLoadGuests_(d);
    return { ok: true, group: cgGroupSummary_(row, d), released: released };
  });
}

/* ---- team assignments (the ONLY way anyone becomes part of a group) ---- */

/**
 * cgSaveMember {token, groupId, personId, teamRole} → {member, hasAreaRole}. Elders only. Creates the assignment, or
 * changes the team role of an existing one. The person must be active. Their hub roles are not changed: someone without
 * the elder or group_leader role still won't see Community Groups (hasAreaRole: false lets the UI say so).
 */
function cgSaveMember_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.groupId)) return invalid_('Pick a group.', 'groupId');
  if (!cgIdOk_(p.personId)) return invalid_('Pick a person.', 'personId');
  if (typeof p.teamRole !== 'string' || CG_TEAM_ROLES.indexOf(p.teamRole) === -1) {
    return invalid_('Team role must be leader, support, connector or member.', 'teamRole');
  }
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    var gr = d.groupById[p.groupId];
    if (!gr) return fail_('not-found', CG_GROUP_GONE);
    var person = d.peopleById[p.personId];
    if (!person || !bool_(person.active)) return invalid_('Pick someone who is active on the hub.', 'personId');
    var now = isoNow_();
    var row = d.members.filter(function (m) { return m.groupId === gr.id && m.personId === person.id; })[0];
    if (row) {
      if (cgTeamRole_(row.teamRole) !== p.teamRole) {
        updateRow_(d.membersT, row, { teamRole: p.teamRole, updatedAt: now });
        cgDerive_(d);
        log_(d.me, 'cg.member.update', 'cg', row.id, person.id, 'group=' + unq_(gr.name) + '; teamRole=' + p.teamRole);
      }
    } else {
      row = cgAppend_(d, 'membersT', 'CgMembers', { id: Utilities.getUuid(), groupId: gr.id, personId: person.id,
        teamRole: p.teamRole, createdBy: d.me, createdAt: now, updatedAt: now, removedAt: '' });
      log_(d.me, 'cg.member.add', 'cg', row.id, person.id, 'group=' + unq_(gr.name) + '; teamRole=' + p.teamRole);
    }
    return { ok: true, member: cgPublicMember_(row, d),
      hasAreaRole: hasAnyRole_(parseRoles_(person.roles), CG_AREA_ROLES) };
  });
}

/** cgRemoveMember {token, id} → {id}. Elders only. Soft (removedAt); the person and their roles are untouched. */
function cgRemoveMember_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.id)) return invalid_('Unknown assignment.');
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    var row = d.membersT.rows.filter(function (m) { return m.id === p.id && !m.removedAt; })[0];
    if (!row) return fail_('not-found', 'That assignment was not found. It may have been removed.');
    var now = isoNow_();
    updateRow_(d.membersT, row, { removedAt: now, updatedAt: now });
    var gr = findById_(d.groups, row.groupId);
    log_(d.me, 'cg.member.remove', 'cg', row.id, row.personId, 'group=' + (gr ? unq_(gr.name) : ''));
    return { ok: true, id: row.id };
  });
}

function cgPublicMember_(m, d) {
  var r = d.peopleById[m.personId];
  var g = d.groupById[m.groupId];
  var roles = r ? parseRoles_(r.roles) : [];
  return { id: m.id, groupId: m.groupId, groupName: g ? unq_(g.name) : '', personId: m.personId,
    name: r ? r.name : 'Unknown', active: !!(r && bool_(r.active)), teamRole: cgTeamRole_(m.teamRole),
    hasAreaRole: hasAnyRole_(roles, CG_AREA_ROLES) };
}

/* ---- people linking + team roles from the family list (Dec 16, 2026; docs/cg-people-link-handoff.md) ---- */

/** A church-list person who is a child (isChild, or an age under 18). Children never get accounts, links or roles. */
function cgIsChild_(hp) {
  if (bool_(hp.isChild)) return true;
  var age = parseInt(unq_(hp.age), 10);
  return !isNaN(age) && age < 18;
}

/**
 * cgLinkHouseholdPerson {token, householdPersonId, personId | ""} → {householdPersonId, linked}. Elders only. Links a
 * church-list person to an existing hub account by hand (for emails that differ), or unlinks with "". The link is only a
 * pointer on CgHouseholdPeople: it never changes People (email, roles, devices) and never creates a membership.
 * Refused for children, removed people and inactive accounts. Logs cg.link / cg.unlink (ids only).
 */
function cgLinkHouseholdPerson_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.householdPersonId)) return invalid_('Unknown person.', 'householdPersonId');
  var personId = p.personId === undefined || p.personId === null ? '' : p.personId;
  if (typeof personId !== 'string' || (personId && !cgIdOk_(personId))) return invalid_('Unknown account.', 'personId');
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    cgLoadHouseholds_(d);
    var hp = findById_(d.hhPeopleT.rows, p.householdPersonId);
    if (!hp || hp.removedAt || !d.householdById[hp.householdId]) {
      return fail_('not-found', 'That person was not found on the church list.');
    }
    var now = isoNow_();
    if (!personId) {
      if (hp.personId) {
        var prev = hp.personId;
        updateRow_(d.hhPeopleT, hp, { personId: '', updatedAt: now });
        log_(d.me, 'cg.unlink', 'cg', hp.id, prev, 'via=elder');
      }
      return { ok: true, householdPersonId: hp.id, linked: false };
    }
    if (cgIsChild_(hp)) return invalid_(CG_CHILD_REFUSED, 'householdPersonId');
    var acct = d.peopleById[personId];
    if (!acct) return fail_('not-found', 'That hub account was not found.');
    if (!bool_(acct.active)) return invalid_(CG_ACCOUNT_OFF, 'personId');
    if (hp.personId !== acct.id) {
      updateRow_(d.hhPeopleT, hp, { personId: acct.id, updatedAt: now });
      log_(d.me, 'cg.link', 'cg', hp.id, acct.id, 'via=elder');
    }
    return { ok: true, householdPersonId: hp.id, linked: true };
  });
}

/**
 * cgSetFamilyRole {token, groupId, householdPersonId, teamRole: leader|support|connector|member|none}
 *   → group detail + {account: "linked"|"existing"|"created"|"none", grantedAreaRole}.
 * Elders (any role, any row) and the group's own leader (support / connector / member / none only; never a leader seat,
 * never their own row or an elder's row). Everything is decided on the server from the church list: the payload carries
 * NO email, so nobody can point a new account at their own inbox. The person must be an adult placed live in this group.
 * Account: already linked → that account; else the church-list email (unique on the list) → the existing account, or a
 * NEW account with only group_leader (area access, never elder; nothing is emailed, they sign in the normal way).
 * Existing roles are only ever added to (group_leader), never removed. Inactive accounts are refused (an elder
 * reactivates in Admin). Writes: People, then the link, then CgMembers. Non-elders: CG_MEMBER_MAX_PER_HOUR new rows/hour.
 * Log rows carry ids and roles only, never names or emails.
 */
function cgSetFamilyRole_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.groupId)) return invalid_('Unknown group.', 'groupId');
  if (!cgIdOk_(p.householdPersonId)) return invalid_('Unknown person.', 'householdPersonId');
  if (typeof p.teamRole !== 'string' || CG_SET_ROLES.indexOf(p.teamRole) === -1) {
    return invalid_('Role must be leader, support, connector, member or none.', 'teamRole');
  }
  var role = p.teamRole;
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    cgLoadPlacements_(d);
    cgLoadHouseholds_(d);
    var gr = d.groupById[p.groupId];
    if (!gr) return fail_('not-found', CG_GROUP_GONE);
    var denied = cgManageError_(d, gr.id);
    if (denied) return denied;
    if (!cgCanAssign_(d, gr.id)) return fail_('forbidden', CG_ASSIGN_FORBIDDEN);
    if (!d.elder && role === 'leader') return fail_('forbidden', CG_LEADER_SEAT_FORBIDDEN);

    // The church-list person: live, in a live household that is placed live in THIS group, and an adult.
    var hp = findById_(d.hhPeopleT.rows, p.householdPersonId);
    var placedHere = !!hp && !hp.removedAt && !!d.householdById[hp.householdId] && d.placements.some(function (pl) {
      return pl.householdId === hp.householdId && pl.groupId === gr.id;
    });
    if (!placedHere) return invalid_(CG_NOT_IN_GROUP_LIST, 'householdPersonId');
    if (cgIsChild_(hp)) return invalid_(CG_CHILD_REFUSED, 'householdPersonId');

    // Find the account (read-only so far).
    var acct = null;
    var how = '';
    var email = normEmail_(unq_(hp.email));
    if (hp.personId) {
      acct = d.peopleById[hp.personId] || null;
      if (!acct) return invalid_('The hub account linked to this person no longer exists. Ask an elder.', 'householdPersonId');
      how = 'linked';
    } else if (!isEmail_(email)) {
      if (role === 'none') return cgFamilyRoleDone_(gr, d, 'none', false);
      return invalid_(CG_NO_EMAIL, 'householdPersonId');
    } else {
      var sharing = 0;
      d.households.forEach(function (hh) {
        (d.hhPeople[hh.id] || []).forEach(function (x) { if (normEmail_(unq_(x.email)) === email) sharing++; });
      });
      if (sharing > 1) {
        if (role === 'none') return cgFamilyRoleDone_(gr, d, 'none', false);
        return invalid_(CG_SHARED_EMAIL, 'householdPersonId');
      }
      acct = d.people.filter(function (r) { return r.id && normEmail_(r.email) === email; })[0] || null;
      how = acct ? 'existing' : 'created';
    }
    if (!acct && role === 'none') return cgFamilyRoleDone_(gr, d, 'none', false);   // nothing to remove; never create for "none"
    if (acct && !bool_(acct.active) && role !== 'none') return fail_('forbidden', CG_ACCOUNT_OFF);

    var ident = null;
    if (acct) {
      var rows = d.members.filter(function (m) { return m.groupId === gr.id && m.personId === acct.id; });
      if (!d.elder) {
        if (acct.id === d.me) return fail_('forbidden', CG_SELF_FORBIDDEN);
        if (parseRoles_(acct.roles).indexOf(ADMIN_ROLE) !== -1) return fail_('forbidden', CG_ELDER_ROW_FORBIDDEN);
        if (rows.some(function (m) { return cgTeamRole_(m.teamRole) === 'leader'; })) {
          return fail_('forbidden', CG_LEADER_SEAT_FORBIDDEN);
        }
      }
    } else {
      // Duplicate-account check: an unlinked active account with the same name (Bobby's account under another email).
      var linkedIds = {};
      Object.keys(d.hhPeople).forEach(function (k) {
        d.hhPeople[k].forEach(function (x) { if (x.personId) linkedIds[x.personId] = true; });
      });
      var wanted = cleanName_(unq_(hp.name)).toLowerCase();
      var dup = !!wanted && d.people.some(function (r) {
        return r.id && bool_(r.active) && !linkedIds[r.id] && cleanName_(unq_(r.name)).toLowerCase() === wanted;
      });
      if (dup) {
        // Elders get the link picker (the UI reacts to duplicateName); everyone else is told to ask an elder.
        if (!d.elder) return fail_('forbidden', CG_DUPLICATE_NAME, { duplicateName: true });
        return fail_('validation-error', 'There’s already a hub account with this name. Use “Link to hub account” to connect it.',
          { field: 'householdPersonId', duplicateName: true });
      }
      ident = personIdentity_(unq_(hp.name), email);
      if (ident.error) return ident.error;
      if (emailTaken_(d.people, ident.email, '')) return emailClashFail_();
    }

    // Rate limit (non-elders): CgMembers rows this person created in the last hour, removed ones included.
    var live = acct ? d.members.filter(function (m) { return m.groupId === gr.id && m.personId === acct.id; }) : [];
    if (!d.elder && role !== 'none' && !live.length) {
      var nowMs = nowMs_();
      var recent = d.membersT.rows.filter(function (r) {
        var t = parseMs_(r.createdAt);
        return r.id && r.createdBy === d.me && t && t <= nowMs && nowMs - t < CODE_HOUR_MS;
      }).map(function (r) { return parseMs_(r.createdAt); });
      if (recent.length >= CG_MEMBER_MAX_PER_HOUR) {
        return fail_('rate-limited', CG_MEMBER_RATE,
          { retryAfterSec: Math.max(60, Math.ceil((Math.min.apply(null, recent) + CODE_HOUR_MS - nowMs) / 1000)) });
      }
    }

    // Writes, in this order: People, the link, CgMembers.
    var now = isoNow_();
    var granted = false;
    if (!acct) {
      var made = createPerson_(d.me, d.peopleT, ident, ['group_leader'], true, 'cg');
      if (made.error) return made.error;
      acct = made.row;
      d.peopleById[acct.id] = acct;
      granted = true;
    } else if (role !== 'none') {
      var roles = parseRoles_(acct.roles);
      if (roles.indexOf(ADMIN_ROLE) === -1 && roles.indexOf('group_leader') === -1) {
        var next = validateRoles_(roles.concat(['group_leader']));
        updateRow_(d.peopleT, acct, { roles: next.join(','), updatedAt: now });
        log_(d.me, 'person.update', 'person', acct.id, acct.id, 'roles=' + next.join(',') + '; via=cg');
        granted = true;
      }
    }
    if (role !== 'none' && hp.personId !== acct.id) {
      updateRow_(d.hhPeopleT, hp, { personId: acct.id, updatedAt: now });
      log_(d.me, 'cg.link', 'cg', hp.id, acct.id, 'via=family');
    }
    var detail = function (r) { return 'group=' + unq_(gr.name) + '; teamRole=' + r + '; householdPersonId=' + hp.id; };
    live = d.members.filter(function (m) { return m.groupId === gr.id && m.personId === acct.id; });
    if (role === 'none') {
      live.forEach(function (m) {
        updateRow_(d.membersT, m, { removedAt: now, updatedAt: now });
        log_(d.me, 'cg.member.remove', 'cg', m.id, acct.id, detail(cgTeamRole_(m.teamRole)));
      });
    } else if (live.length) {
      if (cgTeamRole_(live[0].teamRole) !== role) {
        updateRow_(d.membersT, live[0], { teamRole: role, updatedAt: now });
        log_(d.me, 'cg.member.update', 'cg', live[0].id, acct.id, detail(role));
      }
    } else {
      var row = cgAppend_(d, 'membersT', 'CgMembers', { id: Utilities.getUuid(), groupId: gr.id, personId: acct.id,
        teamRole: role, createdBy: d.me, createdAt: now, updatedAt: now, removedAt: '' });
      log_(d.me, 'cg.member.add', 'cg', row.id, acct.id, detail(role));
    }
    cgDerive_(d);
    return cgFamilyRoleDone_(gr, d, how, granted);
  });
}

function cgFamilyRoleDone_(gr, d, account, granted) {
  var out = cgGroupDetail_(gr, d);
  out.ok = true;
  out.account = account;
  out.grantedAreaRole = granted;
  return out;
}

/* ---- guide library + materials (read-only reading; no lessons, no quizzes) ---- */

function cgPublicGuide_(r) {
  var kind = status_(r.kind) === 'page' ? 'page' : 'link';
  var url = /^https:\/\/[^\s<>"'`]+$/i.test(String(r.url || '')) ? String(r.url) : '';
  var o = { id: r.id, kind: kind, title: unq_(r.title), subtitle: unq_(r.subtitle), note: unq_(r.note),
    featured: kind === 'link' && bool_(r.featured), order: toInt_(r.order), createdAt: r.createdAt, updatedAt: r.updatedAt };
  if (kind === 'page') o.body = unq_(r.body);
  else { o.url = url; o.needsLink = !url; }
  return o;
}

/**
 * cgListGuide {token} → {pages, links, canEdit}. Guide pages (order, then title) and materials (newest first). Materials
 * that still need a link (old uploaded files) are shown to elders only, so they can add a Drive link.
 */
function cgListGuide_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  var elder = hasAnyRole_(g.auth.roles, CG_ADMIN_ROLES);
  var rows = readTable_('CgGuide').rows.filter(function (r) { return r.id && !r.deletedAt; }).map(cgPublicGuide_);
  var pages = rows.filter(function (r) { return r.kind === 'page'; }).sort(function (a, b) {
    return (a.order - b.order) || (a.title.toLowerCase() < b.title.toLowerCase() ? -1 : 1);
  });
  var links = rows.filter(function (r) { return r.kind === 'link' && (elder || !r.needsLink); }).sort(function (a, b) {
    return parseMs_(b.createdAt) - parseMs_(a.createdAt);
  });
  var out = { ok: true, pages: pages, links: links, questions: cgLiveQuestions_().map(cgPublicQuestions_), canEdit: elder };
  if (elder) {                                            // the form says who the email goes to, before anything is posted
    var to = cgQuestionRecipients_(g.auth.person.id);
    out.questionsEmail = { count: to.people.length, groups: to.groups };
  }
  return out;
}

/**
 * cgSaveGuide {token, id?, kind (create), title, subtitle?, body?, order?, url?, note?, featured?} → {item}. Elders only.
 * kind "page": title + body (≤ 20000) [+ subtitle, order]. kind "link": title + https url [+ note, featured].
 * A file upload has no hub equivalent: share the file from Drive and paste its link.
 */
function cgSaveGuide_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && !cgIdOk_(p.id)) return invalid_('Unknown guide item.');
  if (isNew && CG_GUIDE_KINDS.indexOf(p.kind) === -1) return invalid_('kind must be page or link.', 'kind');
  if (!isNew && p.kind !== undefined && CG_GUIDE_KINDS.indexOf(p.kind) === -1) return invalid_('kind must be page or link.', 'kind');
  var titleRaw = optStr_(p.title);
  if (titleRaw === null) return invalid_('Title must be text.', 'title');
  var title = cleanLine_(titleRaw, CG_GUIDE_TITLE_MAX);
  if (!title) return invalid_('Add a title.', 'title');
  if (reservedTestText_(title)) return reservedFail_('title');
  var subRaw = optStr_(p.subtitle);
  var noteRaw = optStr_(p.note);
  var bodyRaw = optStr_(p.body);
  var urlRaw = optStr_(p.url);
  if (subRaw === null) return invalid_('Subtitle must be text.', 'subtitle');
  if (noteRaw === null) return invalid_('Note must be text.', 'note');
  if (bodyRaw === null) return invalid_('Text must be text.', 'body');
  if (urlRaw === null) return invalid_('Link must be text.', 'url');
  if (p.featured !== undefined && typeof p.featured !== 'boolean') return invalid_('featured must be true or false.', 'featured');
  var order = null;
  if (p.order !== undefined && p.order !== null && p.order !== '') {
    order = Number(p.order);
    if (!(order >= 1 && order <= 9999 && Math.floor(order) === order)) return invalid_('Order must be a whole number from 1 to 9999.', 'order');
  }
  var url = urlRaw.trim();
  return withLock_(function () {
    var table = readTable_('CgGuide');
    var now = isoNow_();
    var row = null;
    if (!isNew) {
      row = table.rows.filter(function (r) { return r.id === p.id && !r.deletedAt; })[0];
      if (!row) return fail_('not-found', 'That guide item was not found. It may have been deleted.');
      if (p.kind !== undefined && p.kind !== status_(row.kind)) return invalid_('A page can’t become a link (or the other way round).', 'kind');
    }
    var kind = isNew ? p.kind : (status_(row.kind) === 'page' ? 'page' : 'link');
    var fields = { title: title };
    if (kind === 'page') {
      var body = cleanText_(bodyRaw, CG_BODY_MAX);
      if (!body) return invalid_('Add the page text.', 'body');
      fields.subtitle = cleanLine_(subRaw, CG_GUIDE_SUB_MAX);
      fields.body = body;
      fields.url = '';
      fields.note = '';
      fields.featured = false;
      if (order !== null) fields.order = order;
      else if (isNew) {
        var max = 0;
        table.rows.forEach(function (r) { if (r.id && !r.deletedAt && status_(r.kind) === 'page') max = Math.max(max, toInt_(r.order)); });
        fields.order = max + 1;
      }
    } else {
      if (!/^https:\/\/[^\s<>"'`]+$/i.test(url) || url.length > LINK_MAX) {
        return invalid_('Paste a link that starts with https:// (for a file, share it from Google Drive and paste that link).', 'url');
      }
      fields.url = url;
      fields.note = cleanLine_(noteRaw, CG_GUIDE_SUB_MAX);
      fields.featured = p.featured === true;
      fields.subtitle = '';
      fields.body = '';
    }
    if (isNew) {
      var obj = { id: Utilities.getUuid(), kind: kind, order: fields.order || 0, createdBy: g.auth.person.id,
        createdAt: now, updatedAt: now, deletedAt: '', legacyId: '' };
      Object.keys(fields).forEach(function (k) { obj[k] = fields[k]; });
      var rowNum = appendRow_('CgGuide', obj);
      row = asStored_('CgGuide', obj, rowNum);
      log_(g.auth.person.id, 'cg.guide.add', 'cg', row.id, '', 'kind=' + kind + '; title=' + title);
    } else {
      fields.updatedAt = now;
      updateRow_(table, row, fields);
      log_(g.auth.person.id, 'cg.guide.update', 'cg', row.id, '', 'kind=' + kind + '; title=' + title);
    }
    return { ok: true, item: cgPublicGuide_(row) };
  });
}

/** cgDeleteGuide {token, id} → {id}. Elders only. Soft delete. */
function cgDeleteGuide_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.id)) return invalid_('Unknown guide item.');
  return withLock_(function () {
    var table = readTable_('CgGuide');
    var row = table.rows.filter(function (r) { return r.id === p.id && !r.deletedAt; })[0];
    if (!row) return fail_('not-found', 'That guide item was not found. It may have been deleted.');
    var now = isoNow_();
    updateRow_(table, row, { deletedAt: now, updatedAt: now });
    log_(g.auth.person.id, 'cg.guide.delete', 'cg', row.id, '', 'title=' + unq_(row.title));
    return { ok: true, id: row.id };
  });
}

/* ---- weekly discussion questions (Dec 30, 2026) ---- */
/*  Elders paste the preacher's questions; group leaders read them in Materials. The first post can email the leaders and     */
/*  support leaders of the groups that discuss the sermon. On Thursday morning, if Sunday's questions are missing, the        */
/*  preacher gets one reminder. No trigger of its own: the hourly syncs call remindQuestions_ (see there).                    */

/** Groups with their own material: their leaders see the questions in Materials but aren't emailed. Matched on the group's name. */
var CG_Q_OWN_CONTENT_RE = /marriage|relational wisdom|training/i;
var CG_Q_APP_URL = 'https://hub.trinityfla.org/';       // where leaders sign in (Settings.app_url wins when it is set)
var CG_Q_REMIND_HOUR = 9;                               // Thursday, from this hour (hub timezone)
var CG_Q_REMINDED_PROP = 'QUESTIONS_REMINDED_FOR';      // Script Property: the sermon date last handled (one reminder a week)
/**
 * Sermon dates whose questions groups discuss, as [first, last] (the groups meet the Wednesday / Thursday after). From the
 * church's 2027 schedule. Outside these, no reminder. A year with nothing listed here is reminded every week.
 */
var CG_Q_WEEKS = [['2027-01-17', '2027-02-14'], ['2027-02-28', '2027-03-21'], ['2027-05-02', '2027-06-20'],
  ['2027-08-15', '2027-09-26'], ['2027-10-24', '2027-11-14']];

function cgPublicQuestions_(r) {
  return { id: r.id, kind: 'questions', sunday: ymd_(r.sunday), title: unq_(r.title), passage: unq_(r.passage),
    preacher: unq_(r.preacher), body: unq_(r.body), createdAt: r.createdAt, updatedAt: r.updatedAt };
}

/** Live rows, latest sermon first. runTests sees only its own rows and real calls never see test rows. */
function cgLiveQuestions_() {
  return readTable_('CgQuestions').rows.filter(function (r) {
    return r.id && !r.deletedAt && cgQuestionInScope_(r);
  }).sort(function (a, b) { return ymd_(a.sunday) < ymd_(b.sunday) ? 1 : -1; });
}

function cgQuestionInScope_(r) {
  var isTestRow = String(r.title || '').indexOf(TEST_PREFIX) === 0;
  return TEST_MODE ? isTestRow : !isTestRow;
}

/** The latest set without its text (Community Groups Home, the Guide tab's dot, the hub Home tile), or null. */
function cgLatestQuestions_() {
  if (!ensureTab_('CgQuestions')) return null;
  var r = cgLiveQuestions_()[0];
  if (!r) return null;
  var q = cgPublicQuestions_(r);
  delete q.body;
  return q;
}

/** Active leaders and support leaders of the live groups that discuss the sermon, once each, without exceptId. */
function cgQuestionRecipients_(exceptId) {
  var groups = {}, names = [], seen = {}, people = [];
  readTable_('CgGroups').rows.sort(cgSortGroups_).forEach(function (r) {
    if (!r.id || r.archivedAt || CG_Q_OWN_CONTENT_RE.test(unq_(r.name))) return;
    if (TEST_MODE !== (String(r.name).indexOf(TEST_PREFIX) === 0)) return;
    groups[r.id] = true;
    names.push(unq_(r.name));
  });
  var byId = indexById_(readTable_('People').rows);
  readTable_('CgMembers').rows.forEach(function (m) {
    if (!m.id || m.removedAt || !groups[m.groupId]) return;
    var role = cgTeamRole_(m.teamRole);
    if (role !== 'leader' && role !== 'support') return;
    var who = byId[m.personId];
    var email = who ? normEmail_(who.email) : '';
    if (!who || !bool_(who.active) || !isEmail_(email) || who.id === exceptId || seen[email]) return;
    seen[email] = true;
    people.push({ email: email, firstName: String(who.name || '').split(' ')[0] });
  });
  return { groups: names, people: people };
}

function cgQuestionsUrl_() {
  return String(setting_('app_url', '') || '').trim() ? appUrl_() : CG_Q_APP_URL;
}

/** "Sunday, January 17" */
function cgLongDay_(ymd) {
  return Utilities.formatDate(new Date(ymd + 'T12:00:00Z'), 'UTC', 'EEEE, MMMM d');
}

/**
 * Emails each person on their own (no shared To line). Returns {sent, failed, paused}. Never throws: the questions are
 * already saved. Paused when the day's email allowance is low, because sign-in codes come first (QUOTA_WARN_BELOW).
 */
function sendQuestionEmails_(people, subject, lines) {
  var out = { sent: 0, failed: 0, paused: false };
  var q = mailQuota_();
  if (q === null || q - people.length < QUOTA_WARN_BELOW) {
    console.log('Discussion questions email paused: daily email quota is low (' + q + ' left).');
    out.paused = people.length > 0;
    return out;
  }
  people.forEach(function (who) {
    try {
      sendEmail_(who.email, subject, ['Hi ' + (who.firstName || 'there') + ',', ''].concat(lines).join('\n'));
      out.sent++;
    } catch (e) {
      out.failed++;
      console.error('Discussion questions email failed: ' + e);
    }
  });
  return out;
}

/**
 * cgSaveQuestions {token, id?, sunday, passage, title, body, preacher?, email? (new only)} → {item, emailed, emailFailed,
 * emailPaused}. Elders only. One live set per sermon date. email: true on a NEW post emails the group leaders once
 * (emailedAt is set under the lock first); an edit never emails.
 */
function cgSaveQuestions_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  var isNew = p.id === undefined || p.id === null || p.id === '';
  if (!isNew && !cgIdOk_(p.id)) return invalid_('Unknown questions.');
  var sunday = typeof p.sunday === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.sunday) ?
    preachingYmd_(Number(p.sunday.slice(0, 4)), Number(p.sunday.slice(5, 7)), Number(p.sunday.slice(8))) : '';
  if (!sunday) return invalid_('Pick the sermon date.', 'sunday');
  var raw = { passage: optStr_(p.passage), title: optStr_(p.title), preacher: optStr_(p.preacher), body: optStr_(p.body) };
  var bad = Object.keys(raw).filter(function (k) { return raw[k] === null; })[0];
  if (bad) return invalid_('That must be text.', bad);
  if (p.email !== undefined && typeof p.email !== 'boolean') return invalid_('email must be true or false.', 'email');
  var fields = { sunday: sunday, passage: cleanLine_(raw.passage, PREACHING_MAX.passage), title: cleanLine_(raw.title, CG_GUIDE_TITLE_MAX),
    preacher: cleanLine_(raw.preacher, PREACHING_MAX.preacher), body: cleanText_(raw.body, CG_BODY_MAX) };
  if (!fields.passage) return invalid_('Add the passage.', 'passage');
  if (!fields.title) return invalid_('Add the sermon title.', 'title');
  if (reservedTestText_(fields.title)) return reservedFail_('title');
  if (!fields.body) return invalid_('Paste the questions.', 'body');
  if (raw.body.length > CG_BODY_MAX) return invalid_('That is too long. Keep it under ' + CG_BODY_MAX + ' characters.', 'body');
  var mail = isNew && p.email === true;
  var res = withLock_(function () {
    var table = readTable_('CgQuestions');
    var now = isoNow_();
    var live = table.rows.filter(function (r) { return r.id && !r.deletedAt && cgQuestionInScope_(r); });
    var row = isNew ? null : live.filter(function (r) { return r.id === p.id; })[0];
    if (!isNew && !row) return fail_('not-found', 'Those questions were not found. They may have been deleted.');
    if (live.some(function (r) { return ymd_(r.sunday) === sunday && r !== row; })) {
      return invalid_('Questions for that date are already posted. Open them in Materials to change them.', 'sunday');
    }
    if (isNew) {
      var obj = { id: Utilities.getUuid(), emailedAt: mail ? now : '', createdBy: g.auth.person.id, createdAt: now, updatedAt: now,
        deletedAt: '' };
      Object.keys(fields).forEach(function (k) { obj[k] = fields[k]; });
      row = asStored_('CgQuestions', obj, appendRow_('CgQuestions', obj));
    } else {
      fields.updatedAt = now;
      updateRow_(table, row, fields);
    }
    log_(g.auth.person.id, isNew ? 'cg.questions.add' : 'cg.questions.update', 'cg', row.id, '', 'sunday=' + sunday + '; title=' + fields.title);
    return { ok: true, item: cgPublicQuestions_(row), emailed: 0, emailFailed: 0, emailPaused: false };
  });
  if (!res.ok || !mail) return res;
  try {                                                   // after the lock: sending is slow, and the post already stands
    var r = sendQuestionEmails_(cgQuestionRecipients_(g.auth.person.id).people, 'Discussion questions: ' + fields.title,
      cgQuestionsPostedLines_(res.item));
    res.emailed = r.sent;
    res.emailFailed = r.failed;
    res.emailPaused = r.paused;
  } catch (e) {
    res.emailFailed = 1;
    console.error('cgSaveQuestions email: ' + e);
  }
  return res;
}

function cgQuestionsPostedLines_(q) {
  return ['The discussion questions for ' + cgLongDay_(q.sunday) + ' are in ' + appName_() + '. The sermon is “' + q.title + '” from ' +
    q.passage + '.', '', 'Open ' + appName_() + ' from your Home Screen and tap Community Groups. They are also in Guide › Materials.', '',
    'In a browser: ' + cgQuestionsUrl_() + '#guide/' + encodeURIComponent(q.id)];
}

/** cgDeleteQuestions {token, id} → {id}. Elders only. Soft delete. */
function cgDeleteQuestions_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.id)) return invalid_('Unknown questions.');
  return withLock_(function () {
    var table = readTable_('CgQuestions');
    var row = table.rows.filter(function (r) { return r.id === p.id && !r.deletedAt && cgQuestionInScope_(r); })[0];
    if (!row) return fail_('not-found', 'Those questions were not found. They may have been deleted.');
    var now = isoNow_();
    updateRow_(table, row, { deletedAt: now, updatedAt: now });
    log_(g.auth.person.id, 'cg.questions.delete', 'cg', row.id, '', 'sunday=' + ymd_(row.sunday));
    return { ok: true, id: row.id };
  });
}

/** Do groups discuss the sermon of this date? (CG_Q_WEEKS; a year with nothing listed counts as yes.) */
function cgQuestionWeek_(ymd) {
  var year = ymd.slice(0, 4);
  var listed = CG_Q_WEEKS.filter(function (w) { return w[0].slice(0, 4) === year; });
  return !listed.length || listed.some(function (w) { return ymd >= w[0] && ymd <= w[1]; });
}

/**
 * Who gets the reminder for one sermon: the elder(s) named in the calendar's Preacher column ("A / Maybe B" is read as two
 * names), else every elder (a guest, someone who isn't an elder and so can't post, or a blank).
 */
function cgQuestionPreachers_(preacher) {
  var key = function (v) { return String(v || '').toLowerCase().replace(/\s+/g, ' ').trim(); };
  var names = String(preacher || '').split(/\s*[\/,&+]\s*|\s+and\s+/i).map(key).filter(Boolean);
  var elders = readTable_('People').rows.filter(function (r) {
    return r.id && bool_(r.active) && hasAnyRole_(parseRoles_(r.roles), CG_ADMIN_ROLES) && isEmail_(normEmail_(r.email)) &&
      TEST_MODE === (String(r.name).indexOf(TEST_PREFIX) === 0);
  });
  var named = elders.filter(function (r) { return names.indexOf(key(r.name)) !== -1; });
  return { named: named.length > 0, people: (named.length ? named : elders).map(function (r) {
    return { email: normEmail_(r.email), firstName: String(r.name || '').split(' ')[0] };
  }) };
}

/**
 * The Thursday reminder. Called by the hourly syncs, so there is no trigger to set up; it does nothing except on a Thursday
 * from CG_Q_REMIND_HOUR on, once per sermon date. Returns what it did (for tests and the log). Never throws.
 */
function remindQuestions_() {
  try {
    var tz = hubTimezone_();
    var now = new Date(nowMs_());
    if (Utilities.formatDate(now, tz, 'EEE') !== 'Thu' || Number(Utilities.formatDate(now, tz, 'H')) < CG_Q_REMIND_HOUR) return 'not-now';
    var sunday = addDaysYmd_(todayIn_(tz), 3);
    if (!cgQuestionWeek_(sunday)) return 'off-week';
    if (!ensureTab_('CgQuestions') || !ensureTab_('PreachingCalendar')) return 'busy';
    if (cgLiveQuestions_().some(function (r) { return ymd_(r.sunday) === sunday; })) return 'posted';
    var claimed = withLock_(function () {                 // two syncs can run at once: only one may send
      var props = PropertiesService.getScriptProperties();
      if (props.getProperty(CG_Q_REMINDED_PROP) === sunday) return { ok: true, done: true };
      props.setProperty(CG_Q_REMINDED_PROP, sunday);
      return { ok: true };
    });
    if (!claimed.ok) return 'busy';
    if (claimed.done) return 'already';
    var row = readTable_('PreachingCalendar').rows.filter(function (r) {
      return r.id && !r.deletedAt && r.source === PREACHING_SOURCE && preachingRowInScope_(r) && ymd_(r.date) === sunday;
    })[0];
    var cal = row ? publicPreaching_(row) : { passage: '', preacher: '' };
    var to = cgQuestionPreachers_(cal.preacher);
    var day = cgLongDay_(sunday);
    var first = to.named ?
      'You’re preaching ' + (cal.passage ? '“' + cal.passage + '” ' : '') + 'on ' + day + ', and the discussion questions aren’t in ' + appName_() + ' yet.' :
      (cal.preacher ? cal.preacher + ' is on the calendar to preach on ' + day : 'The calendar has nobody to preach on ' + day) +
        ', and the discussion questions aren’t in ' + appName_() + ' yet.';
    var r = sendQuestionEmails_(to.people, 'Discussion questions for ' + day + ' are due tomorrow',
      [first + ' They’re due to group leaders on Friday.', '',
        'To post them, open ' + appName_() + ' from your Home Screen, then Community Groups › Guide › Post questions.', '',
        'In a browser: ' + cgQuestionsUrl_() + '#guide', '', 'If groups are off that week, you can ignore this.']);
    console.log('remindQuestions_: ' + sunday + ' sent=' + r.sent + ' failed=' + r.failed + ' paused=' + r.paused);
    if (!r.sent && to.people.length) {                    // nothing went out (low allowance, mail trouble): try again next hour
      PropertiesService.getScriptProperties().deleteProperty(CG_Q_REMINDED_PROP);
      return r.paused ? 'paused' : 'failed';
    }
    return 'sent:' + r.sent;
  } catch (e) {
    console.error('remindQuestions_: ' + e);
    return 'error';
  }
}

/**
 * Optional, by hand from the editor: sends ONE sample of each email to the first person in the People tab (the hub's owner,
 * the row initHub made). Nobody else gets anything and nothing is saved.
 */
function sendSampleQuestionEmails() {
  var me = readTable_('People').rows.filter(function (r) { return r.id && bool_(r.active) && hasAnyRole_(parseRoles_(r.roles), CG_ADMIN_ROLES); })[0];
  if (!me) throw new Error('No active elder in the People tab.');
  var to = [{ email: normEmail_(me.email), firstName: String(me.name || '').split(' ')[0] }];
  var a = sendQuestionEmails_(to, 'SAMPLE: Discussion questions: Coming Home',
    cgQuestionsPostedLines_({ id: 'sample', sunday: '2027-01-17', title: 'Coming Home', passage: 'Luke 15:11-32' }));
  console.log('Sample sent to the owner only: ' + a.sent);
  return a.sent;
}

/* ---- elder admin ---- */

/**
 * cgAdmin {token} → {groups (live, then archived), members, people, guests, households, unassignedLeaders}. Elders only.
 * people = active People {id, name, groupLeader, elder} for the assignment picker (no emails).
 */
function cgAdmin_(p) {
  var g = requireCgAdmin_(p);
  if (g.error) return g.error;
  var d = cgLoad_(g.auth);
  cgLoadPlacements_(d);
  cgLoadGuests_(d);
  cgLoadHouseholds_(d);
  var live = d.liveGroups.slice().sort(cgSortGroups_).map(function (gr) { return cgGroupSummary_(gr, d); });
  var archived = d.groups.filter(function (gr) { return !!gr.archivedAt; })
    .sort(function (a, b) { return parseMs_(b.archivedAt) - parseMs_(a.archivedAt); })
    .map(function (gr) { return cgGroupSummary_(gr, d); });
  var assigned = {};
  d.members.forEach(function (m) { assigned[m.personId] = true; });
  var people = d.people.filter(function (r) { return r.id && bool_(r.active); }).map(function (r) {
    var roles = parseRoles_(r.roles);
    return { id: r.id, name: r.name, groupLeader: roles.indexOf('group_leader') !== -1, elder: roles.indexOf('elder') !== -1 };
  }).sort(cgByName_);
  var placedIds = {};
  d.placements.forEach(function (x) { placedIds[x.householdId] = true; });
  return {
    ok: true,
    groups: live.concat(archived),
    members: d.members.map(function (m) { return cgPublicMember_(m, d); }).sort(function (a, b) {
      return (a.groupName.toLowerCase() < b.groupName.toLowerCase() ? -1 : a.groupName.toLowerCase() > b.groupName.toLowerCase() ? 1 : 0) ||
        (CG_TEAM_RANK[a.teamRole] - CG_TEAM_RANK[b.teamRole]) || cgByName_(a, b);
    }),
    people: people,
    unassignedLeaders: people.filter(function (x) { return x.groupLeader && !assigned[x.id]; }),
    guests: d.guests.map(function (x) { return cgPublicGuest_(x, d); }).sort(cgSortGuests_),
    households: { total: d.households.length, unplaced: d.households.filter(function (h) { return !placedIds[h.id]; }).length }
  };
}

/* ---- one-time setup + import (run from the Apps Script editor) ---- */

/**
 * Run ONCE from the editor (Run › setupCommunityGroups). Creates the Community Groups tabs with their headers. Safe to
 * run again: existing tabs and their rows are left exactly as they are (a tab with unexpected headers stops it with an
 * error instead of being changed).
 */
function setupCommunityGroups() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) throw new Error('setupCommunityGroups: the hub is busy, try again in a minute.');
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    CG_TABS.forEach(function (name) {
      var existed = !!ss.getSheetByName(name);
      setupTab_(ss, name);
      ensuredTabs_[name] = true;
      console.log('setupCommunityGroups: ' + name + (existed ? ' was already there (rows left as they are).' : ' created.'));
    });
    console.log('setupCommunityGroups: done.');
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
  return 'ok';
}

/**
 * Run ONCE from the editor (Run › linkCgPeopleByEmail; no argument = DRY RUN, nothing is written). Links church-list
 * people to hub accounts by email, only where it is unambiguous on both sides: the person is a live adult with no link
 * yet, their email is on exactly ONE live adult row of the church list, and exactly one People row (active) has it.
 * Everything else is skipped and left for an elder to link by hand in the app. It never creates accounts, never changes
 * People, roles or memberships. Logging is counts only (no names, no emails). Apply it with linkCgPeopleByEmailApply().
 * A future refresh or re-import of the church list must upsert by id / legacyId and never clear personId.
 */
function linkCgPeopleByEmail(dryRun) {
  var dry = dryRun !== false;
  if (!ensureCgTabs_()) throw new Error('linkCgPeopleByEmail: the hub is busy, try again in a minute.');
  var lock = scriptLock_(LOCK_WAIT_MS);       // the real script lock (a no-op inside runTests, which already holds it)
  if (!lock) throw new Error('linkCgPeopleByEmail: the hub is busy, try again in a minute.');
  var c = { dryRun: dry, liveAdults: 0, alreadyLinked: 0, noEmail: 0, sharedEmail: 0, noAccount: 0, inactiveAccount: 0,
    ambiguousAccount: 0, wouldLink: 0, linked: 0 };
  try {
    var people = readTable_('People').rows;
    var hhT = readTable_('CgHouseholds');
    var hpT = readTable_('CgHouseholdPeople');
    var liveHh = {};
    hhT.rows.forEach(function (r) { if (r.id && !r.removedAt) liveHh[r.id] = true; });
    var adults = hpT.rows.filter(function (x) {
      // In runTests only __test__ rows are ever considered or written, so a test can never link a real person.
      return x.id && !x.removedAt && liveHh[x.householdId] && !cgIsChild_(x) &&
        (!TEST_MODE || String(x.name).indexOf(TEST_PREFIX) === 0);
    });
    var adultEmail = {};
    adults.forEach(function (x) {
      var e = normEmail_(unq_(x.email));
      if (isEmail_(e)) adultEmail[e] = (adultEmail[e] || 0) + 1;
    });
    var byEmail = {};
    people.forEach(function (r) {
      var e = normEmail_(r.email);
      if (r.id && e && (!TEST_MODE || isTestPerson_(r))) (byEmail[e] = byEmail[e] || []).push(r);
    });
    c.liveAdults = adults.length;
    adults.forEach(function (x) {
      if (x.personId) { c.alreadyLinked++; return; }
      var e = normEmail_(unq_(x.email));
      if (!isEmail_(e)) { c.noEmail++; return; }
      if (adultEmail[e] > 1) { c.sharedEmail++; return; }
      var m = byEmail[e] || [];
      if (!m.length) { c.noAccount++; return; }
      if (m.length > 1) { c.ambiguousAccount++; return; }
      if (!bool_(m[0].active)) { c.inactiveAccount++; return; }
      c.wouldLink++;
      if (!dry) {
        updateRow_(hpT, x, { personId: m[0].id, updatedAt: isoNow_() });
        c.linked++;
      }
    });
    if (!dry && c.linked) log_('', 'cg.link.bulk', 'cg', '', '', 'linked=' + c.linked + '; via=email');
  } finally {
    try { flush_(); } finally { lock.releaseLock(); }
  }
  var summary = Object.keys(c).map(function (k) { return k + '=' + c[k]; }).join(', ');
  console.log('linkCgPeopleByEmail: ' + summary);   // counts only: never a name or an email
  return summary;
}

/** The editor's Run button passes no argument, so this is the "apply it for real" entry point. */
function linkCgPeopleByEmailApply() {
  return linkCgPeopleByEmail(false);
}

/*
 * The one-time import from the old Community Groups Sheet (importCommunityGroups) was removed in security batch 1
 * (Dec 11, 2026): the migration is finished, and removing it means this script never opens another spreadsheet by id,
 * so the project can run on the narrower spreadsheets.currentonly scope. CgLegacyLeaders
 * keeps the old leaders checklist the import wrote; nothing in the hub writes to it any more.
 */

/* ------------------------------------------------------------------ */
/* Journey Class (Cristian approved Dec 10 2026; build Dec 11 2026)     */
/* docs/journey-mini-spec.md. Rules baked in here:                      */
/*  - A term is a first-class record (JcTerms); each cohort is a new    */
/*    term, past terms stay readable as history (archived = frozen).    */
/*  - Prospects (Invite) are term-independent; "committed" puts the     */
/*    person on a term's student list.                                  */
/*  - Every permission is a capability in JC_CAPS, checked on the       */
/*    server for every call. All are elder-only today (Cristian has not */
/*    decided on teachers / childcare roles); widen one array later.    */
/*  - Contact details (phones, emails, households, children) go only to */
/*    the "contact" capability. Notes are light: no pastoral care notes */
/*    before the subdomain move.                                        */
/*  - Planning Center sync is built but OFF unless the Script Property  */
/*    JOURNEY_PC_SYNC_ENABLED is "true" (see syncJourneyPlanningCenter).*/
/*  - Log rows carry ids only (no names, phones, emails or notes).      */
/*    Attendance taps are not logged (each JcAttendance row keeps       */
/*    markedBy + updatedAt) so the Log tail used by Updates isn't       */
/*    flooded.                                                          */
/* ------------------------------------------------------------------ */

var JC_AREA_ROLES = ['elder'];                 // open the area at all (same as AREAS)
/* Capabilities. Widening later = add a role here (and to JC_AREA_ROLES / AREAS / ROLES if it's a new role). */
var JC_CAPS = {
  terms:       ['elder'],   // add / edit / archive terms
  schedule:    ['elder'],   // edit a week (date, milestone, teacher, chapter, announcements)
  attendance:  ['elder'],   // take class attendance
  invite:      ['elder'],   // see / add / claim / mark prospects
  claimsAdmin: ['elder'],   // release or reassign someone else's claim
  students:    ['elder'],   // add / edit / remove students and their children
  contact:     ['elder'],   // see phones, emails, households and children (prospects, students, volunteers)
  interviews:  ['elder'],   // membership pipeline (questionnaire, background check, interview, joining)
  childcare:   ['elder']    // childcare schedule, volunteers and child attendance
};
var JC_TABS = ['JcTerms', 'JcWeeks', 'JcProspects', 'JcStudents', 'JcChildren', 'JcAttendance', 'JcChildcare',
  'JcVolunteers'];
var JC_PROSPECT_STATUSES = ['going_to_reach_out', 'reached_out', 'committed', 'not_now'];   // '' = no marker yet
var JC_BG_STATUSES = ['not_started', 'requested', 'pending', 'cleared', 'expired', 'not_required'];
var JC_BG_OK = ['cleared', 'not_required'];
var JC_JOINING = ['yes', 'no', 'undecided'];
var JC_TERM_STATUSES = ['active', 'archived'];
var JC_DELETE = {   // jcDelete kinds → tab + capability
  prospect:  { tab: 'JcProspects', cap: 'invite' },
  student:   { tab: 'JcStudents', cap: 'students' },
  child:     { tab: 'JcChildren', cap: 'students' },
  volunteer: { tab: 'JcVolunteers', cap: 'childcare' }
};
var JC_DEFAULT_WEEKS = 8;
var JC_DEFAULT_REQUIRED = 5;         // sessions attended for membership eligibility
var JC_DEFAULT_Q_WEEK = 7;           // questionnaire due week
var JC_MAX_WEEKS = 16;
var JC_MAX_VOLUNTEERS = 3;
var JC_NAME_MAX = 80;
var JC_TERM_NAME_MAX = 60;
var JC_ROOM_MAX = 40;
var JC_PHONE_MAX = 40;
var JC_FIELD_MAX = 80;
var JC_NOTE_MAX = 300;               // light notes only (no Shepherding-level care notes before the subdomain move)
var JC_ANNOUNCE_MAX = 1000;
var JC_MILESTONE_MAX = 200;
var JC_CHAPTER_MAX = 20;
var JC_CHAPTER_TITLE_MAX = 120;
var JC_AGE_MAX = 12;
var JC_PROSPECT_MIN_MONTHS = 6;      // Planning Center prospects: in the church database at least this long
/* The curriculum, week by week (chapter, title). Chapter 9 has no title in the source; it stays editable. */
var JC_CURRICULUM = [['1', 'Chosen by God'], ['2', 'The Gospel'], ['3 & 4', 'The Church & Membership'],
  ['5', 'Spiritual Gifts'], ['6', 'Community'], ['7', 'Giving & Serving'], ['8', 'Church Leadership'], ['9', '']];
/* Milestones for a new term: [week, text, core, owner]; week 'Q' = the questionnaire due week, 'last' = the last week. */
var JC_MILESTONES = [
  [1, 'Welcome night: hand out the membership questionnaire', true, 'Elders'],
  [2, 'Childcare volunteers confirmed for the term', false, 'Childcare'],
  [4, 'Mid-term attendance check', false, 'Elders'],
  [5, 'Start booking pastoral interviews', true, 'Elders'],
  ['Q', 'Membership questionnaires due', true, 'Students'],
  ['last', 'Last class: interviews wrap up', true, 'Elders']
];
var JC_FORBIDDEN = 'Journey Class is for elders.';
var JC_CAP_FORBIDDEN = 'Only elders can do that in Journey Class.';
var JC_TERM_GONE = 'That term was not found.';
var JC_ARCHIVED = 'This term is archived. Restore it (Edit term › Active) to make changes.';
var JC_NO_TERM = 'Add a Journey Class term first (Schedule › New term).';

function jcCan_(auth, cap) {
  return hasAnyRole_(auth.roles, JC_AREA_ROLES) && hasAnyRole_(auth.roles, JC_CAPS[cap] || []);
}

/** Creates any missing Journey Class tab (lock-free once they exist). False only if the lock was busy. */
function ensureJcTabs_() {
  for (var i = 0; i < JC_TABS.length; i++) if (!ensureTab_(JC_TABS[i])) return false;
  return true;
}

/** Authenticates, requires the area (JC_AREA_ROLES) and, if given, a capability; makes sure the tabs exist. */
function requireJc_(p, cap) {
  var g = requireRoles_(p, JC_AREA_ROLES, JC_FORBIDDEN);
  if (g.error) return g;
  if (cap && !jcCan_(g.auth, cap)) return { error: fail_('forbidden', JC_CAP_FORBIDDEN) };
  if (!ensureJcTabs_()) return { error: busy_() };
  return g;
}

/** One read of every Journey tab + People. d.t[name] = table; rows are mutated in place by writes (jcAppend_). */
function jcLoad_(auth) {
  var d = { auth: auth, me: auth.person.id, t: {}, today: todayIn_(hubTimezone_()) };
  JC_TABS.forEach(function (n) { d.t[n] = readTable_(n); });
  d.people = readTable_('People').rows;
  d.peopleById = indexById_(d.people);
  return d;
}

/** Live rows of a Journey tab (has an id, not soft-deleted). */
function jcRows_(d, name) {
  return d.t[name].rows.filter(function (r) { return r.id && !r.deletedAt; });
}

function jcAppend_(d, name, obj) {
  var rowNum = appendRow_(name, obj);
  var stored = asStored_(name, obj, rowNum);
  d.t[name].rows.push(stored);
  return stored;
}

function jcAppendMany_(d, name, objs) {
  if (!objs.length) return;
  var first = getSheet_(name).getLastRow() + 1;
  appendRows_(name, objs);
  objs.forEach(function (o, i) { d.t[name].rows.push(asStored_(name, o, first + i)); });
}

function jcNameKey_(v) {
  return unq_(v).replace(/\s+/g, ' ').trim().toLowerCase();
}

function jcByName_(a, b) {
  var x = jcNameKey_(a.name), y = jcNameKey_(b.name);
  return x < y ? -1 : x > y ? 1 : 0;
}

function jcTermWeeks_(t) {
  var n = toInt_(t.weeks);
  return n >= 1 && n <= JC_MAX_WEEKS ? n : JC_DEFAULT_WEEKS;
}

function jcTermStatus_(v) {
  return status_(v) === 'archived' ? 'archived' : 'active';
}

function jcIsElderRow_(r) {
  return !!r && bool_(r.active) && parseRoles_(r.roles).indexOf(ADMIN_ROLE) !== -1;
}

function jcPublicTerm_(t) {
  var weeks = jcTermWeeks_(t);
  var start = ymd_(t.startDate);
  var req = toInt_(t.sessionsRequired);
  var q = toInt_(t.questionnaireDueWeek);
  return {
    id: t.id, name: unq_(t.name), startDate: start, endDate: start ? addDaysYmd_(start, 7 * (weeks - 1)) : '',
    weeks: weeks, sessionsRequired: req >= 1 && req <= weeks ? req : Math.min(JC_DEFAULT_REQUIRED, weeks),
    questionnaireDueWeek: q >= 1 && q <= weeks ? q : Math.min(JC_DEFAULT_Q_WEEK, weeks),
    classRoom: unq_(t.classRoom), childcareRoom: unq_(t.childcareRoom), status: jcTermStatus_(t.status),
    demo: bool_(t.demo)
  };
}

/**
 * The term the app opens on: an active term running now (latest start), else the next upcoming one, else the most
 * recent past one. null when there is no active term.
 */
function jcCurrentTerm_(d) {
  var live = jcRows_(d, 'JcTerms').filter(function (t) { return jcTermStatus_(t.status) === 'active' && ymd_(t.startDate); });
  var pub = live.map(function (t) { return { row: t, p: jcPublicTerm_(t) }; });
  var running = pub.filter(function (x) { return x.p.startDate <= d.today && d.today <= addDaysYmd_(x.p.endDate, 6); })
    .sort(function (a, b) { return a.p.startDate < b.p.startDate ? 1 : -1; });
  if (running.length) return running[0].row;
  var next = pub.filter(function (x) { return x.p.startDate > d.today; })
    .sort(function (a, b) { return a.p.startDate < b.p.startDate ? -1 : 1; });
  if (next.length) return next[0].row;
  var past = pub.sort(function (a, b) { return a.p.startDate < b.p.startDate ? 1 : -1; });
  return past.length ? past[0].row : null;
}

/** Sunday that starts the week of ymd. */
function jcWeekStart_(ymd) {
  return addDaysYmd_(ymd, -new Date(ymd + 'T00:00:00Z').getUTCDay());
}

/** done (an earlier week) | this_week (same Sunday–Saturday week as today) | upcoming. */
function jcWeekStatus_(date, today) {
  if (!date) return 'upcoming';
  var ws = jcWeekStart_(today);
  if (date < ws) return 'done';
  if (date <= addDaysYmd_(ws, 6)) return 'this_week';
  return 'upcoming';
}

function jcDaysBetween_(from, to) {
  return Math.round((new Date(to + 'T00:00:00Z').getTime() - new Date(from + 'T00:00:00Z').getTime()) / DAY_MS);
}

function jcMonthsSince_(ymd, today) {
  if (!ymd || ymd > today) return 0;
  var a = ymd.split('-').map(Number), b = today.split('-').map(Number);
  var m = (b[0] - a[0]) * 12 + (b[1] - a[1]);
  if (b[2] < a[2]) m--;
  return Math.max(0, m);
}

function jcBg_(v) {
  var s = status_(v);
  return JC_BG_STATUSES.indexOf(s) === -1 ? '' : s;
}

function jcJoining_(v) {
  var s = status_(v);
  return JC_JOINING.indexOf(s) === -1 ? '' : s;
}

function jcProspectStatus_(v) {
  var s = status_(v);
  return JC_PROSPECT_STATUSES.indexOf(s) === -1 ? '' : s;
}

/** Membership pipeline status for a student (Pastoral Interviews). */
function jcInterviewStatus_(s, eligible, today) {
  var joining = jcJoining_(s.joining);
  var date = ymd_(s.interviewDate);
  if (joining === 'no') return { key: 'not_joining', label: 'Not joining' };
  if (!bool_(s.questionnaireReceived)) return { key: 'needs_questionnaire', label: 'Needs questionnaire' };
  if (!date) return { key: 'needs_interview_date', label: 'Needs interview date' };
  if (date > today) return { key: 'scheduled', label: 'Interview scheduled' };
  if (joining !== 'yes') return { key: 'undecided', label: 'Undecided' };
  if (!eligible) return { key: 'needs_sessions', label: 'Needs sessions' };
  return { key: 'ready', label: 'Ready' };
}

/** Week row for the curriculum + milestones of a new term. */
function jcNewWeek_(term, n, now, demo) {
  var p = jcPublicTerm_(term);
  var cur = JC_CURRICULUM[n - 1] || ['', ''];
  var ms = null;
  JC_MILESTONES.forEach(function (m) {
    var w = m[0] === 'Q' ? p.questionnaireDueWeek : m[0] === 'last' ? p.weeks : m[0];
    if (!ms && w === n) ms = m;
  });
  return {
    id: Utilities.getUuid(), termId: term.id, week: n, date: p.startDate ? addDaysYmd_(p.startDate, 7 * (n - 1)) : '',
    milestone: ms ? ms[1] : '', milestoneCore: ms ? ms[2] : false, milestoneOwner: ms ? ms[3] : '', teacherId: '',
    chapter: cur[0], chapterTitle: cur[1], announcements: '', demo: !!demo, createdAt: now, updatedAt: now
  };
}

/** Adds the missing week rows 1..term.weeks of a term. */
function jcEnsureWeeks_(d, term, now) {
  var have = {};
  d.t.JcWeeks.rows.forEach(function (w) { if (w.id && w.termId === term.id) have[toInt_(w.week)] = true; });
  var add = [];
  for (var n = 1; n <= jcTermWeeks_(term); n++) if (!have[n]) add.push(jcNewWeek_(term, n, now, bool_(term.demo)));
  jcAppendMany_(d, 'JcWeeks', add);
}

function jcHasDemo_(d) {
  return JC_TABS.some(function (n) { return d.t[n].rows.some(function (r) { return r.id && bool_(r.demo); }); });
}

/**
 * The whole Journey Class picture for one term (default: jcCurrentTerm_), with every calculation done here:
 * attendance per week and per student, eligibility and pace, interview status and days out, childcare warnings and
 * the dashboard. Sections follow the caller's capabilities (contact details only with "contact", etc.).
 */
function jcBundle_(d, termId) {
  var auth = d.auth;
  var can = {};
  Object.keys(JC_CAPS).forEach(function (k) { can[k] = jcCan_(auth, k); });
  var today = d.today;
  var termRows = jcRows_(d, 'JcTerms');
  var current = jcCurrentTerm_(d);
  var termRow = termId ? findById_(termRows, termId) : current;
  var out = {
    ok: true, today: today, can: can, demo: jcHasDemo_(d), pcSync: !!jcPcSettings_().enabled,
    terms: termRows.map(function (t) {
      var x = jcPublicTerm_(t);
      x.current = !!current && current.id === t.id;
      return x;
    }).sort(function (a, b) { return a.startDate < b.startDate ? 1 : a.startDate > b.startDate ? -1 : 0; }),
    elders: d.people.filter(jcIsElderRow_).map(function (r) { return { id: r.id, name: r.name }; }).sort(jcByName_),
    term: null, weeks: [], currentWeek: 0, students: [], children: [], attendance: { student: {}, child: {} },
    childcare: [], volunteers: [], prospects: [], dashboard: null
  };
  var personName = function (id) { var r = id ? d.peopleById[id] : null; return r ? r.name : ''; };

  // Prospects (term-independent).
  if (can.invite) {
    out.prospects = jcRows_(d, 'JcProspects').map(function (r) {
      var first = ymd_(r.firstSeen);
      var o = {
        id: r.id, name: unq_(r.name), household: '', notes: unq_(r.notes), firstSeen: first,
        monthsAt: first ? jcMonthsSince_(first, today) : null, source: r.source === PC_SOURCE ? PC_SOURCE : 'manual',
        status: jcProspectStatus_(r.status), statusByName: personName(r.statusBy), statusAt: r.statusAt || '',
        claimedBy: r.claimedBy || '', claimedByName: personName(r.claimedBy) || unq_(r.claimedByName),
        claimedAt: r.claimedAt || '', mine: !!r.claimedBy && r.claimedBy === d.me, studentId: r.studentId || '',
        demo: bool_(r.demo), createdAt: r.createdAt
      };
      if (can.contact) { o.phone = unq_(r.phone); o.email = unq_(r.email); o.household = unq_(r.household); }
      return o;
    }).sort(jcByName_);
  }
  if (!termRow) return out;

  var T = jcPublicTerm_(termRow);
  out.term = T;
  var nW = T.weeks;
  var byWeek = {};
  jcRows_(d, 'JcWeeks').forEach(function (w) {
    var n = toInt_(w.week);
    if (w.termId === termRow.id && n >= 1 && n <= nW && !byWeek[n]) byWeek[n] = w;
  });
  var students = jcRows_(d, 'JcStudents').filter(function (s) { return s.termId === termRow.id; }).sort(jcByName_);
  var studentById = indexById_(students);
  var children = jcRows_(d, 'JcChildren').filter(function (c) { return !!studentById[c.studentId]; }).sort(jcByName_);
  var childById = indexById_(children);
  var att = { student: {}, child: {} };
  jcRows_(d, 'JcAttendance').forEach(function (a) {
    if (a.termId !== termRow.id || !bool_(a.present)) return;
    var n = toInt_(a.week);
    if (n < 1 || n > nW) return;
    var type = a.personType === 'child' ? 'child' : 'student';
    if (!(type === 'child' ? childById : studentById)[a.personId]) return;
    (att[type][n] = att[type][n] || {})[a.personId] = true;
  });
  var countIn = function (map) { return map ? Object.keys(map).length : 0; };
  var enrolled = students.length;

  // Weeks.
  var held = 0, heldPresent = 0, thisWeek = 0, lastHeld = 0;
  for (var n = 1; n <= nW; n++) {
    var w = byWeek[n] || {};
    var date = ymd_(w.date) || (T.startDate ? addDaysYmd_(T.startDate, 7 * (n - 1)) : '');
    var status = jcWeekStatus_(date, today);
    var isHeld = !!date && date <= today;
    var present = countIn(att.student[n]);
    if (isHeld) { held++; heldPresent += present; lastHeld = n; }
    if (status === 'this_week' && !thisWeek) thisWeek = n;
    out.weeks.push({
      id: w.id || '', week: n, date: date, status: status, held: isHeld,
      milestone: unq_(w.milestone), milestoneCore: bool_(w.milestoneCore), milestoneOwner: unq_(w.milestoneOwner),
      teacherId: w.teacherId || '', teacherName: personName(w.teacherId),
      chapter: unq_(w.chapter), chapterTitle: unq_(w.chapterTitle), announcements: unq_(w.announcements),
      presentCount: present,
      attendancePct: enrolled && (isHeld || present) ? Math.round(100 * present / enrolled) : null,
      questionnaireDue: n === T.questionnaireDueWeek
    });
  }
  out.currentWeek = thisWeek || lastHeld || 1;
  Object.keys(att.student).forEach(function (k) { out.attendance.student[k] = Object.keys(att.student[k]); });
  if (can.childcare) Object.keys(att.child).forEach(function (k) { out.attendance.child[k] = Object.keys(att.child[k]); });
  var remaining = nW - held;

  // Students.
  var dash = {
    enrolled: enrolled, weeksDone: held, weeksTotal: nW,
    avgAttendance: enrolled && held ? Math.round(100 * heldPresent / (enrolled * held)) : null,
    metRequirement: 0, belowPace: 0, questionnairesIn: 0, questionnairesOut: 0, interviewsScheduled: 0, ready: 0,
    joining: { yes: 0, undecided: 0, no: 0 }, incompleteContact: 0,
    childcare: { unstaffed: [], notCleared: [], unconfirmed: [] }, eligibility: []
  };
  var kidsByStudent = {};
  children.forEach(function (c) { (kidsByStudent[c.studentId] = kidsByStudent[c.studentId] || []).push(c); });
  out.students = students.map(function (s) {
    var attended = 0;
    for (var k = 1; k <= nW; k++) if (att.student[k] && att.student[k][s.id]) attended++;
    var eligible = attended >= T.sessionsRequired;
    var pace = eligible ? 'met' : attended + remaining < T.sessionsRequired ? 'below'
      : attended + remaining === T.sessionsRequired ? 'at_risk' : 'on_track';
    var phone = unq_(s.phone), email = unq_(s.email);
    var o = {
      id: s.id, name: unq_(s.name), source: s.source === PC_SOURCE ? PC_SOURCE : s.source === 'prospect' ? 'prospect' : 'manual',
      prospectId: s.prospectId || '', pcProfile: bool_(s.pcProfile), demo: bool_(s.demo),
      complete: !!(phone && email), attended: attended, rate: held ? Math.round(100 * attended / held) : null,
      eligible: eligible, pace: pace
    };
    if (eligible) dash.metRequirement++;
    if (pace === 'below') dash.belowPace++;
    if (!o.complete) dash.incompleteContact++;
    dash.eligibility.push({ studentId: s.id, name: o.name, attended: attended, required: T.sessionsRequired,
      eligible: eligible, pace: pace });
    if (can.contact) {
      o.phone = phone; o.email = email; o.household = unq_(s.household);
      o.missing = [phone ? '' : 'phone', email ? '' : 'email'].filter(Boolean);
      o.children = (kidsByStudent[s.id] || []).map(function (c) { return { id: c.id, name: unq_(c.name), age: unq_(c.age) }; });
    }
    if (can.interviews) {
      var q = bool_(s.questionnaireReceived);
      var iDate = ymd_(s.interviewDate);
      var st = jcInterviewStatus_(s, eligible, today);
      o.questionnaireReceived = q; o.questionnaireDate = ymd_(s.questionnaireDate);
      o.bgStatus = jcBg_(s.bgStatus); o.bgDate = ymd_(s.bgDate);
      o.interviewElderId = s.interviewElderId || ''; o.interviewElderName = personName(s.interviewElderId);
      o.interviewLocation = unq_(s.interviewLocation); o.interviewDate = iDate; o.interviewTime = hm_(s.interviewTime);
      o.joining = jcJoining_(s.joining); o.notes = unq_(s.notes);
      o.interviewStatus = st.key; o.interviewStatusLabel = st.label;
      o.daysOut = iDate ? jcDaysBetween_(today, iDate) : null;
      if (q) dash.questionnairesIn++; else dash.questionnairesOut++;
      if (iDate) dash.interviewsScheduled++;
      if (st.key === 'ready') dash.ready++;
      dash.joining[o.joining === 'yes' ? 'yes' : o.joining === 'no' ? 'no' : 'undecided']++;
    }
    return o;
  });
  if (!can.interviews) {
    ['questionnairesIn', 'questionnairesOut', 'interviewsScheduled', 'ready'].forEach(function (k) { dash[k] = null; });
    dash.joining = null;
  }

  // Childcare.
  if (can.childcare) {
    var vols = jcRows_(d, 'JcVolunteers').sort(jcByName_);
    var volByKey = {};
    vols.forEach(function (v) { volByKey[jcNameKey_(v.name)] = v; });
    out.volunteers = vols.map(function (v) {
      var o = { id: v.id, name: unq_(v.name), bgStatus: jcBg_(v.bgStatus), bgDate: ymd_(v.bgDate),
        cleared: JC_BG_OK.indexOf(jcBg_(v.bgStatus)) !== -1, demo: bool_(v.demo) };
      if (can.contact) { o.phone = unq_(v.phone); o.email = unq_(v.email); }
      return o;
    });
    out.children = children.map(function (c) {
      var s = studentById[c.studentId];
      return { id: c.id, studentId: c.studentId, name: unq_(c.name), age: unq_(c.age), household: unq_(s.household),
        parentName: unq_(s.name), demo: bool_(c.demo) };
    });
    var ccByWeek = {};
    d.t.JcChildcare.rows.forEach(function (r) {
      var k = toInt_(r.week);
      if (r.id && r.termId === termRow.id && !ccByWeek[k]) ccByWeek[k] = r;
    });
    out.childcare = out.weeks.map(function (wk) {
      var r = ccByWeek[wk.week] || {};
      var names = [r.volunteer1, r.volunteer2, r.volunteer3].map(unq_).map(function (x) { return x.trim(); }).filter(Boolean);
      var volunteers = names.map(function (nm) {
        var v = volByKey[jcNameKey_(nm)];
        var bg = v ? jcBg_(v.bgStatus) : '';
        return { name: nm, volunteerId: v ? v.id : '', bgStatus: bg,
          match: !v ? 'unmatched' : JC_BG_OK.indexOf(bg) !== -1 ? 'cleared' : 'not_cleared' };
      });
      var c = { week: wk.week, date: wk.date, status: wk.status, room: unq_(r.room) || T.childcareRoom,
        volunteers: volunteers, confirmed: bool_(r.confirmed), notes: unq_(r.notes),
        kidsIn: countIn(att.child[wk.week]), warnings: [] };
      if (wk.status !== 'done') {
        if (!volunteers.length) { c.warnings.push('unstaffed'); dash.childcare.unstaffed.push(wk.week); }
        volunteers.forEach(function (v) {
          if (v.match !== 'cleared') {
            c.warnings.push(v.match);
            dash.childcare.notCleared.push({ week: wk.week, name: v.name, match: v.match });
          }
        });
        if (volunteers.length && !c.confirmed) dash.childcare.unconfirmed.push(wk.week);
      }
      return c;
    });
  } else {
    dash.childcare = null;
  }
  out.dashboard = dash;
  return out;
}

/** The term a write should answer with: p.termId when it's a live term, else the current one. */
function jcViewTerm_(d, p) {
  return typeof p.termId === 'string' && findById_(jcRows_(d, 'JcTerms'), p.termId) ? p.termId : '';
}

/** Optional one-line text field (patch semantics: undefined = not sent). Returns {skip} | {value} | {error}. */
function jcLine_(p, key, max, label) {
  if (p[key] === undefined) return { skip: true };
  var v = optStr_(p[key]);
  if (v === null) return { error: invalid_(label + ' must be text.', key) };
  return { value: cleanLine_(v, max) };
}

function jcBoolField_(p, key, label) {
  if (p[key] === undefined) return { skip: true };
  if (typeof p[key] !== 'boolean') return { error: invalid_(label + ' must be true or false.', key) };
  return { value: p[key] };
}

function jcDateField_(p, key, label) {
  if (p[key] === undefined) return { skip: true };
  var v = optStr_(p[key]);
  if (v === null || (v && !validYmd_(v))) return { error: invalid_(label, key) };
  return { value: v };
}

/** Applies a list of field results to patch; returns the first error reply or null. */
function jcCollect_(patch, list) {
  for (var i = 0; i < list.length; i++) {
    var r = list[i][1];
    if (r.error) return r.error;
    if (!r.skip) patch[list[i][0]] = r.value;
  }
  return null;
}

/** Contact fields (phone, email, household) with patch semantics. */
function jcContactFields_(p, patch) {
  var err = jcCollect_(patch, [
    ['phone', jcLine_(p, 'phone', JC_PHONE_MAX, 'Phone')],
    ['household', jcLine_(p, 'household', JC_FIELD_MAX, 'Household')]
  ]);
  if (err) return err;
  if (p.email !== undefined) {
    var e = optStr_(p.email);
    if (e === null) return invalid_('Email must be text.', 'email');
    e = normEmail_(e);
    if (e && !isEmail_(e)) return invalid_('That email doesn’t look right.', 'email');
    if (reservedTestText_(e)) return reservedFail_('email');
    patch.email = e;
  }
  return null;
}

function jcNameField_(p, patch, isNew, label) {
  if (!isNew && p.name === undefined) return null;
  if (typeof p.name !== 'string') return invalid_('Add ' + label + '.', 'name');
  var n = cleanLine_(p.name, JC_NAME_MAX);
  if (!n) return invalid_('Add ' + label + '.', 'name');
  if (reservedTestText_(n)) return reservedFail_('name');
  patch.name = n;
  return null;
}

function jcIdOk_(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 100;
}

function jcIsNew_(p) {
  return p.id === undefined || p.id === null || p.id === '';
}

function jcTermFor_(d, termId) {
  return termId ? findById_(jcRows_(d, 'JcTerms'), termId) : null;
}

/* ---- read ---- */

/** journeyGet {token, termId?} → the bundle (jcBundle_). Area role only. */
function journeyGet_(p) {
  var g = requireJc_(p);
  if (g.error) return g.error;
  var termId = optStr_(p.termId);
  if (termId === null || termId.length > 100) return invalid_('Unknown term.', 'termId');
  var d = jcLoad_(g.auth);
  if (termId && !jcTermFor_(d, termId)) return fail_('not-found', JC_TERM_GONE);
  return jcBundle_(d, termId);
}

/* ---- terms + schedule ---- */

/**
 * jcSaveTerm {token, id?, name, startDate, weeks?, sessionsRequired?, questionnaireDueWeek?, classRoom?, childcareRoom?,
 * status?} → bundle for that term. Create makes the week rows with the curriculum and milestones. Edit is a patch;
 * more weeks adds rows, a new start date moves every week that was still on its default date.
 */
function jcSaveTerm_(p) {
  var g = requireJc_(p, 'terms');
  if (g.error) return g.error;
  var isNew = jcIsNew_(p);
  if (!isNew && !jcIdOk_(p.id)) return invalid_('Unknown term.');
  var f = {};
  if (isNew || p.name !== undefined) {
    var nm = typeof p.name === 'string' ? cleanLine_(p.name, JC_TERM_NAME_MAX) : '';
    if (!nm) return invalid_('Give the term a name, like “Spring 2027”.', 'name');
    if (reservedTestText_(nm)) return reservedFail_('name');
    f.name = nm;
  }
  if (isNew || p.startDate !== undefined) {
    if (!validYmd_(p.startDate)) return invalid_('Pick the date of the first class.', 'startDate');
    f.startDate = p.startDate;
  }
  var ints = [['weeks', JC_DEFAULT_WEEKS, 'Weeks must be a whole number from 1 to ' + JC_MAX_WEEKS + '.'],
    ['sessionsRequired', JC_DEFAULT_REQUIRED, 'Sessions required must be a whole number of weeks.'],
    ['questionnaireDueWeek', JC_DEFAULT_Q_WEEK, 'The questionnaire due week must be one of the term’s weeks.']];
  for (var i = 0; i < ints.length; i++) {
    var k = ints[i][0], v = p[k];
    if (v === undefined || v === null || v === '') { if (isNew) f[k] = ints[i][1]; continue; }
    if (typeof v !== 'number' || Math.floor(v) !== v || v < 1 || v > JC_MAX_WEEKS) return invalid_(ints[i][2], k);
    f[k] = v;
  }
  var err = jcCollect_(f, [['classRoom', jcLine_(p, 'classRoom', JC_ROOM_MAX, 'Class room')],
    ['childcareRoom', jcLine_(p, 'childcareRoom', JC_ROOM_MAX, 'Childcare room')]]);
  if (err) return err;
  if (p.status !== undefined) {
    if (JC_TERM_STATUSES.indexOf(p.status) === -1) return invalid_('Status must be active or archived.', 'status');
    f.status = p.status;
  }
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var now = isoNow_();
    var term;
    if (isNew) {
      if (f.weeks < JC_DEFAULT_REQUIRED && !p.sessionsRequired) f.sessionsRequired = f.weeks;
      if (f.weeks < JC_DEFAULT_Q_WEEK && !p.questionnaireDueWeek) f.questionnaireDueWeek = f.weeks;
      if (f.sessionsRequired > f.weeks) return invalid_('Sessions required can’t be more than the weeks in the term.', 'sessionsRequired');
      if (f.questionnaireDueWeek > f.weeks) return invalid_('The questionnaire due week must be one of the term’s weeks.', 'questionnaireDueWeek');
      term = jcAppend_(d, 'JcTerms', { id: Utilities.getUuid(), name: f.name, startDate: f.startDate, weeks: f.weeks,
        sessionsRequired: f.sessionsRequired, questionnaireDueWeek: f.questionnaireDueWeek, classRoom: f.classRoom || '',
        childcareRoom: f.childcareRoom || '', status: f.status || 'active', demo: false, createdBy: d.me,
        createdAt: now, updatedAt: now });
      jcEnsureWeeks_(d, term, now);
      log_(d.me, 'jc.term.add', 'journey', term.id, '', 'termId=' + term.id + '; weeks=' + f.weeks);
    } else {
      term = jcTermFor_(d, p.id);
      if (!term) return fail_('not-found', JC_TERM_GONE);
      var cur = jcPublicTerm_(term);
      var weeks = f.weeks || cur.weeks;
      var req = f.sessionsRequired || (cur.sessionsRequired > weeks ? weeks : cur.sessionsRequired);
      var q = f.questionnaireDueWeek || (cur.questionnaireDueWeek > weeks ? weeks : cur.questionnaireDueWeek);
      if (req > weeks) return invalid_('Sessions required can’t be more than the weeks in the term.', 'sessionsRequired');
      if (q > weeks) return invalid_('The questionnaire due week must be one of the term’s weeks.', 'questionnaireDueWeek');
      var patch = { sessionsRequired: req, questionnaireDueWeek: q, updatedAt: now };
      Object.keys(f).forEach(function (key) { if (patch[key] === undefined) patch[key] = f[key]; });
      updateRow_(d.t.JcTerms, term, patch);
      if (f.startDate && f.startDate !== cur.startDate && cur.startDate) {
        d.t.JcWeeks.rows.forEach(function (w) {
          var n = toInt_(w.week);
          if (!w.id || w.termId !== term.id || n < 1) return;
          if (ymd_(w.date) === addDaysYmd_(cur.startDate, 7 * (n - 1))) {
            updateRow_(d.t.JcWeeks, w, { date: addDaysYmd_(f.startDate, 7 * (n - 1)), updatedAt: now });
          }
        });
      }
      jcEnsureWeeks_(d, term, now);
      log_(d.me, f.status === 'archived' && cur.status !== 'archived' ? 'jc.term.archive'
        : f.status === 'active' && cur.status === 'archived' ? 'jc.term.restore' : 'jc.term.update',
        'journey', term.id, '', 'termId=' + term.id);
    }
    return jcBundle_(d, term.id);
  });
}

/** jcSaveWeek {token, id, date?, milestone?, milestoneCore?, milestoneOwner?, teacherId?, chapter?, chapterTitle?, announcements?} */
function jcSaveWeek_(p) {
  var g = requireJc_(p, 'schedule');
  if (g.error) return g.error;
  if (!jcIdOk_(p.id)) return invalid_('Unknown week.');
  var patch = {};
  var err = jcCollect_(patch, [
    ['date', jcDateField_(p, 'date', 'Pick the class date.')],
    ['milestone', jcLine_(p, 'milestone', JC_MILESTONE_MAX, 'Milestone')],
    ['milestoneCore', jcBoolField_(p, 'milestoneCore', 'Core milestone')],
    ['milestoneOwner', jcLine_(p, 'milestoneOwner', JC_FIELD_MAX, 'Owner')],
    ['chapter', jcLine_(p, 'chapter', JC_CHAPTER_MAX, 'Chapter')],
    ['chapterTitle', jcLine_(p, 'chapterTitle', JC_CHAPTER_TITLE_MAX, 'Chapter title')]
  ]);
  if (err) return err;
  if (patch.date === '') return invalid_('Pick the class date.', 'date');
  if (p.announcements !== undefined) {
    var a = optStr_(p.announcements);
    if (a === null) return invalid_('Announcements must be text.', 'announcements');
    patch.announcements = cleanText_(a, JC_ANNOUNCE_MAX);
  }
  if (p.teacherId !== undefined) {
    var t = optStr_(p.teacherId);
    if (t === null || t.length > 100) return invalid_('Pick a teacher from the elders.', 'teacherId');
    patch.teacherId = t;
  }
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var w = findById_(d.t.JcWeeks.rows, p.id);
    var term = w ? jcTermFor_(d, w.termId) : null;
    if (!w || !term) return fail_('not-found', 'That week was not found.');
    if (jcTermStatus_(term.status) === 'archived') return invalid_(JC_ARCHIVED);
    if (patch.teacherId && !jcIsElderRow_(d.peopleById[patch.teacherId])) {
      return invalid_('Pick a teacher from the active elders.', 'teacherId');
    }
    patch.updatedAt = isoNow_();
    updateRow_(d.t.JcWeeks, w, patch);
    log_(d.me, 'jc.week.update', 'journey', w.id, patch.teacherId || '', 'termId=' + term.id + '; week=' + toInt_(w.week));
    return jcBundle_(d, term.id);
  });
}

/* ---- invite: prospects ---- */

/**
 * jcSaveProspect {token, id?, name, phone?, email?, household?, notes?, firstSeen?, termId?} → bundle.
 * Manual add / edit. A live prospect with the same name is refused, so two elders don't add the same person.
 */
function jcSaveProspect_(p) {
  var g = requireJc_(p, 'invite');
  if (g.error) return g.error;
  var isNew = jcIsNew_(p);
  if (!isNew && !jcIdOk_(p.id)) return invalid_('Unknown person.');
  var patch = {};
  var err = jcNameField_(p, patch, isNew, 'their name');
  if (err) return err;
  var contactSent = p.phone !== undefined || p.email !== undefined || p.household !== undefined;
  if (contactSent && !jcCan_(g.auth, 'contact')) return fail_('forbidden', JC_CAP_FORBIDDEN);
  err = jcContactFields_(p, patch) || jcCollect_(patch, [['firstSeen', jcDateField_(p, 'firstSeen', 'Pick the date they first came, or leave it blank.')]]);
  if (err) return err;
  if (p.notes !== undefined) {
    var nt = optStr_(p.notes);
    if (nt === null) return invalid_('Notes must be text.', 'notes');
    patch.notes = cleanText_(nt, JC_NOTE_MAX);
  }
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    if (patch.firstSeen && patch.firstSeen > d.today) return invalid_('That date is in the future.', 'firstSeen');
    var live = jcRows_(d, 'JcProspects');
    var row = isNew ? null : findById_(live, p.id);
    if (!isNew && !row) return fail_('not-found', 'That person was not found. They may have been removed.');
    if (patch.name && live.some(function (r) { return r !== row && jcNameKey_(r.name) === jcNameKey_(patch.name); })) {
      return invalid_('Someone with that name is already on the list.', 'name');
    }
    var now = isoNow_();
    if (isNew) {
      var obj = { id: Utilities.getUuid(), name: patch.name, phone: patch.phone || '', email: patch.email || '',
        household: patch.household || '', notes: patch.notes || '', firstSeen: patch.firstSeen || '', source: 'manual',
        externalId: '', status: '', statusBy: '', statusAt: '', claimedBy: '', claimedByName: '', claimedAt: '',
        studentId: '', demo: false, createdBy: d.me, createdAt: now, updatedAt: now, deletedAt: '' };
      row = jcAppend_(d, 'JcProspects', obj);
      log_(d.me, 'jc.prospect.add', 'journey', row.id, '', 'prospectId=' + row.id);
    } else {
      patch.updatedAt = now;
      updateRow_(d.t.JcProspects, row, patch);
      log_(d.me, 'jc.prospect.update', 'journey', row.id, '', 'prospectId=' + row.id);
    }
    var out = jcBundle_(d, jcViewTerm_(d, p));
    out.prospectId = row.id;
    return out;
  });
}

/**
 * jcClaimProspect {token, id, op: "claim" | "unclaim" | "assign", personId?} → bundle.
 * claim: only when nobody holds it (no doubling up). unclaim / assign: the claimer, or claimsAdmin (elders).
 * assign needs an active person who has the invite capability.
 */
function jcClaimProspect_(p) {
  var g = requireJc_(p, 'invite');
  if (g.error) return g.error;
  if (!jcIdOk_(p.id)) return invalid_('Unknown person.');
  if (['claim', 'unclaim', 'assign'].indexOf(p.op) === -1) return invalid_('op must be claim, unclaim or assign.', 'op');
  if (p.op === 'assign' && !jcIdOk_(p.personId)) return invalid_('Pick who should reach out.', 'personId');
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var row = findById_(jcRows_(d, 'JcProspects'), p.id);
    if (!row) return fail_('not-found', 'That person was not found. They may have been removed.');
    var holder = row.claimedBy || '';
    var held = !!holder || !!row.claimedByName;
    var holderName = (holder && d.peopleById[holder] ? d.peopleById[holder].name : '') || unq_(row.claimedByName) || 'someone';
    var mineNow = !!holder && holder === d.me;
    var admin = jcCan_(g.auth, 'claimsAdmin');
    var now = isoNow_();
    if (p.op === 'claim') {
      if (mineNow) return jcBundle_(d, jcViewTerm_(d, p));
      if (held) return invalid_('Already claimed by ' + holderName + '.', 'id');
      updateRow_(d.t.JcProspects, row, { claimedBy: d.me, claimedByName: '', claimedAt: now, updatedAt: now });
      log_(d.me, 'jc.prospect.claim', 'journey', row.id, d.me, 'prospectId=' + row.id);
    } else if (p.op === 'unclaim') {
      if (!held) return jcBundle_(d, jcViewTerm_(d, p));
      if (!mineNow && !admin) return fail_('forbidden', 'Only the elder who claimed them (or an elder) can release this claim.');
      updateRow_(d.t.JcProspects, row, { claimedBy: '', claimedByName: '', claimedAt: '', updatedAt: now });
      log_(d.me, 'jc.prospect.unclaim', 'journey', row.id, holder, 'prospectId=' + row.id);
    } else {
      if (held ? !mineNow && !admin : p.personId !== d.me && !admin) {
        return fail_('forbidden', 'Only the elder who claimed them (or an elder) can hand this person to someone else.');
      }
      var person = d.peopleById[p.personId];
      var roles = person ? parseRoles_(person.roles) : [];
      if (!person || !bool_(person.active) || !hasAnyRole_(roles, JC_AREA_ROLES) || !hasAnyRole_(roles, JC_CAPS.invite)) {
        return invalid_('Pick an active elder.', 'personId');
      }
      updateRow_(d.t.JcProspects, row, { claimedBy: person.id, claimedByName: '', claimedAt: now, updatedAt: now });
      log_(d.me, 'jc.prospect.assign', 'journey', row.id, person.id, 'prospectId=' + row.id);
    }
    return jcBundle_(d, jcViewTerm_(d, p));
  });
}

/**
 * jcSetProspectStatus {token, id, status ("" | going_to_reach_out | reached_out | committed | not_now), termId?} → bundle.
 * committed adds the person to a term's students (termId, else the current term; never an archived one) and links
 * them (studentId). Moving off committed takes that student off again only when nothing was recorded for them yet
 * (no attendance, questionnaire or interview); otherwise the student stays (studentKept: true).
 */
function jcSetProspectStatus_(p) {
  var g = requireJc_(p, 'invite');
  if (g.error) return g.error;
  if (!jcIdOk_(p.id)) return invalid_('Unknown person.');
  if (typeof p.status !== 'string' || (p.status && JC_PROSPECT_STATUSES.indexOf(p.status) === -1)) {
    return invalid_('Status must be going_to_reach_out, reached_out, committed, not_now or blank.', 'status');
  }
  var termIn = optStr_(p.termId);
  if (termIn === null) return invalid_('Unknown term.', 'termId');
  if (p.status === 'committed' && !jcCan_(g.auth, 'students')) return fail_('forbidden', JC_CAP_FORBIDDEN);
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var row = findById_(jcRows_(d, 'JcProspects'), p.id);
    if (!row) return fail_('not-found', 'That person was not found. They may have been removed.');
    var prev = jcProspectStatus_(row.status);
    var now = isoNow_();
    var extra = {};
    if (prev === p.status) {
      var same = jcBundle_(d, jcViewTerm_(d, p));
      same.prospectId = row.id;
      return same;
    }
    var patch = { status: p.status, statusBy: d.me, statusAt: now, updatedAt: now };
    var linked = row.studentId ? findById_(jcRows_(d, 'JcStudents'), row.studentId) : null;
    var termId = '';
    if (p.status === 'committed') {
      var term = termIn ? jcTermFor_(d, termIn) : jcCurrentTerm_(d);
      if (!term) return invalid_(termIn ? JC_TERM_GONE : JC_NO_TERM, 'termId');
      if (jcTermStatus_(term.status) === 'archived') return invalid_(JC_ARCHIVED, 'termId');
      termId = term.id;
      if (!linked || linked.termId !== term.id) {
        linked = jcAppend_(d, 'JcStudents', { id: Utilities.getUuid(), termId: term.id, prospectId: row.id,
          name: unq_(row.name), phone: unq_(row.phone), email: unq_(row.email), household: unq_(row.household),
          pcProfile: row.source === PC_SOURCE, source: 'prospect', externalId: '', questionnaireReceived: false,
          questionnaireDate: '', bgStatus: '', bgDate: '', interviewElderId: '', interviewLocation: '', interviewDate: '',
          interviewTime: '', joining: '', notes: '', demo: bool_(row.demo), createdBy: d.me, createdAt: now,
          updatedAt: now, deletedAt: '' });
        log_(d.me, 'jc.student.add', 'journey', linked.id, '', 'studentId=' + linked.id + '; termId=' + term.id +
          '; prospectId=' + row.id);
      }
      patch.studentId = linked.id;
      extra.studentId = linked.id;
    } else if (prev === 'committed' && linked) {
      termId = linked.termId;
      var marked = d.t.JcAttendance.rows.some(function (a) {
        return a.id && a.personType !== 'child' && a.personId === linked.id && bool_(a.present);
      });
      if (!marked && !bool_(linked.questionnaireReceived) && !ymd_(linked.interviewDate)) {
        updateRow_(d.t.JcStudents, linked, { deletedAt: now, updatedAt: now });
        patch.studentId = '';
        extra.studentRemoved = true;
        log_(d.me, 'jc.student.delete', 'journey', linked.id, '', 'studentId=' + linked.id + '; prospectId=' + row.id);
      } else {
        extra.studentKept = true;
      }
    }
    updateRow_(d.t.JcProspects, row, patch);
    log_(d.me, 'jc.prospect.status', 'journey', row.id, '', 'prospectId=' + row.id + '; status=' + (p.status || 'none'));
    var out = jcBundle_(d, jcViewTerm_(d, p) || termId);
    out.prospectId = row.id;
    Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  });
}

/* ---- students, interviews, children ---- */

/**
 * jcSaveStudent {token, id?, termId (create), name, phone?, email?, household?, pcProfile?} → bundle (+ studentId).
 * Contact fields need the contact capability. Archived terms are frozen. One live student per name per term.
 */
function jcSaveStudent_(p) {
  var g = requireJc_(p, 'students');
  if (g.error) return g.error;
  var isNew = jcIsNew_(p);
  if (!isNew && !jcIdOk_(p.id)) return invalid_('Unknown student.');
  if (isNew && !jcIdOk_(p.termId)) return invalid_('Pick the term.', 'termId');
  var patch = {};
  var err = jcNameField_(p, patch, isNew, 'the student’s name');
  if (err) return err;
  var contactSent = p.phone !== undefined || p.email !== undefined || p.household !== undefined;
  if (contactSent && !jcCan_(g.auth, 'contact')) return fail_('forbidden', JC_CAP_FORBIDDEN);
  err = jcContactFields_(p, patch) || jcCollect_(patch, [['pcProfile', jcBoolField_(p, 'pcProfile', 'Planning Center profile')]]);
  if (err) return err;
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var live = jcRows_(d, 'JcStudents');
    var row = isNew ? null : findById_(live, p.id);
    if (!isNew && !row) return fail_('not-found', 'That student was not found. They may have been removed.');
    var term = jcTermFor_(d, isNew ? p.termId : row.termId);
    if (!term) return fail_('not-found', JC_TERM_GONE);
    if (jcTermStatus_(term.status) === 'archived') return invalid_(JC_ARCHIVED);
    if (patch.name && live.some(function (r) { return r !== row && r.termId === term.id && jcNameKey_(r.name) === jcNameKey_(patch.name); })) {
      return invalid_('That name is already on this term’s list.', 'name');
    }
    var now = isoNow_();
    if (isNew) {
      row = jcAppend_(d, 'JcStudents', { id: Utilities.getUuid(), termId: term.id, prospectId: '', name: patch.name,
        phone: patch.phone || '', email: patch.email || '', household: patch.household || '', pcProfile: !!patch.pcProfile,
        source: 'manual', externalId: '', questionnaireReceived: false, questionnaireDate: '', bgStatus: '', bgDate: '',
        interviewElderId: '', interviewLocation: '', interviewDate: '', interviewTime: '', joining: '', notes: '',
        demo: false, createdBy: d.me, createdAt: now, updatedAt: now, deletedAt: '' });
      log_(d.me, 'jc.student.add', 'journey', row.id, '', 'studentId=' + row.id + '; termId=' + term.id);
    } else {
      patch.updatedAt = now;
      updateRow_(d.t.JcStudents, row, patch);
      log_(d.me, 'jc.student.update', 'journey', row.id, '', 'studentId=' + row.id + '; termId=' + term.id);
    }
    var out = jcBundle_(d, term.id);
    out.studentId = row.id;
    return out;
  });
}

/**
 * jcSaveInterview {token, id (student), questionnaireReceived?, questionnaireDate?, bgStatus?, bgDate?, interviewElderId?,
 * interviewLocation?, interviewDate?, interviewTime?, joining?, notes?} → bundle. Patch semantics.
 * Ticking the questionnaire without a date stamps today; unticking clears the date.
 */
function jcSaveInterview_(p) {
  var g = requireJc_(p, 'interviews');
  if (g.error) return g.error;
  if (!jcIdOk_(p.id)) return invalid_('Unknown student.');
  var patch = {};
  var err = jcCollect_(patch, [
    ['questionnaireReceived', jcBoolField_(p, 'questionnaireReceived', 'Questionnaire received')],
    ['questionnaireDate', jcDateField_(p, 'questionnaireDate', 'Pick the date the questionnaire came in, or leave it blank.')],
    ['bgDate', jcDateField_(p, 'bgDate', 'Pick the background check date, or leave it blank.')],
    ['interviewDate', jcDateField_(p, 'interviewDate', 'Pick the interview date, or leave it blank.')],
    ['interviewLocation', jcLine_(p, 'interviewLocation', JC_FIELD_MAX, 'Location')]
  ]);
  if (err) return err;
  if (p.bgStatus !== undefined) {
    if (typeof p.bgStatus !== 'string' || (p.bgStatus && JC_BG_STATUSES.indexOf(p.bgStatus) === -1)) {
      return invalid_('Background check must be not_started, requested, pending, cleared, expired or not_required.', 'bgStatus');
    }
    patch.bgStatus = p.bgStatus;
  }
  if (p.joining !== undefined) {
    if (typeof p.joining !== 'string' || (p.joining && JC_JOINING.indexOf(p.joining) === -1)) {
      return invalid_('Joining must be yes, no or undecided.', 'joining');
    }
    patch.joining = p.joining;
  }
  if (p.interviewTime !== undefined) {
    var tm = optStr_(p.interviewTime);
    if (tm === null || (tm && !validHm_(tm))) return invalid_('Pick the interview time, or leave it blank.', 'interviewTime');
    patch.interviewTime = tm;
  }
  if (p.interviewElderId !== undefined) {
    var el = optStr_(p.interviewElderId);
    if (el === null || el.length > 100) return invalid_('Pick an elder.', 'interviewElderId');
    patch.interviewElderId = el;
  }
  if (p.notes !== undefined) {
    var nt = optStr_(p.notes);
    if (nt === null) return invalid_('Notes must be text.', 'notes');
    patch.notes = cleanText_(nt, JC_NOTE_MAX);
  }
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var row = findById_(jcRows_(d, 'JcStudents'), p.id);
    var term = row ? jcTermFor_(d, row.termId) : null;
    if (!row || !term) return fail_('not-found', 'That student was not found. They may have been removed.');
    if (jcTermStatus_(term.status) === 'archived') return invalid_(JC_ARCHIVED);
    if (patch.interviewElderId && !jcIsElderRow_(d.peopleById[patch.interviewElderId])) {
      return invalid_('Pick an active elder.', 'interviewElderId');
    }
    if (patch.questionnaireReceived === true && !patch.questionnaireDate && !ymd_(row.questionnaireDate)) patch.questionnaireDate = d.today;
    if (patch.questionnaireReceived === false) patch.questionnaireDate = '';
    patch.updatedAt = isoNow_();
    updateRow_(d.t.JcStudents, row, patch);
    log_(d.me, 'jc.interview.update', 'journey', row.id, patch.interviewElderId || '', 'studentId=' + row.id +
      (patch.joining !== undefined ? '; joining=' + (patch.joining || 'none') : ''));
    var out = jcBundle_(d, term.id);
    out.studentId = row.id;
    return out;
  });
}

/** jcSaveChild {token, id?, studentId (create), name, age?} → bundle. A student's child, for childcare. */
function jcSaveChild_(p) {
  var g = requireJc_(p, 'students');
  if (g.error) return g.error;
  if (!jcCan_(g.auth, 'contact')) return fail_('forbidden', JC_CAP_FORBIDDEN);
  var isNew = jcIsNew_(p);
  if (!isNew && !jcIdOk_(p.id)) return invalid_('Unknown child.');
  if (isNew && !jcIdOk_(p.studentId)) return invalid_('Pick the parent.', 'studentId');
  var patch = {};
  var err = jcNameField_(p, patch, isNew, 'the child’s name') || jcCollect_(patch, [['age', jcLine_(p, 'age', JC_AGE_MAX, 'Age')]]);
  if (err) return err;
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var row = isNew ? null : findById_(jcRows_(d, 'JcChildren'), p.id);
    if (!isNew && !row) return fail_('not-found', 'That child was not found.');
    var student = findById_(jcRows_(d, 'JcStudents'), isNew ? p.studentId : row.studentId);
    var term = student ? jcTermFor_(d, student.termId) : null;
    if (!student || !term) return fail_('not-found', 'That student was not found. They may have been removed.');
    if (jcTermStatus_(term.status) === 'archived') return invalid_(JC_ARCHIVED);
    var now = isoNow_();
    if (isNew) {
      row = jcAppend_(d, 'JcChildren', { id: Utilities.getUuid(), studentId: student.id, name: patch.name,
        age: patch.age || '', demo: false, createdAt: now, updatedAt: now, deletedAt: '' });
      log_(d.me, 'jc.child.add', 'journey', row.id, '', 'childId=' + row.id + '; studentId=' + student.id);
    } else {
      patch.updatedAt = now;
      updateRow_(d.t.JcChildren, row, patch);
      log_(d.me, 'jc.child.update', 'journey', row.id, '', 'childId=' + row.id + '; studentId=' + student.id);
    }
    var out = jcBundle_(d, term.id);
    out.childId = row.id;
    return out;
  });
}

/* ---- childcare ---- */

/**
 * jcSaveVolunteer {token, id?, name, phone?, email?, bgStatus?, bgDate?, termId?} → bundle. Childcare volunteers are
 * matched to the schedule by name (case-insensitive), so names are unique among live volunteers.
 */
function jcSaveVolunteer_(p) {
  var g = requireJc_(p, 'childcare');
  if (g.error) return g.error;
  var isNew = jcIsNew_(p);
  if (!isNew && !jcIdOk_(p.id)) return invalid_('Unknown volunteer.');
  var patch = {};
  var err = jcNameField_(p, patch, isNew, 'the volunteer’s name');
  if (err) return err;
  if ((p.phone !== undefined || p.email !== undefined) && !jcCan_(g.auth, 'contact')) return fail_('forbidden', JC_CAP_FORBIDDEN);
  err = jcContactFields_({ phone: p.phone, email: p.email }, patch) ||
    jcCollect_(patch, [['bgDate', jcDateField_(p, 'bgDate', 'Pick the background check date, or leave it blank.')]]);
  if (err) return err;
  if (p.bgStatus !== undefined) {
    if (typeof p.bgStatus !== 'string' || (p.bgStatus && JC_BG_STATUSES.indexOf(p.bgStatus) === -1)) {
      return invalid_('Background check must be not_started, requested, pending, cleared, expired or not_required.', 'bgStatus');
    }
    patch.bgStatus = p.bgStatus;
  }
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var live = jcRows_(d, 'JcVolunteers');
    var row = isNew ? null : findById_(live, p.id);
    if (!isNew && !row) return fail_('not-found', 'That volunteer was not found.');
    if (patch.name && live.some(function (r) { return r !== row && jcNameKey_(r.name) === jcNameKey_(patch.name); })) {
      return invalid_('A volunteer with that name is already on the list.', 'name');
    }
    var now = isoNow_();
    if (isNew) {
      row = jcAppend_(d, 'JcVolunteers', { id: Utilities.getUuid(), name: patch.name, phone: patch.phone || '',
        email: patch.email || '', bgStatus: patch.bgStatus || 'not_started', bgDate: patch.bgDate || '', demo: false,
        createdAt: now, updatedAt: now, deletedAt: '' });
      log_(d.me, 'jc.volunteer.add', 'journey', row.id, '', 'volunteerId=' + row.id);
    } else {
      patch.updatedAt = now;
      updateRow_(d.t.JcVolunteers, row, patch);
      log_(d.me, 'jc.volunteer.update', 'journey', row.id, '', 'volunteerId=' + row.id +
        (patch.bgStatus !== undefined ? '; bgStatus=' + (patch.bgStatus || 'none') : ''));
    }
    var out = jcBundle_(d, jcViewTerm_(d, p));
    out.volunteerId = row.id;
    return out;
  });
}

/**
 * jcSaveChildcare {token, termId, week, room?, volunteers? (≤ 3 names), confirmed?, notes?} → bundle. One row per
 * (term, week), created on first save. Room defaults to the term's childcare room.
 */
function jcSaveChildcare_(p) {
  var g = requireJc_(p, 'childcare');
  if (g.error) return g.error;
  if (!jcIdOk_(p.termId)) return invalid_('Unknown term.', 'termId');
  if (typeof p.week !== 'number' || Math.floor(p.week) !== p.week || p.week < 1 || p.week > JC_MAX_WEEKS) {
    return invalid_('Unknown week.', 'week');
  }
  var patch = {};
  var err = jcCollect_(patch, [['room', jcLine_(p, 'room', JC_ROOM_MAX, 'Room')],
    ['confirmed', jcBoolField_(p, 'confirmed', 'Confirmed')]]);
  if (err) return err;
  if (p.volunteers !== undefined) {
    if (!Array.isArray(p.volunteers) || p.volunteers.length > JC_MAX_VOLUNTEERS ||
        p.volunteers.some(function (v) { return typeof v !== 'string'; })) {
      return invalid_('Up to ' + JC_MAX_VOLUNTEERS + ' volunteer names.', 'volunteers');
    }
    var names = p.volunteers.map(function (v) { return cleanLine_(v, JC_NAME_MAX); }).filter(Boolean);
    for (var i = 0; i < JC_MAX_VOLUNTEERS; i++) patch['volunteer' + (i + 1)] = names[i] || '';
  }
  if (p.notes !== undefined) {
    var nt = optStr_(p.notes);
    if (nt === null) return invalid_('Notes must be text.', 'notes');
    patch.notes = cleanText_(nt, JC_NOTE_MAX);
  }
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var term = jcTermFor_(d, p.termId);
    if (!term) return fail_('not-found', JC_TERM_GONE);
    if (jcTermStatus_(term.status) === 'archived') return invalid_(JC_ARCHIVED);
    if (p.week > jcTermWeeks_(term)) return invalid_('Unknown week.', 'week');
    var row = null;
    d.t.JcChildcare.rows.forEach(function (r) { if (!row && r.id && r.termId === term.id && toInt_(r.week) === p.week) row = r; });
    var now = isoNow_();
    if (!row) {
      var obj = { id: Utilities.getUuid(), termId: term.id, week: p.week, room: '', volunteer1: '', volunteer2: '',
        volunteer3: '', confirmed: false, notes: '', demo: false, createdAt: now, updatedAt: now };
      Object.keys(patch).forEach(function (k) { obj[k] = patch[k]; });
      row = jcAppend_(d, 'JcChildcare', obj);
    } else {
      patch.updatedAt = now;
      updateRow_(d.t.JcChildcare, row, patch);
    }
    log_(d.me, 'jc.childcare.update', 'journey', row.id, '', 'termId=' + term.id + '; week=' + p.week);
    return jcBundle_(d, term.id);
  });
}

/* ---- attendance ---- */

/**
 * jcSetAttendance {token, termId, week, personType: "student" | "child", personId, present} →
 * {ok, termId, week, personType, personId, present, presentCount, total}. Small reply so a tap is quick; the client
 * refreshes the bundle afterwards. Students need "attendance", children "childcare". One row per (term, week, person).
 */
function jcSetAttendance_(p) {
  var type = p.personType === 'child' ? 'child' : p.personType === 'student' ? 'student' : '';
  if (!type) {
    var gq = requireJc_(p);
    return gq.error || invalid_('personType must be student or child.', 'personType');
  }
  var g = requireJc_(p, type === 'child' ? 'childcare' : 'attendance');
  if (g.error) return g.error;
  if (!jcIdOk_(p.termId)) return invalid_('Unknown term.', 'termId');
  if (!jcIdOk_(p.personId)) return invalid_('Unknown person.', 'personId');
  if (typeof p.week !== 'number' || Math.floor(p.week) !== p.week || p.week < 1 || p.week > JC_MAX_WEEKS) {
    return invalid_('Unknown week.', 'week');
  }
  if (typeof p.present !== 'boolean') return invalid_('present must be true or false.', 'present');
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var term = jcTermFor_(d, p.termId);
    if (!term) return fail_('not-found', JC_TERM_GONE);
    if (jcTermStatus_(term.status) === 'archived') return invalid_(JC_ARCHIVED);
    if (p.week > jcTermWeeks_(term)) return invalid_('Unknown week.', 'week');
    var students = jcRows_(d, 'JcStudents').filter(function (s) { return s.termId === term.id; });
    var sIds = indexById_(students);
    var members = type === 'student' ? students
      : jcRows_(d, 'JcChildren').filter(function (c) { return !!sIds[c.studentId]; });
    var ids = indexById_(members);
    if (!ids[p.personId]) return fail_('not-found', type === 'child' ? 'That child isn’t in this term.' : 'That student isn’t in this term.');
    var row = null;
    d.t.JcAttendance.rows.forEach(function (a) {
      if (!row && a.id && a.termId === term.id && toInt_(a.week) === p.week && a.personId === p.personId &&
          (a.personType === 'child' ? 'child' : 'student') === type) row = a;
    });
    var now = isoNow_();
    if (row) {
      if (bool_(row.present) !== p.present) updateRow_(d.t.JcAttendance, row, { present: p.present, markedBy: d.me, updatedAt: now });
    } else {
      jcAppend_(d, 'JcAttendance', { id: Utilities.getUuid(), termId: term.id, week: p.week, personType: type,
        personId: p.personId, present: p.present, markedBy: d.me, demo: false, createdAt: now, updatedAt: now });
    }
    var count = 0;
    d.t.JcAttendance.rows.forEach(function (a) {
      if (a.id && a.termId === term.id && toInt_(a.week) === p.week && bool_(a.present) && ids[a.personId] &&
          (a.personType === 'child' ? 'child' : 'student') === type) count++;
    });
    return { ok: true, termId: term.id, week: p.week, personType: type, personId: p.personId, present: p.present,
      presentCount: count, total: members.length };
  });
}

/* ---- delete ---- */

/**
 * jcDelete {token, kind: "prospect" | "student" | "child" | "volunteer", id, termId?} → bundle. Soft delete (deletedAt);
 * rows are kept. A committed prospect's student stays on the roster. Students and children in archived terms are frozen.
 */
function jcDelete_(p) {
  var spec = typeof p.kind === 'string' && Object.prototype.hasOwnProperty.call(JC_DELETE, p.kind) ? JC_DELETE[p.kind] : null;
  if (!spec) {
    var gq = requireJc_(p);
    return gq.error || invalid_('kind must be prospect, student, child or volunteer.', 'kind');
  }
  var g = requireJc_(p, spec.cap);
  if (g.error) return g.error;
  if (!jcIdOk_(p.id)) return invalid_('Unknown ' + p.kind + '.');
  return withLock_(function () {
    var d = jcLoad_(g.auth);
    var row = findById_(jcRows_(d, spec.tab), p.id);
    if (!row) return fail_('not-found', 'That was not found. It may already have been removed.');
    var termId = jcViewTerm_(d, p);
    if (p.kind === 'student' || p.kind === 'child') {
      var student = p.kind === 'student' ? row : findById_(jcRows_(d, 'JcStudents'), row.studentId);
      var term = student ? jcTermFor_(d, student.termId) : null;
      if (term && jcTermStatus_(term.status) === 'archived') return invalid_(JC_ARCHIVED);
      if (term) termId = term.id;
    }
    var now = isoNow_();
    updateRow_(d.t[spec.tab], row, { deletedAt: now, updatedAt: now });
    log_(d.me, 'jc.' + p.kind + '.delete', 'journey', row.id, '', p.kind + 'Id=' + row.id);
    var out = jcBundle_(d, termId);
    out.id = row.id;
    return out;
  });
}

/* ---- setup, demo seed and purge (run from the Apps Script editor) ---- */

/**
 * Run ONCE from the editor (Run › setupJourney). Creates the 8 Journey Class tabs with their headers. Safe to run
 * again: existing tabs and rows are left as they are.
 */
function setupJourney() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) throw new Error('setupJourney: the hub is busy, try again in a minute.');
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    JC_TABS.forEach(function (name) {
      var existed = !!ss.getSheetByName(name);
      setupTab_(ss, name);
      ensuredTabs_[name] = true;
      console.log('setupJourney: ' + name + (existed ? ' was already there (rows left as they are).' : ' created.'));
    });
    console.log('setupJourney: done. Next: run seedJourneyDemo to see the app with made-up people.');
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
  return 'ok';
}

/** Which demo rows seed / purge may see: everything live; in runTests only this run's own rows. */
function jcDemoInScope_(name, r) {
  return TEST_MODE ? testCreated_(name, r.id) : true;
}

/**
 * Run from the editor (Run › seedJourneyDemo) to fill Journey Class with MADE-UP people ("Demo Student One"…), so the
 * screens can be tried before the subdomain move. Every row is demo = TRUE and the app shows a "Demo data" banner while
 * any exist. Refuses if demo rows already exist (run purgeJourneyDemo first) or if a real (non-demo) active term
 * exists (archive it first), so demo people never mix with a real cohort.
 */
function seedJourneyDemo() {
  if (!ensureJcTabs_()) throw new Error('seedJourneyDemo: the hub is busy, try again in a minute.');
  var r = withLock_(function () { return seedJourneyDemo_(); });
  if (!r.ok) throw new Error('seedJourneyDemo: ' + (r.message || r.error));
  console.log('seedJourneyDemo: added a demo term and ' + r.prospects + ' prospects, ' + r.students + ' students, ' +
    r.children + ' children, ' + r.volunteers + ' volunteers and ' + r.attendance + ' attendance marks. All made up.');
  return r;
}

function seedJourneyDemo_() {
  var d = { t: {}, today: todayIn_(hubTimezone_()) };
  JC_TABS.forEach(function (n) { d.t[n] = readTable_(n); });
  var exists = JC_TABS.some(function (n) {
    return d.t[n].rows.some(function (r) { return r.id && bool_(r.demo) && jcDemoInScope_(n, r); });
  });
  if (exists) return fail_('validation-error', 'demo rows already exist. Run purgeJourneyDemo first.');
  var realActive = jcRows_(d, 'JcTerms').some(function (t) {
    return !bool_(t.demo) && jcTermStatus_(t.status) === 'active' && jcDemoInScope_('JcTerms', t);
  });
  if (realActive) return fail_('validation-error', 'a real Journey term is active. Demo data is only for trying the app before real use.');
  var now = isoNow_();
  var today = d.today;
  // Six weeks already held, week 7 (questionnaires due) is this week: the dashboard has something to show.
  var start = addDaysYmd_(jcWeekStart_(today), -42 + 4);
  var term = { id: Utilities.getUuid(), name: 'Demo term (made-up people)', startDate: start, weeks: 8,
    sessionsRequired: 5, questionnaireDueWeek: 7, classRoom: 'Room 3', childcareRoom: 'Room 2', status: 'active',
    demo: true, createdBy: '', createdAt: now, updatedAt: now };
  jcAppendMany_(d, 'JcTerms', [term]);
  var weeks = [];
  for (var n = 1; n <= 8; n++) {
    var w = jcNewWeek_(term, n, now, true);
    if (n === 1) w.announcements = 'Pick up a membership questionnaire at the welcome table.';
    if (n === 6) w.announcements = 'Interview sign-up sheet is at the back.';
    if (n === 7) w.announcements = 'Questionnaires are due tonight.';
    weeks.push(w);
  }
  jcAppendMany_(d, 'JcWeeks', weeks);

  var ph = function (i) { return '555-01' + ('0' + i).slice(-2); };
  var em = function (s) { return 'demo.' + s + '@example.org'; };
  var months = function (m) { return addDaysYmd_(today, -Math.round(m * 30.5)); };
  var studentDefs = [
    // [name, household, attendance weeks 1-6, questionnaire, interviewDays (null = none), joining]
    ['Demo Student One', 'Demo Household A', '111111', true, -3, 'yes'],
    ['Demo Student Two', 'Demo Household A', '110111', true, -2, 'yes'],
    ['Demo Student Three', 'Demo Household B', '101101', true, 4, 'undecided'],
    ['Demo Student Four', 'Demo Household C', '100100', false, null, ''],
    ['Demo Student Five', 'Demo Household D', '111011', true, null, 'yes'],
    ['Demo Student Six', '', '111110', true, -1, 'no']
  ];
  var students = studentDefs.map(function (s, i) {
    return { id: Utilities.getUuid(), termId: term.id, prospectId: '', name: s[0], phone: i === 3 ? '' : ph(i + 1),
      email: i === 5 ? '' : em('student.' + (i + 1)), household: s[1], pcProfile: i % 2 === 0, source: 'manual',
      externalId: '', questionnaireReceived: s[3], questionnaireDate: s[3] ? addDaysYmd_(today, -7 + i) : '',
      bgStatus: i === 2 ? 'pending' : 'not_required', bgDate: '', interviewElderId: '',
      interviewLocation: s[4] === null ? '' : (i % 2 ? 'Coffee shop' : 'Church office'),
      interviewDate: s[4] === null ? '' : addDaysYmd_(today, s[4]), interviewTime: s[4] === null ? '' : '18:30',
      joining: s[5], notes: '', demo: true, createdBy: '', createdAt: now, updatedAt: now, deletedAt: '' };
  });
  var prospectDefs = [
    // [name, household, months at church, status, claimed by (made-up elder name)]
    ['Demo Prospect One', 'Demo Household E', 14, 'going_to_reach_out', 'Demo Elder One'],
    ['Demo Prospect Two', 'Demo Household F', 9, 'reached_out', 'Demo Elder Two'],
    ['Demo Prospect Three', '', 7, '', ''],
    ['Demo Prospect Four', 'Demo Household G', 22, '', ''],
    ['Demo Prospect Five', '', 11, 'not_now', 'Demo Elder One'],
    ['Demo Prospect Six', 'Demo Household H', 8, 'committed', 'Demo Elder Two'],
    ['Demo Prospect Seven', 'Demo Household I', 6, 'going_to_reach_out', ''],
    ['Demo Prospect Eight', '', 30, 'reached_out', 'Demo Elder One']
  ];
  var prospects = prospectDefs.map(function (s, i) {
    return { id: Utilities.getUuid(), name: s[0], phone: ph(20 + i), email: i === 2 ? '' : em('prospect.' + (i + 1)),
      household: s[1], notes: i === 1 ? 'Said to check back after the holidays.' : '', firstSeen: months(s[2]),
      source: 'manual', externalId: '', status: s[3], statusBy: '', statusAt: s[3] ? now : '', claimedBy: '',
      claimedByName: s[4], claimedAt: s[4] ? now : '', studentId: '', demo: true, createdBy: '', createdAt: now,
      updatedAt: now, deletedAt: '' };
  });
  // The committed prospect is on the student list too (as "committed" does in the app).
  var p6 = prospects[5];
  var s7 = { id: Utilities.getUuid(), termId: term.id, prospectId: p6.id, name: p6.name, phone: p6.phone, email: p6.email,
    household: p6.household, pcProfile: false, source: 'prospect', externalId: '', questionnaireReceived: false,
    questionnaireDate: '', bgStatus: '', bgDate: '', interviewElderId: '', interviewLocation: '', interviewDate: '',
    interviewTime: '', joining: '', notes: '', demo: true, createdBy: '', createdAt: now, updatedAt: now, deletedAt: '' };
  p6.studentId = s7.id;
  students.push(s7);
  studentDefs.push([s7.name, s7.household, '001111']);
  jcAppendMany_(d, 'JcStudents', students);
  jcAppendMany_(d, 'JcProspects', prospects);

  var children = [
    { id: Utilities.getUuid(), studentId: students[0].id, name: 'Demo Child One', age: '4' },
    { id: Utilities.getUuid(), studentId: students[0].id, name: 'Demo Child Two', age: '7' },
    { id: Utilities.getUuid(), studentId: students[2].id, name: 'Demo Child Three', age: '2' }
  ].map(function (c) { c.demo = true; c.createdAt = now; c.updatedAt = now; c.deletedAt = ''; return c; });
  jcAppendMany_(d, 'JcChildren', children);

  var att = [];
  var mark = function (week, type, id) {
    att.push({ id: Utilities.getUuid(), termId: term.id, week: week, personType: type, personId: id, present: true,
      markedBy: '', demo: true, createdAt: now, updatedAt: now });
  };
  studentDefs.forEach(function (s, i) {
    for (var k = 0; k < 6; k++) if (s[2].charAt(k) === '1') mark(k + 1, 'student', students[i].id);
  });
  ['110111', '111101', '011110'].forEach(function (pat, i) {
    for (var k = 0; k < 6; k++) if (pat.charAt(k) === '1') mark(k + 1, 'child', children[i].id);
  });
  jcAppendMany_(d, 'JcAttendance', att);

  var vols = [['Demo Volunteer One', 'cleared', -200], ['Demo Volunteer Two', 'pending', -10],
    ['Demo Volunteer Three', 'cleared', -400]].map(function (v, i) {
    return { id: Utilities.getUuid(), name: v[0], phone: ph(40 + i), email: em('volunteer.' + (i + 1)), bgStatus: v[1],
      bgDate: addDaysYmd_(today, v[2]), demo: true, createdAt: now, updatedAt: now, deletedAt: '' };
  });
  jcAppendMany_(d, 'JcVolunteers', vols);
  var cc = [];
  for (var wk = 1; wk <= 7; wk++) {
    var names = wk < 7 ? [vols[0].name, vols[2].name] : [vols[0].name, vols[1].name, 'Demo Helper Nine'];
    cc.push({ id: Utilities.getUuid(), termId: term.id, week: wk, room: '', volunteer1: names[0], volunteer2: names[1],
      volunteer3: names[2] || '', confirmed: wk < 7, notes: wk === 7 ? 'Snack: crackers, no nuts.' : '', demo: true,
      createdAt: now, updatedAt: now });
  }
  jcAppendMany_(d, 'JcChildcare', cc);   // week 8 has no row: it shows as unstaffed
  return { ok: true, termId: term.id, prospects: prospects.length, students: students.length, children: children.length,
    volunteers: vols.length, attendance: att.length };
}

/**
 * Run from the editor (Run › purgeJourneyDemo). Deletes every Journey Class row marked demo = TRUE (and nothing else).
 * Rows people added by hand stay, even if they point at the demo term (the log says how many).
 */
function purgeJourneyDemo() {
  if (!ensureJcTabs_()) throw new Error('purgeJourneyDemo: the hub is busy, try again in a minute.');
  var r = withLock_(function () { return purgeJourneyDemo_(); });
  if (!r.ok) throw new Error('purgeJourneyDemo: ' + (r.message || r.error));
  console.log('purgeJourneyDemo: removed ' + r.removed + ' demo rows' + (r.orphans ? '; ' + r.orphans +
    ' hand-added rows still point at the removed demo term and were kept' : '') + '.');
  return r;
}

function purgeJourneyDemo_() {
  var demoTerms = {};
  readTable_('JcTerms').rows.forEach(function (t) { if (t.id && bool_(t.demo) && jcDemoInScope_('JcTerms', t)) demoTerms[t.id] = true; });
  var removed = 0;
  JC_TABS.forEach(function (name) {
    removed += deleteWhere_(name, function (r) { return !!r.id && bool_(r.demo) && jcDemoInScope_(name, r); });
  });
  var orphans = 0;
  ['JcWeeks', 'JcStudents', 'JcAttendance', 'JcChildcare'].forEach(function (name) {
    readTable_(name).rows.forEach(function (r) { if (r.id && demoTerms[r.termId]) orphans++; });
  });
  return { ok: true, removed: removed, orphans: orphans };
}

/* ---- Planning Center (built, OFF by default) ---- */

var JC_PC_PEOPLE_BASE = 'https://api.planningcenteronline.com/people/v2';
var JC_PC_REG_BASE = 'https://api.planningcenteronline.com/registrations/v2';

function jcFlagOn_(v) {
  return String(v == null ? '' : v).trim().toLowerCase() === 'true';
}

/**
 * Script Properties (all unset by default, so nothing flows):
 *   JOURNEY_PC_SYNC_ENABLED   "true" turns the sync on (anything else = off).
 *   JOURNEY_PC_REGISTRATION_ID the Planning Center Registrations signup id of the Journey Class signup page.
 *   JOURNEY_PC_TERM_ID        optional: the JcTerms id that signups go into (default: the current term).
 *   JOURNEY_PC_MEMBER_VALUES  optional: comma list of People "membership" values that count as members (default Member).
 * Credentials are the existing PC_APP_ID / PC_SECRET. TEST_MODE: TEST_JC_PC (null = off).
 */
function jcPcSettings_() {
  if (TEST_MODE) {
    var t = TEST_JC_PC || {};
    return { enabled: !!t.enabled, registrationId: t.registrationId || '', termId: t.termId || '',
      memberValues: t.memberValues || ['member'] };
  }
  var props = PropertiesService.getScriptProperties();
  var members = String(props.getProperty('JOURNEY_PC_MEMBER_VALUES') || 'Member').split(',')
    .map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);
  return { enabled: jcFlagOn_(props.getProperty('JOURNEY_PC_SYNC_ENABLED')),
    registrationId: String(props.getProperty('JOURNEY_PC_REGISTRATION_ID') || '').trim(),
    termId: String(props.getProperty('JOURNEY_PC_TERM_ID') || '').trim(), memberValues: members };
}

/** Synced rows a run may touch: live runs ignore __test__ rows; runTests touches only __test__ rows. */
function jcPcRowInScope_(r) {
  var isTestRow = String(r.externalId || '').replace(/^'/, '').indexOf(TEST_PREFIX) === 0;
  return TEST_MODE ? isTestRow : !isTestRow;
}

/**
 * Run from the editor once the subdomain move is done and the signup page exists (see docs/journey-handoff.md), or from
 * the trigger setupJourneyPcSync creates. Does NOTHING (no Planning Center call) unless JOURNEY_PC_SYNC_ENABLED is
 * "true" and PC_APP_ID / PC_SECRET are set. Then: (1) prospects from People (in the database 6+ months, not a member,
 * not a child), (2) if JOURNEY_PC_REGISTRATION_ID is set, signups → students of the term. Logs counts only.
 */
function syncJourneyPlanningCenter() {
  var r = syncJourneyPlanningCenter_();
  console.log('syncJourneyPlanningCenter: ' + JSON.stringify(r));
  return r;
}

function syncJourneyPlanningCenter_() {
  var s = jcPcSettings_();
  if (!s.enabled) return { ok: true, skipped: 'disabled (Script Property JOURNEY_PC_SYNC_ENABLED is not "true")' };
  var creds = pcCredentials_();
  if (!creds) return { ok: true, skipped: 'PC_APP_ID / PC_SECRET not set' };
  if (!ensureJcTabs_()) return busy_();
  var tz = hubTimezone_();
  var today = todayIn_(tz);
  var q = function (k, v) { return encodeURIComponent(k) + '=' + encodeURIComponent(v); };
  var cutoff = addDaysYmd_(today, -Math.round(JC_PROSPECT_MIN_MONTHS * 30.5));

  // 1. People → prospects. Fetch every page first (any error throws before a Sheet write).
  var people = jcFetchAll_(JC_PC_PEOPLE_BASE + '/people?' + [q('where[created_at][lte]', cutoff + 'T23:59:59Z'),
    q('where[status]', 'active'), q('include', 'emails,phone_numbers'), q('per_page', String(PC_PER_PAGE))].join('&'), creds);
  var mappedP = {};
  people.data.forEach(function (x) {
    var a = x.attributes || {};
    if (!x.id || (x.type && x.type !== 'Person') || a.child === true) return;
    var membership = String(a.membership == null ? '' : a.membership).trim().toLowerCase();
    if (s.memberValues.indexOf(membership) !== -1) return;
    var created = a.created_at ? Utilities.formatDate(new Date(String(a.created_at)), tz, 'yyyy-MM-dd') : '';
    if (created && created > cutoff) return;
    mappedP[String(x.id).slice(0, 100)] = { name: jcPcName_(a), firstSeen: created,
      email: jcPcIncluded_(x, people.included, 'emails', 'address'), phone: jcPcIncluded_(x, people.included, 'phone_numbers', 'number') };
  });

  // 2. Registrations → students (only with a signup id and a term to put them in).
  var mappedS = null;
  if (s.registrationId) {
    var reg = jcFetchAll_(JC_PC_REG_BASE + '/signups/' + encodeURIComponent(s.registrationId) + '/attendees?' +
      [q('include', 'person'), q('per_page', String(PC_PER_PAGE))].join('&'), creds);
    mappedS = {};
    reg.data.forEach(function (x) {
      var a = x.attributes || {};
      if (!x.id || (x.type && x.type !== 'Attendee') || a.canceled === true || a.active === false) return;
      mappedS[String(x.id).slice(0, 100)] = { name: jcPcName_(a), email: cleanLine_(String(a.email_address || a.email || ''), 254),
        phone: cleanLine_(String(a.phone_number || a.phone || ''), JC_PHONE_MAX) };
    });
  }
  return withLock_(function () { return jcPcUpsert_(mappedP, mappedS, s); });
}

function jcPcName_(a) {
  var n = a.name || [a.first_name, a.last_name].filter(Boolean).join(' ');
  return cleanLine_(String(n || ''), JC_NAME_MAX) || 'Unnamed';
}

/** First included record of a relationship (emails / phone_numbers), primary first. */
function jcPcIncluded_(x, included, rel, field) {
  var refs = x.relationships && x.relationships[rel] && Array.isArray(x.relationships[rel].data) ? x.relationships[rel].data : [];
  var found = refs.map(function (ref) {
    return (included || []).filter(function (i) { return i.id === ref.id && i.type === ref.type; })[0];
  }).filter(Boolean).sort(function (a, b) { return (b.attributes && b.attributes.primary ? 1 : 0) - (a.attributes && a.attributes.primary ? 1 : 0); })[0];
  var v = found && found.attributes ? found.attributes[field] : '';
  return cleanLine_(String(v || ''), field === 'address' ? 254 : JC_PHONE_MAX);
}

/** GET every page (links.next) of a Planning Center list → {data, included}. Throws on any error. */
function jcFetchAll_(url, creds) {
  var data = [], included = [];
  for (var pages = 0; url; pages++) {
    if (pages >= PC_MAX_PAGES) throw new Error('more than ' + PC_MAX_PAGES + ' pages from Planning Center; stopped.');
    var page = fetchJson_(url, creds);
    if (!page || !Array.isArray(page.data)) throw new Error('unexpected reply from Planning Center.');
    data = data.concat(page.data);
    if (Array.isArray(page.included)) included = included.concat(page.included);
    url = page.links && typeof page.links.next === 'string' ? page.links.next : '';
  }
  return { data: data, included: included };
}

/**
 * Upsert synced rows by externalId (inside the lock). Prospects: insert new ones, update name / contact / firstSeen
 * (never status or claim), and soft-delete synced prospects no longer returned only while nobody has claimed or marked
 * them (they became members or left). Students: insert / update name and contact in the term; never deleted by a sync.
 */
function jcPcUpsert_(mappedP, mappedS, s) {
  var d = { t: {}, today: todayIn_(hubTimezone_()) };
  JC_TABS.forEach(function (n) { d.t[n] = readTable_(n); });
  var now = isoNow_();
  var counts = { ok: true, prospects: { inserted: 0, updated: 0, removed: 0 }, students: null };
  var byExt = {};
  d.t.JcProspects.rows.forEach(function (r) {
    if (r.id && r.source === PC_SOURCE && jcPcRowInScope_(r)) byExt[String(r.externalId).replace(/^'/, '')] = r;
  });
  var fresh = [];
  Object.keys(mappedP).forEach(function (ext) {
    var m = mappedP[ext], row = byExt[ext];
    if (!row) {
      fresh.push({ id: Utilities.getUuid(), name: m.name, phone: m.phone, email: m.email, household: '', notes: '',
        firstSeen: m.firstSeen, source: PC_SOURCE, externalId: ext, status: '', statusBy: '', statusAt: '', claimedBy: '',
        claimedByName: '', claimedAt: '', studentId: '', demo: false, createdBy: '', createdAt: now, updatedAt: now, deletedAt: '' });
      counts.prospects.inserted++;
      return;
    }
    var patch = {};
    ['name', 'phone', 'email', 'firstSeen'].forEach(function (k) { if (!sameCell_(row[k], m[k])) patch[k] = m[k]; });
    if (Object.keys(patch).length) { patch.updatedAt = now; updateRow_(d.t.JcProspects, row, patch); counts.prospects.updated++; }
  });
  Object.keys(byExt).forEach(function (ext) {
    var row = byExt[ext];
    if (mappedP[ext] || row.deletedAt || row.claimedBy || row.claimedByName || jcProspectStatus_(row.status)) return;
    updateRow_(d.t.JcProspects, row, { deletedAt: now, updatedAt: now });
    counts.prospects.removed++;
  });
  appendRows_('JcProspects', fresh);

  if (mappedS) {
    var term = s.termId ? jcTermFor_(d, s.termId) : jcCurrentTerm_(d);
    if (!term || jcTermStatus_(term.status) === 'archived') {
      counts.students = { skipped: 'no active term for signups (set JOURNEY_PC_TERM_ID or add a term)' };
    } else {
      counts.students = { termId: term.id, inserted: 0, updated: 0 };
      var sByExt = {};
      d.t.JcStudents.rows.forEach(function (r) {
        if (r.id && !r.deletedAt && r.termId === term.id && r.source === PC_SOURCE && jcPcRowInScope_(r)) {
          sByExt[String(r.externalId).replace(/^'/, '')] = r;
        }
      });
      var add = [];
      Object.keys(mappedS).forEach(function (ext) {
        var m = mappedS[ext], row = sByExt[ext];
        if (!row) {
          add.push({ id: Utilities.getUuid(), termId: term.id, prospectId: '', name: m.name, phone: m.phone, email: m.email,
            household: '', pcProfile: true, source: PC_SOURCE, externalId: ext, questionnaireReceived: false,
            questionnaireDate: '', bgStatus: '', bgDate: '', interviewElderId: '', interviewLocation: '', interviewDate: '',
            interviewTime: '', joining: '', notes: '', demo: false, createdBy: '', createdAt: now, updatedAt: now, deletedAt: '' });
          counts.students.inserted++;
          return;
        }
        var patch = {};
        ['name', 'phone', 'email'].forEach(function (k) { if (m[k] && !sameCell_(row[k], m[k])) patch[k] = m[k]; });
        if (Object.keys(patch).length) { patch.updatedAt = now; updateRow_(d.t.JcStudents, row, patch); counts.students.updated++; }
      });
      appendRows_('JcStudents', add);
    }
  }
  return counts;
}

/**
 * Optional, after the subdomain move: creates an hourly trigger for syncJourneyPlanningCenter. Refuses while the sync
 * is switched off, so no trigger exists until Cristian turns it on.
 */
function setupJourneyPcSync() {
  var s = jcPcSettings_();
  if (!s.enabled || !pcCredentials_()) {
    console.log('setupJourneyPcSync: NOT set up. Set JOURNEY_PC_SYNC_ENABLED = true (and PC_APP_ID / PC_SECRET) first.');
    return 'not configured';
  }
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncJourneyPlanningCenter') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncJourneyPlanningCenter').timeBased().everyHours(1).create();
  console.log('setupJourneyPcSync: hourly trigger created; running once now.');
  return syncJourneyPlanningCenter();
}

/* ------------------------------------------------------------------ */
/* Shepherding (Dec 18, 2026; docs/shepherding-handoff.md)              */
/* Migrated from the old Claude-side Trinity Shepherding page. Rules:   */
/*  - ELDER-ONLY on every action, checked on the server (SH_CAPS).      */
/*  - Fresh start: no import of old data (history lives in Planning     */
/*    Center). DEMO DATA ONLY until the final subdomain decision and    */
/*    the Planning Center sync switch-on: seedShepherdingDemo() writes  */
/*    clearly fake rows (demo = TRUE), purgeShepherdingDemo() deletes   */
/*    exactly those. No real names, phones, emails or care notes in     */
/*    code, tests, seed data or docs.                                   */
/*  - Planning Center roster sync and Elder Notes / Prayer Request      */
/*    push-back are built but OFF (Script Properties), like Journey.    */
/*  - Every read and write is recorded in ShAudit (actorId + time +     */
/*    ids only, NEVER note or prayer text). The audit row is written    */
/*    BEFORE the data is returned or changed, so a failed audit write   */
/*    stops the call. ShAudit is never purged.                          */
/*  - Rotation (groups, anchor, families per week, unclaimed carry over)*/
/*    is a faithful port of the reference page's logic; see             */
/*    shComputeWeek_ / shCareOf_.                                       */
/*  - Shepherding's own "Journey Class" tab (ShCandidates / ShInvites)  */
/*    is separate from the Hub's Journey Class area (Jc* tabs).         */
/* ------------------------------------------------------------------ */

var SH_AREA_ROLES = ['elder'];                 // open the area at all (same as AREAS)
/* Capabilities. Widening later = add a role here (and to SH_AREA_ROLES / AREAS / ROLES if it is a new role). */
var SH_CAPS = {
  view:    ['elder'],   // open the area (shepherdingGet)
  care:    ['elder'],   // claim / release / reached / undo / follow-up flag / follow-up done
  notes:   ['elder'],   // quick notes (optionally queued for Elder Notes in Planning Center)
  prayer:  ['elder'],   // prayer requests for the prayer team
  invites: ['elder'],   // Shepherding's Journey Class invitation markers
  contact: ['elder']    // phones and emails
};
var SH_TABS = ['ShFamilies', 'ShPeople', 'ShCare', 'ShWeeks', 'ShPrayer', 'ShNotes', 'ShRecentPrayer', 'ShCandidates',
  'ShInvites', 'ShAudit'];
var SH_DATA_TABS = SH_TABS.filter(function (n) { return n !== 'ShAudit'; });   // the audit trail is never read per call, never purged
var SH_DEFAULTS = { anchor: '2026-09-28', groups: 9, perWeek: 10 };   // the reference page's config defaults
var SH_MAX_GROUPS = 52;
var SH_MAX_PER_WEEK = 50;            // familyIds must fit one cell (50 uuids + commas < 2000 characters)
var SH_CARE_OPS = ['claim', 'release', 'reached', 'undo', 'flag', 'resolve'];
var SH_INVITE_STATUSES = ['invited', 'coming', 'notnow'];   // '' = not invited
var SH_FOLLOWUP_MAX = 140;           // the reference page's follow-up input maxlength
var SH_NOTE_MAX = 1000;              // … note / prayer textarea maxlength
var SH_PRAYER_MAX = 1000;
var SH_NAME_MAX = 80;
var SH_PHONE_MAX = 40;
var SH_PRAYER_RECENT_DAYS = 30;      // "Recent prayer request" window on a family card
var SH_NOTES_SHOWN = 5;              // notes listed on a family card (newest first)
var SH_PRAYERS_SHOWN = 40;           // prayer requests listed on Follow-ups & prayer
var SH_PC_MIN_MONTHS = 6;            // Journey Class tab: regular attenders = in Planning Center at least this long
var SH_PUSH_BATCH = 20;              // Planning Center pushes per run (network calls happen inside the lock)
var SH_PC_PEOPLE_BASE = 'https://api.planningcenteronline.com/people/v2';
var SH_FORBIDDEN = 'Shepherding is for elders.';
var SH_CAP_FORBIDDEN = 'Only elders can do that in Shepherding.';
var SH_FAMILY_GONE = 'That family was not found. They may have been removed.';

/* Test seams (runTests only): config override, Planning Center switches, and the POST recorder (no network in tests). */
var TEST_SH_CONFIG = null;           // {anchor, groups, perWeek, startWeek} or null = defaults
var TEST_SH_PC = null;               // {sync, push, noteCategoryId, prayerCategoryId, memberValues} or null = everything off
var TEST_PC_POSTS = [];
var TEST_PC_POST_FAIL = false;

function shCan_(auth, cap) {
  return hasAnyRole_(auth.roles, SH_AREA_ROLES) && hasAnyRole_(auth.roles, SH_CAPS[cap] || []);
}

/** Creates any missing Shepherding tab (lock-free once they exist). False only if the lock was busy. */
function ensureShTabs_() {
  for (var i = 0; i < SH_TABS.length; i++) if (!ensureTab_(SH_TABS[i])) return false;
  return true;
}

/** Authenticates, requires the area (SH_AREA_ROLES) and the capability; makes sure the tabs exist. */
function requireSh_(p, cap) {
  var g = requireRoles_(p, SH_AREA_ROLES, SH_FORBIDDEN);
  if (g.error) return g;
  if (cap && !shCan_(g.auth, cap)) return { error: fail_('forbidden', SH_CAP_FORBIDDEN) };
  if (!ensureShTabs_()) return { error: busy_() };
  return g;
}

function shIdOk_(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 100;
}

function shList_(v) {
  return String(v == null ? '' : v).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
}

/* ---- config (Settings keys shepherding_anchor / _groups / _per_week / _start_week; defaults = the reference page) ---- */

function shConfig_() {
  var cfg = { anchor: SH_DEFAULTS.anchor, groups: SH_DEFAULTS.groups, perWeek: SH_DEFAULTS.perWeek, startWeek: '' };
  var raw = {};
  if (TEST_MODE) {
    raw = TEST_SH_CONFIG || {};
  } else {
    readTable_('Settings').rows.forEach(function (r) {
      if (r.key === 'shepherding_anchor') raw.anchor = r.value;
      else if (r.key === 'shepherding_groups') raw.groups = r.value;
      else if (r.key === 'shepherding_per_week') raw.perWeek = r.value;
      else if (r.key === 'shepherding_start_week') raw.startWeek = r.value;
    });
  }
  var a = ymd_(raw.anchor);
  if (a && validYmd_(a)) cfg.anchor = a;
  var g = toInt_(raw.groups);
  if (g >= 1 && g <= SH_MAX_GROUPS) cfg.groups = g;
  var w = toInt_(raw.perWeek);
  if (w >= 1 && w <= SH_MAX_PER_WEEK) cfg.perWeek = w;
  var s = ymd_(raw.startWeek);
  if (s && validYmd_(s)) cfg.startWeek = s;
  return cfg;
}

/* ---- calendar helpers (plain YYYY-MM-DD days; weeks start on Sunday, as in the reference page) ---- */

function shDays_(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS);
}

function shSunday_(ymd) {
  return addDaysYmd_(ymd, -new Date(ymd + 'T00:00:00Z').getUTCDay());
}

/* ---- loading ---- */

/** A row this call may see: it has an id and, in runTests, was created by this run (the suite never reads live families). */
function shIn_(name, r) {
  return !!r.id && (!TEST_MODE || testCreated_(name, r.id));
}

function shRows_(d, name) {
  return d.t[name].rows.filter(function (r) { return shIn_(name, r) && !r.deletedAt; });
}

/** One read of every Shepherding data tab + People. Rows are mutated in place by writes (shAppend_ / updateRow_). */
function shLoad_(auth) {
  var d = { auth: auth, me: auth.person.id, t: {}, today: todayIn_(hubTimezone_()), cfg: shConfig_() };
  SH_DATA_TABS.forEach(function (n) { d.t[n] = readTable_(n); });
  d.people = readTable_('People').rows;
  d.peopleById = indexById_(d.people);
  d.thisSun = shSunday_(d.today);
  shBuildShort_(d);
  shIndex_(d);
  return d;
}

function shOrderCmp_(a, b) {
  var o = toInt_(a.order) - toInt_(b.order);
  if (o) return o;
  var x = unq_(a.name).toLowerCase(), y = unq_(b.name).toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Derived lookups: live families (by order), their people, one care row per family, stored weeks. */
function shIndex_(d) {
  d.families = shRows_(d, 'ShFamilies').sort(shOrderCmp_);
  d.famById = indexById_(d.families);
  d.pplAllById = indexById_(d.t.ShPeople.rows.filter(function (r) { return shIn_('ShPeople', r); }));   // incl. removed (old notes still name them)
  d.peopleOf = {};
  shRows_(d, 'ShPeople').sort(shOrderCmp_).forEach(function (r) {
    if (!d.famById[r.familyId]) return;
    (d.peopleOf[r.familyId] = d.peopleOf[r.familyId] || []).push(r);
  });
  d.careByFam = {};
  d.t.ShCare.rows.forEach(function (r) { if (shIn_('ShCare', r) && r.familyId) d.careByFam[r.familyId] = r; });
  d.weeks = {};
  d.t.ShWeeks.rows.forEach(function (r) {
    var k = ymd_(r.weekKey);
    if (shIn_('ShWeeks', r) && k) d.weeks[k] = { row: r, families: shList_(r.familyIds), carried: shList_(r.carriedIds) };
  });
}

/** Short display names for elders (first name; "First L." when two active elders share a first name). */
function shFirst_(name) {
  return unq_(name).trim().split(/\s+/)[0] || '';
}

function shBuildShort_(d) {
  var count = {};
  d.people.forEach(function (r) {
    if (r.id && jcIsElderRow_(r)) { var k = shFirst_(r.name).toLowerCase(); count[k] = (count[k] || 0) + 1; }
  });
  d.short = {};
  d.people.forEach(function (r) {
    if (!r.id) return;
    var first = shFirst_(r.name);
    var rest = unq_(r.name).trim().split(/\s+/).slice(1).join(' ');
    d.short[r.id] = (jcIsElderRow_(r) && count[first.toLowerCase()] > 1 && rest) ? first + ' ' + rest.charAt(0).toUpperCase() + '.' : first;
  });
}

/** A person shown by short name: a hub person by id, else a stored demo name, else "someone" (id set but gone) or "". */
function shWho_(d, id, storedName) {
  if (id && d.short[id]) return d.short[id];
  var n = unq_(storedName);
  return n || (id ? 'someone' : '');
}

function shAppend_(d, name, obj) {
  var rowNum = appendRow_(name, obj);
  var stored = asStored_(name, obj, rowNum);
  d.t[name].rows.push(stored);
  return stored;
}

/** In runTests only this run's own rows are in scope for demo seed / purge / sync (never a live row). */
function shDemoInScope_(name, r) {
  return TEST_MODE ? testCreated_(name, r.id) : true;
}

function shAnyDemo_(d) {
  return SH_DATA_TABS.some(function (n) {
    return d.t[n].rows.some(function (r) { return r.id && bool_(r.demo) && shDemoInScope_(n, r); });
  });
}

/** Banner flag: a live demo family or demo Journey Class person exists. */
function shHasDemo_(d) {
  return ['ShFamilies', 'ShCandidates'].some(function (n) {
    return d.t[n].rows.some(function (r) { return shIn_(n, r) && !r.deletedAt && bool_(r.demo); });
  });
}

/* ---- audit (every read and write; ids and counts only, never note or prayer text) ---- */

function shAudit_(d, kind, action, targetId, detail) {
  appendRow_('ShAudit', { id: Utilities.getUuid(), at: isoNow_(), actorId: d.me, kind: kind, action: action,
    targetId: targetId || '', detail: String(detail || '').slice(0, 200) });
}

/* ---- rotation: a faithful port of the reference page (weekIdx, turnMon, lastListed, due, computeWeek, careOf) ---- */

/** The current list's key: this week's Sunday, or the configured start week while it is still in the future. */
function shCurKey_(d) {
  var k = d.thisSun, st = d.cfg.startWeek;
  return st && st > k ? st : k;
}

function shWeekKeys_(d) {
  return Object.keys(d.weeks).sort();
}

/** Which group is due this week: whole weeks since the anchor, modulo the number of groups. */
function shWeekIdx_(d) {
  var n = d.cfg.groups;
  var w = Math.round(shDays_(d.cfg.anchor, d.thisSun) / 7);
  return ((w % n) + n) % n;
}

/** The latest stored week (up to upto, if given) whose list included the family. '' = never listed. */
function shLastListed_(d, famId, upto) {
  var found = '';
  var keys = shWeekKeys_(d);
  for (var i = 0; i < keys.length; i++) {
    var w = keys[i];
    if (upto && w > upto) break;
    if (d.weeks[w].families.indexOf(famId) !== -1) found = w;
  }
  return found;
}

function shDue_(d, f) {
  var l = shLastListed_(d, f.id, '');
  return l ? addDaysYmd_(l, 7 * d.cfg.groups) : addDaysYmd_(d.cfg.anchor, 7 * toInt_(f.group));
}

/** The Sunday this family's group last came up in the rotation. */
function shTurnSun_(d, f) {
  var n = d.cfg.groups;
  var off = (((shWeekIdx_(d) - toInt_(f.group)) % n) + n) % n;
  return addDaysYmd_(d.thisSun, -7 * off);
}

function shCareStatus_(v) {
  var s = status_(v);
  return s === 'claimed' || s === 'reached' ? s : '';
}

/**
 * The family's care state for the current round. A claim / reached marker only counts when it was written in the same
 * round (cycleKey = the week the family was last listed, else its group's turn); the follow-up flag is not round-bound.
 */
function shCareOf_(d, f) {
  var raw = d.careByFam[f.id] || null;
  var key = shLastListed_(d, f.id, shCurKey_(d)) || shTurnSun_(d, f);
  var cur = !!raw && raw.cycleKey === key;
  return { raw: raw, key: key, status: cur ? shCareStatus_(raw.status) : '', elderId: cur ? (raw.elderId || '') : '',
    elderName: cur ? unq_(raw.elderName) : '', followup: !!raw && bool_(raw.followup) };
}

/**
 * The weekly list: a rolling queue of perWeek families. Families nobody claimed stay on next week's list; only the
 * spots freed by claimed (or reached) families are filled with the next families due in the rotation. With no earlier
 * list, it is simply the group whose turn it is.
 */
function shComputeWeek_(d, key) {
  var prevKey = '';
  shWeekKeys_(d).forEach(function (w) { if (w < key) prevKey = w; });
  if (!prevKey) {
    var g = shWeekIdx_(d);
    return { families: d.families.filter(function (f) { return toInt_(f.group) === g; }).map(function (f) { return f.id; }), carried: [] };
  }
  var prev = d.weeks[prevKey];
  var claimed = function (id) {
    var c = d.careByFam[id];
    return !!c && c.cycleKey === prevKey && shCareStatus_(c.status) !== '';
  };
  var carried = prev.families.filter(function (id) { return !!d.famById[id] && !claimed(id); }).slice(0, d.cfg.perWeek);
  var inPrev = {};
  prev.families.forEach(function (id) { inPrev[id] = true; });
  var due = {};
  d.families.forEach(function (f) { due[f.id] = shDue_(d, f); });
  var pool = d.families.filter(function (f) { return !inPrev[f.id]; }).sort(function (a, b) {
    if (due[a.id] !== due[b.id]) return due[a.id] < due[b.id] ? -1 : 1;
    return (toInt_(a.group) - toInt_(b.group)) || (toInt_(a.order) - toInt_(b.order));
  });
  var fill = pool.slice(0, Math.max(0, d.cfg.perWeek - carried.length)).map(function (f) { return f.id; });
  return { families: carried.concat(fill), carried: carried };
}

/** Stores this week's list the first time anyone opens the area (inside the lock; also before every care write). */
function shEnsureWeek_(d) {
  var key = shCurKey_(d);
  if (d.weeks[key] || !d.families.length) return;
  var wk = shComputeWeek_(d, key);
  var listed = wk.families.map(function (id) { return d.famById[id]; });
  var demo = listed.length ? listed.every(function (f) { return bool_(f.demo); }) : d.families.every(function (f) { return bool_(f.demo); });
  var now = isoNow_();
  var stored = shAppend_(d, 'ShWeeks', { id: Utilities.getUuid(), weekKey: key, familyIds: wk.families.join(','),
    carriedIds: wk.carried.join(','), demo: demo, createdAt: now });
  d.weeks[key] = { row: stored, families: wk.families.slice(), carried: wk.carried.slice() };
}

/* ---- the bundle (everything the page draws) ---- */

function shPublicPerson_(r, withContact) {
  var o = { id: r.id, name: unq_(r.name), child: bool_(r.isChild) };
  if (withContact) { o.phone = unq_(r.phone); o.email = unq_(r.email); }
  return o;
}

function shPersonName_(d, id) {
  var r = id ? d.pplAllById[id] : null;
  return r ? unq_(r.name) : '';
}

/* ---- "Needs attention" (computed per read from existing rows only; nothing is stored) ---- */

var SH_ATT_NO_TOUCH_DAYS = 42;       // no reached mark, care note or prayer note in 6 weeks (also the grace window from createdAt)
var SH_ATT_CLAIMED_DAYS = 14;        // claimed this round but not marked reached
var SH_ATT_FOLLOWUP_DAYS = 14;       // follow-up flag still open
var SH_ATT_STALLED_DAYS = 30;        // Journey candidate in the same stage
var SH_ATT_CAP = 25;                 // rows sent; the true count travels with them
/* Tie-break when two reasons are equally overdue: an explicit open ask first. */
var SH_ATT_RANK = { followup: 0, claimed: 1, quiet: 2, stalled: 3 };

/** A stored timestamp or YYYY-MM-DD day as epoch ms, or 0. */
function shMs_(v) {
  var s = String(v || '');
  if (!s) return 0;
  var t = Date.parse(YMD_RE_SH.test(s) ? s + 'T00:00:00Z' : s);
  return isNaN(t) ? 0 : t;
}
var YMD_RE_SH = /^\d{4}-\d{2}-\d{2}$/;

function shAgeDays_(ms, now) {
  return Math.floor((now - ms) / DAY_MS);
}

/**
 * The elders' drift list. One entry per family / Journey candidate: the reason that is furthest past its limit, the other
 * reasons in brief, and who last touched them. Most overdue first, capped at SH_ATT_CAP (total keeps the true count).
 * Reads only rows the bundle already loads. Never returns note or prayer text.
 */
function shAttention_(d) {
  var now = nowMs_();
  var lastNote = {}, lastPrayer = {};
  var newest = function (map, r, ms) {
    if (!ms) return;
    var cur = map[r.familyId];
    if (!cur || ms > cur.ms) map[r.familyId] = { ms: ms, age: shAgeDays_(ms, now), at: String(r.createdAt), who: shWho_(d, r.byId, r.byName) };
  };
  shRows_(d, 'ShNotes').forEach(function (r) { newest(lastNote, r, shMs_(r.createdAt)); });
  shRows_(d, 'ShPrayer').forEach(function (r) { newest(lastPrayer, r, shMs_(r.createdAt)); });

  var items = [];
  d.families.forEach(function (f) {
    var c = shCareOf_(d, f), raw = c.raw || {};
    var touches = [];
    var reachedMs = shMs_(ymd_(raw.lastReached));
    // lastReached is a plain day in the hub's timezone, so its age is counted in whole days from today (not from midnight UTC).
    if (reachedMs) touches.push({ ms: reachedMs, age: shDays_(ymd_(raw.lastReached), d.today), at: ymd_(raw.lastReached),
      who: shWho_(d, raw.lastReachedById, raw.lastReachedByName) });
    if (lastNote[f.id]) touches.push(lastNote[f.id]);
    if (lastPrayer[f.id]) touches.push(lastPrayer[f.id]);
    touches.sort(function (a, b) { return b.ms - a.ms; });
    var last = touches[0] || null;

    var reasons = [];
    var created = shMs_(f.createdAt);   // never touched: the grace window runs from createdAt
    if (last || created) {
      var quiet = last ? last.age : shAgeDays_(created, now);
      if (quiet >= SH_ATT_NO_TOUCH_DAYS) {
        reasons.push({ code: 'quiet', over: quiet - SH_ATT_NO_TOUCH_DAYS,
          text: last ? 'No contact in ' + quiet + ' days' : 'Never contacted since they joined the list (' + quiet + ' days)',
          brief: 'quiet ' + quiet + ' days' });
      }
    }
    if (c.status === 'claimed') {
      var cl = shMs_(raw.claimedAt);
      var cd = cl ? shAgeDays_(cl, now) : 0;
      if (cl && cd >= SH_ATT_CLAIMED_DAYS) {
        var who = shWho_(d, c.elderId, c.elderName) || 'Someone';
        reasons.push({ code: 'claimed', over: cd - SH_ATT_CLAIMED_DAYS,
          text: who + ' claimed them ' + cd + ' days ago and hasn’t marked them reached', brief: 'claimed ' + cd + ' days, not reached' });
      }
    }
    if (c.followup) {
      var fu = shMs_(raw.followupAt);
      var fd = fu ? shAgeDays_(fu, now) : 0;
      if (fu && fd >= SH_ATT_FOLLOWUP_DAYS) {
        reasons.push({ code: 'followup', over: fd - SH_ATT_FOLLOWUP_DAYS,
          text: 'Follow-up flagged ' + fd + ' days ago and still open', brief: 'follow-up open ' + fd + ' days' });
      }
    }
    if (reasons.length) items.push(shAttItem_('family', f.id, unq_(f.name), reasons, last));
  });

  var invites = {};
  d.t.ShInvites.rows.forEach(function (r) { if (shIn_('ShInvites', r) && r.candidateId) invites[r.candidateId] = r; });
  shRows_(d, 'ShCandidates').forEach(function (cand) {
    var iv = invites[cand.id];
    var st = iv ? status_(iv.status) : '';
    if (SH_INVITE_STATUSES.indexOf(st) === -1) st = '';
    if (st === 'notnow') return;   // "Not now" is a resting stage, not a stall
    // Stage entry: the invitation row's updatedAt (rewritten on every stage change, so exact). A person never invited has no
    // such row: the closest stored time is the candidate row's createdAt (when the roster sync or seed added them).
    var since = shMs_(iv ? iv.updatedAt : cand.createdAt);
    if (!since) return;
    var days = shAgeDays_(since, now);
    if (days < SH_ATT_STALLED_DAYS) return;
    var stage = st === 'invited' ? 'Invited' : st === 'coming' ? 'Coming' : 'Not invited';
    var last = iv && st ? { ms: since, at: String(iv.updatedAt), who: shWho_(d, iv.byId, iv.byName) } : null;
    items.push(shAttItem_('candidate', cand.id, unq_(cand.name), [{ code: 'stalled', over: days - SH_ATT_STALLED_DAYS,
      text: 'Journey Class: “' + stage + '” for ' + days + ' days', brief: stage.toLowerCase() + ' ' + days + ' days' }], last));
  });

  items.sort(function (a, b) {
    return (b.overdueDays - a.overdueDays) || (SH_ATT_RANK[a.reasonCode] - SH_ATT_RANK[b.reasonCode]) ||
      (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return { total: items.length, cap: SH_ATT_CAP, items: items.slice(0, SH_ATT_CAP) };
}

function shAttItem_(kind, id, name, reasons, last) {
  reasons.sort(function (a, b) { return (b.over - a.over) || (SH_ATT_RANK[a.code] - SH_ATT_RANK[b.code]); });
  return { kind: kind, id: id, name: name, reasonCode: reasons[0].code, reason: reasons[0].text,
    also: reasons.slice(1).map(function (r) { return r.brief; }), overdueDays: reasons[0].over,
    lastBy: last ? last.who : '', lastAt: last ? last.at : '' };
}

function shBundle_(d) {
  var can = {};
  Object.keys(SH_CAPS).forEach(function (k) { can[k] = shCan_(d.auth, k); });
  var key = shCurKey_(d);
  var wk = d.weeks[key] || shComputeWeek_(d, key);
  var inWeek = {}, carriedSet = {};
  wk.families.forEach(function (id) { inWeek[id] = true; });
  wk.carried.forEach(function (id) { carriedSet[id] = true; });

  var notesBy = {};
  shRows_(d, 'ShNotes').forEach(function (n) { (notesBy[n.familyId] = notesBy[n.familyId] || []).push(n); });
  var cutoff = addDaysYmd_(d.today, -SH_PRAYER_RECENT_DAYS);
  var recentBy = {};
  shRows_(d, 'ShRecentPrayer').forEach(function (r) {
    var dt = ymd_(r.date);
    if (dt && dt >= cutoff) (recentBy[r.familyId] = recentBy[r.familyId] || []).push({ date: dt, name: unq_(r.name), text: unq_(r.text) });
  });
  var byNewest = function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); };

  var families = d.families.map(function (f) {
    var c = shCareOf_(d, f);
    var raw = c.raw || {};
    var lastReached = ymd_(raw.lastReached);
    var notes = (notesBy[f.id] || []).slice().sort(byNewest);
    var recent = (recentBy[f.id] || []).sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    return {
      id: f.id, name: unq_(f.name), group: toInt_(f.group), order: toInt_(f.order), primaryId: f.primaryPersonId || '',
      people: (d.peopleOf[f.id] || []).map(function (r) { return shPublicPerson_(r, can.contact); }),
      status: c.status, elder: c.status ? shWho_(d, c.elderId, c.elderName) : '',
      mine: !!c.status && !!c.elderId && c.elderId === d.me,
      followup: c.followup, followupNote: c.followup ? unq_(raw.followupNote) : '',
      followupBy: c.followup ? shWho_(d, raw.followupById, raw.followupByName) : '',
      lastReached: lastReached, lastReachedBy: lastReached ? shWho_(d, raw.lastReachedById, raw.lastReachedByName) : '',
      recentPrayer: recent, noteCount: notes.length,
      notes: notes.slice(0, SH_NOTES_SHOWN).map(function (n) {
        return { id: n.id, by: shWho_(d, n.byId, n.byName), about: shFirst_(shPersonName_(d, n.personId)), createdAt: n.createdAt,
          kind: n.kind === 'followup' ? 'followup' : 'note', toPC: bool_(n.toPC), status: status_(n.status), text: unq_(n.text) };
      }),
      inWeek: !!inWeek[f.id], carried: !!carriedSet[f.id]
    };
  });

  var prayer = shRows_(d, 'ShPrayer').sort(byNewest).slice(0, SH_PRAYERS_SHOWN).map(function (r) {
    var fam = d.famById[r.familyId];
    return { id: r.id, familyId: r.familyId, familyName: fam ? unq_(fam.name) : '', personName: shPersonName_(d, r.personId),
      by: shWho_(d, r.byId, r.byName), createdAt: r.createdAt, text: unq_(r.text), status: status_(r.status) === 'sent' ? 'sent' : 'queued' };
  });

  var invites = {};
  d.t.ShInvites.rows.forEach(function (r) { if (shIn_('ShInvites', r) && r.candidateId) invites[r.candidateId] = r; });
  var candidates = shRows_(d, 'ShCandidates').map(function (r) {
    var iv = invites[r.id];
    var st = iv && SH_INVITE_STATUSES.indexOf(status_(iv.status)) !== -1 ? status_(iv.status) : '';
    var o = { id: r.id, name: unq_(r.name), since: ymd_(r.since), household: unq_(r.household), status: st,
      by: st ? shWho_(d, iv.byId, iv.byName) : '', updatedAt: st ? (iv.updatedAt || '') : '' };
    if (can.contact) { o.phone = unq_(r.phone); o.email = unq_(r.email); }
    return o;
  }).sort(function (a, b) { return a.since < b.since ? -1 : a.since > b.since ? 1 : 0; });

  var dow = new Date(d.today + 'T00:00:00Z').getUTCDay();
  var pc = shPcSettings_();
  return {
    ok: true, demo: shHasDemo_(d), pc: { sync: !!pc.sync, push: !!pc.push }, today: d.today, can: can,
    me: { id: d.me, name: d.short[d.me] || shFirst_(d.auth.person.name) },
    elders: d.people.filter(jcIsElderRow_).map(function (r) { return { id: r.id, name: d.short[r.id] }; })
      .sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0; }),
    config: { anchor: d.cfg.anchor, groups: d.cfg.groups, perWeek: d.cfg.perWeek },
    week: { key: key, end: addDaysYmd_(key, 6), families: wk.families.filter(function (id) { return !!d.famById[id]; }),
      carried: wk.carried.filter(function (id) { return !!d.famById[id]; }), lateWeek: dow >= 4 && key === d.thisSun },
    families: families, prayer: prayer, candidates: candidates, attention: shAttention_(d)
  };
}

/* ---- actions ---- */

/** shepherdingGet {token} → the bundle. Elder only. Stores this week's list the first time; records the read in ShAudit. */
function shepherdingGet_(p) {
  var g = requireSh_(p, 'view');
  if (g.error) return g.error;
  return withLock_(function () {
    var d = shLoad_(g.auth);
    shAudit_(d, 'read', 'shepherding.get', '', 'families=' + d.families.length + '; attention=' + shAttention_(d).total);
    shEnsureWeek_(d);
    return shBundle_(d);
  });
}

/** Writes a care patch for one family (inside the lock). A new round never inherits the old round's claim. */
function shWriteCare_(d, f, c, patch) {
  var now = isoNow_();
  var full = { cycleKey: c.key, updatedAt: now, updatedById: d.me };
  if (!c.raw || c.raw.cycleKey !== c.key) { full.status = ''; full.elderId = ''; full.elderName = ''; full.claimedAt = ''; }
  Object.keys(patch).forEach(function (k) { full[k] = patch[k]; });
  if (c.raw) {
    updateRow_(d.t.ShCare, c.raw, full);
    return;
  }
  var row = { id: Utilities.getUuid(), familyId: f.id, demo: bool_(f.demo), createdAt: now };
  Object.keys(full).forEach(function (k) { row[k] = full[k]; });
  d.careByFam[f.id] = shAppend_(d, 'ShCare', row);
}

/** The person a note is about: the one asked for, else the family's primary, else the first adult, else the first. */
function shPickPerson_(d, f, personId, anyFirst) {
  var list = d.peopleOf[f.id] || [];
  var found = personId ? findById_(list, personId) : null;
  if (found) return found;
  if (anyFirst) return list[0] || null;
  var primary = f.primaryPersonId ? findById_(list, f.primaryPersonId) : null;
  if (primary) return primary;
  return list.filter(function (x) { return !bool_(x.isChild); })[0] || list[0] || null;
}

function shNewNote_(d, f, personId, text, kind, toPC) {
  var person = shPickPerson_(d, f, personId, false);
  var now = isoNow_();
  return shAppend_(d, 'ShNotes', { id: Utilities.getUuid(), familyId: f.id, personId: person ? person.id : '', text: text,
    kind: kind, byId: d.me, byName: '', toPC: toPC, status: toPC ? 'queued' : 'dashboard', externalId: '', demo: bool_(f.demo),
    createdAt: now, updatedAt: now, deletedAt: '' });
}

/**
 * shSetCare {token, familyId, op, note?, personId?} → the bundle. op:
 *   claim    "I’ll reach out": takes the family for this round (refused if another elder already has it)
 *   release  gives a claim back (only the elder who claimed it)
 *   reached  "Mark reached": claimed → reached, stamps today as the last reached date (only the claiming elder)
 *   undo     "Undo reached": back to claimed, the last reached date goes back to what it was
 *   flag     "Flag for follow-up": note (≤ 140 chars) about personId; a non-empty note is also queued for Elder Notes
 *   resolve  "Follow-up done"
 * Same wording and rules as the reference page; the signed-in elder is always the actor.
 */
function shSetCare_(p) {
  var g = requireSh_(p, 'care');
  if (g.error) return g.error;
  if (!shIdOk_(p.familyId)) return invalid_('Unknown family.', 'familyId');
  if (typeof p.op !== 'string' || SH_CARE_OPS.indexOf(p.op) === -1) {
    return invalid_('op must be claim, release, reached, undo, flag or resolve.', 'op');
  }
  var note = '', personId = '';
  if (p.op === 'flag') {
    var nv = optStr_(p.note);
    if (nv === null) return invalid_('The follow-up note must be text.', 'note');
    note = cleanLine_(nv, SH_FOLLOWUP_MAX);
    var pv = optStr_(p.personId);
    if (pv === null || pv.length > 100) return invalid_('Unknown person.', 'personId');
    personId = pv;
  }
  return withLock_(function () {
    var d = shLoad_(g.auth);
    var f = d.famById[p.familyId];
    if (!f) return fail_('not-found', SH_FAMILY_GONE);
    shEnsureWeek_(d);
    var c = shCareOf_(d, f);
    var me = d.me;
    var now = isoNow_();
    var holder = shWho_(d, c.elderId, c.elderName) || 'someone';
    var raw = c.raw || {};
    var patch = null;
    var withNote = false;
    var out = function () { return shBundle_(d); };

    if (p.op === 'claim') {
      if (c.status === 'claimed') return c.elderId === me ? out() : invalid_('Already claimed by ' + holder + '.', 'familyId');
      if (c.status === 'reached') return invalid_(holder + ' already reached out this round.', 'familyId');
      patch = { status: 'claimed', elderId: me, elderName: '', claimedAt: now };
    } else if (p.op === 'release') {
      if (!c.status) return out();
      if (c.status === 'reached') return invalid_('They were already reached. Use “Undo reached” first.', 'familyId');
      if (c.elderId !== me) return fail_('forbidden', 'Only ' + holder + ' can release this family.');
      patch = { status: '', elderId: '', elderName: '' };
    } else if (p.op === 'reached') {
      if (c.status === 'reached') return out();
      if (!c.status) return invalid_('Tap “I’ll reach out” first.', 'familyId');
      if (c.elderId !== me) return fail_('forbidden', 'Only ' + holder + ' can mark this family reached.');
      patch = { status: 'reached', prevReached: ymd_(raw.lastReached), elderId: me, elderName: '', lastReached: d.today,
        lastReachedById: me, lastReachedByName: '' };
    } else if (p.op === 'undo') {
      if (c.status !== 'reached') return out();
      patch = { status: 'claimed', lastReached: ymd_(raw.prevReached) };
    } else if (p.op === 'flag') {
      if (c.followup) return out();
      patch = { followup: true, followupNote: note, followupById: me, followupByName: '', followupAt: now };
      withNote = !!note;
    } else {
      if (!c.followup) return out();
      patch = { followup: false, followupNote: '', resolvedById: me, resolvedAt: now };
    }
    shAudit_(d, 'write', 'shepherding.care.' + p.op, f.id, withNote ? 'op=' + p.op + '; note=1' : 'op=' + p.op);
    shWriteCare_(d, f, c, patch);
    if (withNote) shNewNote_(d, f, personId, 'Follow-up: ' + note, 'followup', true);
    return out();
  });
}

/** shSaveNote {token, familyId, personId?, text (≤ 1000), toPC?} → the bundle. toPC queues it for Elder Notes in Planning Center. */
function shSaveNote_(p) {
  var g = requireSh_(p, 'notes');
  if (g.error) return g.error;
  if (!shIdOk_(p.familyId)) return invalid_('Unknown family.', 'familyId');
  var text = typeof p.text === 'string' ? cleanText_(p.text, SH_NOTE_MAX) : '';
  if (!text) return invalid_('Write the note first.', 'text');
  var personId = optStr_(p.personId);
  if (personId === null || personId.length > 100) return invalid_('Unknown person.', 'personId');
  if (p.toPC !== undefined && typeof p.toPC !== 'boolean') return invalid_('toPC must be true or false.', 'toPC');
  return withLock_(function () {
    var d = shLoad_(g.auth);
    var f = d.famById[p.familyId];
    if (!f) return fail_('not-found', SH_FAMILY_GONE);
    shAudit_(d, 'write', 'shepherding.note.add', f.id, 'toPC=' + (p.toPC === true ? '1' : '0'));
    shNewNote_(d, f, personId, text, 'note', p.toPC === true);
    return shBundle_(d);
  });
}

/** shSavePrayer {token, familyId, personId?, text (≤ 1000)} → the bundle. Queued for the prayer team's form in Planning Center. */
function shSavePrayer_(p) {
  var g = requireSh_(p, 'prayer');
  if (g.error) return g.error;
  if (!shIdOk_(p.familyId)) return invalid_('Unknown family.', 'familyId');
  var text = typeof p.text === 'string' ? cleanText_(p.text, SH_PRAYER_MAX) : '';
  if (!text) return invalid_('Write the request first.', 'text');
  var personId = optStr_(p.personId);
  if (personId === null || personId.length > 100) return invalid_('Unknown person.', 'personId');
  return withLock_(function () {
    var d = shLoad_(g.auth);
    var f = d.famById[p.familyId];
    if (!f) return fail_('not-found', SH_FAMILY_GONE);
    shAudit_(d, 'write', 'shepherding.prayer.add', f.id, '');
    var person = shPickPerson_(d, f, personId, true);
    var now = isoNow_();
    shAppend_(d, 'ShPrayer', { id: Utilities.getUuid(), familyId: f.id, personId: person ? person.id : '', text: text, byId: d.me,
      byName: '', status: 'queued', externalId: '', demo: bool_(f.demo), createdAt: now, updatedAt: now, deletedAt: '' });
    return shBundle_(d);
  });
}

/** shSetInvite {token, candidateId, status ("" | invited | coming | notnow)} → the bundle. Shepherding's own Journey Class tab. */
function shSetInvite_(p) {
  var g = requireSh_(p, 'invites');
  if (g.error) return g.error;
  if (!shIdOk_(p.candidateId)) return invalid_('Unknown person.', 'candidateId');
  if (typeof p.status !== 'string' || (p.status && SH_INVITE_STATUSES.indexOf(p.status) === -1)) {
    return invalid_('Status must be invited, coming, notnow or blank.', 'status');
  }
  return withLock_(function () {
    var d = shLoad_(g.auth);
    var cand = findById_(shRows_(d, 'ShCandidates'), p.candidateId);
    if (!cand) return fail_('not-found', 'That person was not found. They may have been removed.');
    var row = null;
    d.t.ShInvites.rows.forEach(function (r) { if (shIn_('ShInvites', r) && r.candidateId === cand.id) row = r; });
    var prev = row ? status_(row.status) : '';
    if (SH_INVITE_STATUSES.indexOf(prev) === -1) prev = '';
    if (prev === p.status) return shBundle_(d);
    shAudit_(d, 'write', 'shepherding.invite', cand.id, 'status=' + (p.status || 'none'));
    var now = isoNow_();
    if (row) {
      updateRow_(d.t.ShInvites, row, { status: p.status, byId: d.me, byName: '', updatedAt: now });
    } else {
      shAppend_(d, 'ShInvites', { id: Utilities.getUuid(), candidateId: cand.id, status: p.status, byId: d.me, byName: '',
        demo: bool_(cand.demo), updatedAt: now });
    }
    return shBundle_(d);
  });
}

/* ---- setup, demo seed and purge (run from the Apps Script editor) ---- */

/** Run ONCE from the editor (Run › setupShepherding). Creates the 10 Shepherding tabs. Safe to run again. */
function setupShepherding() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) throw new Error('setupShepherding: the hub is busy, try again in a minute.');
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    SH_TABS.forEach(function (name) {
      var existed = !!ss.getSheetByName(name);
      setupTab_(ss, name);
      ensuredTabs_[name] = true;
      console.log('setupShepherding: ' + name + (existed ? ' was already there (rows left as they are).' : ' created.'));
    });
    console.log('setupShepherding: done. Next: run seedShepherdingDemo to see the area with made-up families.');
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
  return 'ok';
}

function shPad2_(n) {
  return ('0' + n).slice(-2);
}

/**
 * Run from the editor (Run › seedShepherdingDemo): 27 MADE-UP families ("Demo Family 01" …, "Demo Adult 01A", 555-01xx
 * numbers, example.org emails), last week's list with some reached / claimed / flagged families, recent prayer requests,
 * notes, prayer requests and 6 "Demo Attender" Journey Class people. Every row is demo = TRUE and the page shows a
 * "Demo data" banner. Refuses if demo rows already exist (run purgeShepherdingDemo first) or if real families exist.
 * No real person is attached to demo data: demo claims use stored demo names ("Demo Elder One").
 */
function seedShepherdingDemo() {
  if (!ensureShTabs_()) throw new Error('seedShepherdingDemo: the hub is busy, try again in a minute.');
  var r = withLock_(function () { return seedShepherdingDemo_(); });
  if (!r.ok) throw new Error('seedShepherdingDemo: ' + (r.message || r.error));
  console.log('seedShepherdingDemo: added ' + r.families + ' families, ' + r.people + ' people, ' + r.candidates +
    ' Journey Class people and a few notes, prayer requests and care marks. All made up.');
  return r;
}

function seedShepherdingDemo_() {
  var d = { t: {}, today: todayIn_(hubTimezone_()), cfg: shConfig_() };
  SH_DATA_TABS.forEach(function (n) { d.t[n] = readTable_(n); });
  if (shAnyDemo_(d)) return fail_('validation-error', 'demo rows already exist. Run purgeShepherdingDemo first.');
  var real = d.t.ShFamilies.rows.some(function (r) {
    return r.id && !r.deletedAt && !bool_(r.demo) && shDemoInScope_('ShFamilies', r);
  });
  if (real) return fail_('validation-error', 'real families exist. Demo data is only for trying the app before real use.');
  var now = isoNow_();
  var today = d.today;
  var groups = d.cfg.groups;
  var N = 27;
  // "Needs attention" needs history: four demo families (SH_DEMO_OLD) look added 60 days ago, past the 6-week grace window;
  // the rest are new. Still clearly fake (Demo Family NN); only timestamps are backdated.
  var SH_DEMO_OLD = [2, 3, 10, 16];
  var oldAt = new Date(nowMs_() - 60 * DAY_MS).toISOString();
  var fams = [], ppl = [];
  for (var i = 0; i < N; i++) {
    var num = shPad2_(i + 1);
    var famId = Utilities.getUuid();
    var adultA = Utilities.getUuid();
    fams.push({ id: famId, name: 'Demo Family ' + num, group: Math.floor(i * groups / N), order: i, primaryPersonId: adultA,
      source: 'demo', externalId: '', demo: true, createdAt: SH_DEMO_OLD.indexOf(i) !== -1 ? oldAt : now, updatedAt: now, deletedAt: '' });
    var base = { familyId: famId, source: 'demo', externalId: '', demo: true, createdAt: now, updatedAt: now, deletedAt: '' };
    var mk = function (id, name, child, phone, email, order) {
      var o = { id: id, name: name, isChild: child, phone: phone, email: email, order: order };
      Object.keys(base).forEach(function (k) { o[k] = base[k]; });
      return o;
    };
    ppl.push(mk(adultA, 'Demo Adult ' + num + 'A', false, '555-01' + shPad2_(i), 'demo.adult' + num + 'a@example.org', 0));
    var order = 1;
    if (i % 2 === 0) ppl.push(mk(Utilities.getUuid(), 'Demo Adult ' + num + 'B', false, i % 4 === 0 ? '' : '555-01' + shPad2_(i + 50),
      i % 3 === 0 ? '' : 'demo.adult' + num + 'b@example.org', order++));
    var kids = i % 3 === 0 ? 2 : i % 3 === 1 ? 1 : 0;
    for (var k = 0; k < kids; k++) ppl.push(mk(Utilities.getUuid(), 'Demo Child ' + num + String.fromCharCode(67 + k), true, '', '', order++));
  }
  var adultOf = function (idx) { return ppl.filter(function (x) { return x.familyId === fams[idx].id && !x.isChild; })[0]; };
  var prevKey = addDaysYmd_(shSunday_(today), -7);
  // Last week's list: the first ten families. Some were reached / claimed, so this week shows the carry-over at work.
  var prevList = fams.slice(0, 10).map(function (f) { return f.id; });
  var care = [];
  var mkCare = function (idx, o) {
    var row = { id: Utilities.getUuid(), familyId: fams[idx].id, cycleKey: prevKey, status: '', elderId: '', elderName: '', claimedAt: '',
      lastReached: '', prevReached: '', lastReachedById: '', lastReachedByName: '', followup: false, followupNote: '',
      followupById: '', followupByName: '', followupAt: '', resolvedById: '', resolvedAt: '', demo: true, createdAt: now,
      updatedAt: now, updatedById: '' };
    Object.keys(o).forEach(function (kk) { row[kk] = o[kk]; });
    care.push(row);
  };
  mkCare(0, { status: 'reached', elderName: 'Demo Elder One', claimedAt: now, lastReached: addDaysYmd_(prevKey, 2), lastReachedByName: 'Demo Elder One' });
  mkCare(1, { status: 'reached', elderName: 'Demo Elder Two', claimedAt: now, lastReached: addDaysYmd_(prevKey, 3), lastReachedByName: 'Demo Elder Two' });
  var backdate = function (n) { return new Date(nowMs_() - n * DAY_MS).toISOString(); };
  mkCare(2, { status: 'claimed', elderName: 'Demo Elder Two', claimedAt: backdate(18) });   // flagged: never contacted + claimed 18 days
  mkCare(3, { followup: true, followupNote: 'Demo: call back about a made-up errand', followupByName: 'Demo Elder One', followupAt: backdate(20) });   // flagged: follow-up open 20 days
  mkCare(16, { lastReached: addDaysYmd_(today, -50), lastReachedByName: 'Demo Elder One' });   // flagged: no contact in 50 days
  mkCare(7, { status: 'claimed', elderName: 'Demo Elder One', claimedAt: now });
  mkCare(14, { lastReached: addDaysYmd_(today, -40), lastReachedByName: 'Demo Elder Two' });
  var weeks = [{ id: Utilities.getUuid(), weekKey: prevKey, familyIds: prevList.join(','), carriedIds: '', demo: true, createdAt: now }];

  var daysAgo = function (n) { return addDaysYmd_(today, -n); };
  var recent = [
    { fam: 5, name: 'Demo Adult 06A', date: daysAgo(5), text: 'Demo request: a made-up prayer need, only here to show the screen.' },
    { fam: 12, name: 'Demo Adult 13A', date: daysAgo(3), text: 'Demo request: another made-up need.' },
    { fam: 12, name: 'Demo Adult 13B', date: daysAgo(20), text: 'Demo request: an older made-up need.' },
    { fam: 8, name: 'Demo Adult 09A', date: daysAgo(45), text: 'Demo request: too old to show on the card.' }
  ].map(function (x) {
    return { id: Utilities.getUuid(), familyId: fams[x.fam].id, name: x.name, date: x.date, text: x.text, externalId: '', demo: true,
      createdAt: now, deletedAt: '' };
  });
  var notes = [
    { fam: 4, text: 'Demo note: talked after church about a made-up job change.', kind: 'note', toPC: true, status: 'sent', ago: 6 },
    { fam: 4, text: 'Demo note: dashboard-only reminder, nothing real.', kind: 'note', toPC: false, status: 'dashboard', ago: 2 },
    { fam: 3, text: 'Follow-up: Demo: call back about a made-up errand', kind: 'followup', toPC: true, status: 'queued', ago: 1 }
  ].map(function (x) {
    var at = new Date(nowMs_() - x.ago * DAY_MS).toISOString();
    return { id: Utilities.getUuid(), familyId: fams[x.fam].id, personId: adultOf(x.fam).id, text: x.text, kind: x.kind, byId: '',
      byName: 'Demo Elder One', toPC: x.toPC, status: x.status, externalId: '', demo: true, createdAt: at, updatedAt: at, deletedAt: '' };
  });
  var prayers = [
    { fam: 6, text: 'Demo prayer: a made-up request for the prayer team.', status: 'queued', ago: 1 },
    { fam: 9, text: 'Demo prayer: an older made-up request, already passed on.', status: 'sent', ago: 8 }
  ].map(function (x) {
    var at = new Date(nowMs_() - x.ago * DAY_MS).toISOString();
    return { id: Utilities.getUuid(), familyId: fams[x.fam].id, personId: adultOf(x.fam).id, text: x.text, byId: '',
      byName: 'Demo Elder Two', status: x.status, externalId: '', demo: true, createdAt: at, updatedAt: at, deletedAt: '' };
  });
  var cands = [];
  var invites = [];
  var words = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'];
  for (var c = 0; c < words.length; c++) {
    var cid = Utilities.getUuid();
    cands.push({ id: cid, name: 'Demo Attender ' + words[c], since: daysAgo(200 + c * 95), household: c % 2 ? '' : 'Demo Household ' + (c + 1),
      phone: c === 2 ? '' : '555-01' + shPad2_(80 + c), email: c === 3 ? '' : 'demo.attender' + (c + 1) + '@example.org',
      externalId: '', source: 'demo', demo: true, createdAt: c === 0 ? backdate(45) : now, updatedAt: now, deletedAt: '' });   // c 0: not invited 45 days (flagged)
    if (c === 1 || c === 4) {
      invites.push({ id: Utilities.getUuid(), candidateId: cid, status: c === 1 ? 'invited' : 'coming', byId: '',
        byName: c === 1 ? 'Demo Elder Two' : 'Demo Elder One', demo: true, updatedAt: backdate(c === 1 ? 35 : 4) });   // c 1: invited 35 days (flagged)
    }
  }
  appendRows_('ShFamilies', fams);
  appendRows_('ShPeople', ppl);
  appendRows_('ShCare', care);
  appendRows_('ShWeeks', weeks);
  appendRows_('ShRecentPrayer', recent);
  appendRows_('ShNotes', notes);
  appendRows_('ShPrayer', prayers);
  appendRows_('ShCandidates', cands);
  appendRows_('ShInvites', invites);
  SpreadsheetApp.flush(); // bulk writes must be readable by the next read, even in runTests where flush_ is a no-op
  return { ok: true, families: fams.length, people: ppl.length, candidates: cands.length, care: care.length, weekKey: prevKey,
    notes: notes.length, prayers: prayers.length, recent: recent.length, invites: invites.length, weeks: weeks.length };
}

/**
 * Run from the editor (Run › purgeShepherdingDemo). Deletes every Shepherding row marked demo = TRUE (and nothing else;
 * ShAudit is never touched). Notes, prayer requests, marks and invitations an elder added to a demo family or a demo
 * person while trying the app carry demo = TRUE too, so they go with it.
 */
function purgeShepherdingDemo() {
  if (!ensureShTabs_()) throw new Error('purgeShepherdingDemo: the hub is busy, try again in a minute.');
  var r = withLock_(function () { return purgeShepherdingDemo_(); });
  if (!r.ok) throw new Error('purgeShepherdingDemo: ' + (r.message || r.error));
  console.log('purgeShepherdingDemo: removed ' + r.removed + ' demo rows.');
  return r;
}

function purgeShepherdingDemo_() {
  var removed = 0;
  SH_DATA_TABS.forEach(function (name) {
    removed += deleteWhere_(name, function (r) { return !!r.id && bool_(r.demo) && shDemoInScope_(name, r); });
  });
  return { ok: true, removed: removed };
}

/* ---- Planning Center (built, OFF by default) ---- */

/**
 * Script Properties (all unset by default, so nothing flows):
 *   SHEPHERDING_PC_SYNC_ENABLED     "true" turns the roster sync on (anything else = off).
 *   SHEPHERDING_PC_PUSH_ENABLED     "true" turns the Elder Notes / Prayer Request push-back on (anything else = off).
 *   SHEPHERDING_PC_NOTE_CATEGORY_ID the Planning Center People note category id for "Elder Notes" (digits).
 *   SHEPHERDING_PC_PRAYER_CATEGORY_ID the note category id prayer requests are filed under (digits; see the handoff).
 *   SHEPHERDING_PC_MEMBER_VALUES    optional: comma list of People "membership" values that count as members (default Member).
 * Credentials are the existing PC_APP_ID / PC_SECRET. TEST_MODE: TEST_SH_PC (null = everything off).
 */
function shPcSettings_() {
  if (TEST_MODE) {
    var t = TEST_SH_PC || {};
    return { sync: !!t.sync, push: !!t.push, noteCategoryId: t.noteCategoryId || '', prayerCategoryId: t.prayerCategoryId || '',
      memberValues: t.memberValues || ['member'] };
  }
  var props = PropertiesService.getScriptProperties();
  var members = String(props.getProperty('SHEPHERDING_PC_MEMBER_VALUES') || 'Member').split(',')
    .map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);
  return { sync: jcFlagOn_(props.getProperty('SHEPHERDING_PC_SYNC_ENABLED')),
    push: jcFlagOn_(props.getProperty('SHEPHERDING_PC_PUSH_ENABLED')),
    noteCategoryId: String(props.getProperty('SHEPHERDING_PC_NOTE_CATEGORY_ID') || '').trim(),
    prayerCategoryId: String(props.getProperty('SHEPHERDING_PC_PRAYER_CATEGORY_ID') || '').trim(), memberValues: members };
}

/** Synced rows a run may touch: live runs ignore __test__ rows; runTests touches only __test__ rows. */
function shPcRowInScope_(r) {
  var isTestRow = String(r.externalId || '').replace(/^'/, '').indexOf(TEST_PREFIX) === 0;
  return TEST_MODE ? isTestRow : !isTestRow;
}

/**
 * Run from the editor once the final subdomain decision is made (see docs/shepherding-handoff.md), or from the trigger
 * setupShepherdingPcSync creates. Does NOTHING (no Planning Center call) unless SHEPHERDING_PC_SYNC_ENABLED is "true"
 * and PC_APP_ID / PC_SECRET are set, and refuses while demo rows exist. Then it copies the member households (families,
 * their people, who is a child) and the Journey Class tab's regular attenders. Logs counts only.
 */
function syncShepherdingPlanningCenter() {
  var r = syncShepherdingPlanningCenter_();
  console.log('syncShepherdingPlanningCenter: ' + JSON.stringify(r));
  return r;
}

function syncShepherdingPlanningCenter_() {
  var s = shPcSettings_();
  if (!s.sync) return { ok: true, skipped: 'disabled (Script Property SHEPHERDING_PC_SYNC_ENABLED is not "true")' };
  var creds = pcCredentials_();
  if (!creds) return { ok: true, skipped: 'PC_APP_ID / PC_SECRET not set' };
  if (!ensureShTabs_()) return busy_();
  // Demo and real families never mix: refuse before any Planning Center call while demo rows exist.
  var probe = { t: {} };
  SH_DATA_TABS.forEach(function (n) { probe.t[n] = readTable_(n); });
  if (shAnyDemo_(probe)) return { ok: true, skipped: 'demo rows exist. Run purgeShepherdingDemo first.' };
  var tz = hubTimezone_();
  var today = todayIn_(tz);
  var cfg = shConfig_();
  var q = function (k, v) { return encodeURIComponent(k) + '=' + encodeURIComponent(v); };
  var cutoff = addDaysYmd_(today, -Math.round(SH_PC_MIN_MONTHS * 30.5));
  // Fetch every page first (any error throws before a Sheet write).
  var res = jcFetchAll_(SH_PC_PEOPLE_BASE + '/people?' + [q('where[status]', 'active'), q('include', 'emails,phone_numbers,households'),
    q('per_page', String(PC_PER_PAGE))].join('&'), creds);
  var households = {};
  (res.included || []).forEach(function (i) { if (i && i.type === 'Household' && i.id) households[String(i.id)] = i.attributes || {}; });
  var persons = [];
  res.data.forEach(function (x) {
    var a = x.attributes || {};
    if (!x.id || (x.type && x.type !== 'Person')) return;
    var refs = x.relationships && x.relationships.households && Array.isArray(x.relationships.households.data) ? x.relationships.households.data : [];
    var created = a.created_at ? Utilities.formatDate(new Date(String(a.created_at)), tz, 'yyyy-MM-dd') : '';
    persons.push({ id: String(x.id).slice(0, 100), name: jcPcName_(a), child: a.child === true,
      membership: String(a.membership == null ? '' : a.membership).trim().toLowerCase(), hid: refs.length ? String(refs[0].id) : '',
      email: jcPcIncluded_(x, res.included, 'emails', 'address'), phone: jcPcIncluded_(x, res.included, 'phone_numbers', 'number'),
      created: created });
  });
  var isMember = function (p) { return s.memberValues.indexOf(p.membership) !== -1; };
  var byH = {};
  persons.forEach(function (p) { if (p.hid) (byH[p.hid] = byH[p.hid] || []).push(p); });
  var fams = [];
  Object.keys(byH).forEach(function (hid) {
    var members = byH[hid];
    if (!members.some(function (m) { return !m.child && isMember(m); })) return;
    var h = households[hid] || {};
    var adults = members.filter(function (m) { return !m.child; }), kids = members.filter(function (m) { return m.child; });
    var ordered = adults.concat(kids);
    var primary = ordered.filter(function (m) { return String(h.primary_contact_id || '') === m.id; })[0] || ordered[0];
    fams.push({ ext: hid.slice(0, 100), name: cleanLine_(String(h.name || ''), SH_NAME_MAX) || primary.name, people: ordered, primaryExt: primary.id });
  });
  fams.sort(function (a, b) {
    var x = a.name.toLowerCase(), y = b.name.toLowerCase();
    return x < y ? -1 : x > y ? 1 : (a.ext < b.ext ? -1 : a.ext > b.ext ? 1 : 0);
  });
  fams.forEach(function (f, i) { f.order = i; f.group = Math.floor(i * cfg.groups / fams.length); });
  var cands = {};
  persons.forEach(function (p) {
    if (p.child || isMember(p) || (p.created && p.created > cutoff)) return;
    var h = p.hid ? households[p.hid] : null;
    cands[p.id] = { name: p.name, since: p.created, household: h ? cleanLine_(String(h.name || ''), SH_NAME_MAX) : '', phone: p.phone, email: p.email };
  });
  return withLock_(function () { return shPcUpsert_(fams, cands); });
}

/** Sets only the fields that differ (every value through updateRow_ → safeCell_). Returns true if a write happened. */
function shPatchIfChanged_(table, row, want) {
  var patch = {};
  Object.keys(want).forEach(function (k) { if (!sameCell_(row[k], want[k])) patch[k] = want[k]; });
  if (!Object.keys(patch).length) return false;
  patch.updatedAt = isoNow_();
  updateRow_(table, row, patch);
  return true;
}

function shPcUpsert_(fams, cands) {
  var d = { t: {} };
  SH_DATA_TABS.forEach(function (n) { d.t[n] = readTable_(n); });
  if (shAnyDemo_(d)) return { ok: true, skipped: 'demo rows exist. Run purgeShepherdingDemo first.' };
  var now = isoNow_();
  var famByExt = {};
  d.t.ShFamilies.rows.forEach(function (r) {
    if (r.id && r.source === PC_SOURCE && shPcRowInScope_(r)) famByExt[String(r.externalId).replace(/^'/, '')] = r;
  });
  var existing = Object.keys(famByExt).filter(function (e) { return !famByExt[e].deletedAt; }).length;
  if (existing > 0 && (fams.length === 0 || (existing >= 10 && fams.length * 2 < existing))) {
    return { ok: true, skipped: 'Planning Center returned ' + fams.length + ' families against ' + existing +
      ' already here; not removing anyone. Check the member filter, then run again.' };
  }
  var counts = { ok: true, families: { inserted: 0, updated: 0, removed: 0 }, people: { inserted: 0, updated: 0, removed: 0 },
    candidates: { inserted: 0, updated: 0, removed: 0 } };
  var pplByFam = {};
  d.t.ShPeople.rows.forEach(function (r) { if (r.id && r.source === PC_SOURCE && shPcRowInScope_(r)) (pplByFam[r.familyId] = pplByFam[r.familyId] || []).push(r); });
  var newFams = [], newPpl = [];
  var seenFam = {};
  fams.forEach(function (f) {
    var row = famByExt[f.ext];
    var famId = row ? row.id : Utilities.getUuid();
    seenFam[f.ext] = true;
    var existingPeople = {};
    (pplByFam[famId] || []).forEach(function (r) { existingPeople[String(r.externalId).replace(/^'/, '')] = r; });
    var seenPerson = {};
    var idOfExt = {};
    f.people.forEach(function (m, idx) {
      var pr = existingPeople[m.id];
      seenPerson[m.id] = true;
      if (!pr) {
        var pid = Utilities.getUuid();
        idOfExt[m.id] = pid;
        newPpl.push({ id: pid, familyId: famId, name: m.name, isChild: m.child, phone: m.phone, email: m.email, order: idx,
          source: PC_SOURCE, externalId: m.id, demo: false, createdAt: now, updatedAt: now, deletedAt: '' });
        counts.people.inserted++;
        return;
      }
      idOfExt[m.id] = pr.id;
      var want = { name: m.name, isChild: m.child, phone: m.phone, email: m.email, order: idx };
      if (pr.deletedAt) want.deletedAt = '';
      if (shPatchIfChanged_(d.t.ShPeople, pr, want)) counts.people.updated++;
    });
    Object.keys(existingPeople).forEach(function (ext) {
      var pr = existingPeople[ext];
      if (seenPerson[ext] || pr.deletedAt) return;
      updateRow_(d.t.ShPeople, pr, { deletedAt: now, updatedAt: now });
      counts.people.removed++;
    });
    var primaryId = idOfExt[f.primaryExt] || '';
    if (!row) {
      newFams.push({ id: famId, name: f.name, group: f.group, order: f.order, primaryPersonId: primaryId, source: PC_SOURCE,
        externalId: f.ext, demo: false, createdAt: now, updatedAt: now, deletedAt: '' });
      counts.families.inserted++;
    } else {
      var wantF = { name: f.name, group: f.group, order: f.order, primaryPersonId: primaryId };
      if (row.deletedAt) wantF.deletedAt = '';
      if (shPatchIfChanged_(d.t.ShFamilies, row, wantF)) counts.families.updated++;
    }
  });
  Object.keys(famByExt).forEach(function (ext) {
    var row = famByExt[ext];
    if (seenFam[ext] || row.deletedAt) return;
    updateRow_(d.t.ShFamilies, row, { deletedAt: now, updatedAt: now });
    counts.families.removed++;
  });
  appendRows_('ShFamilies', newFams);
  appendRows_('ShPeople', newPpl);

  // Journey Class tab: regular attenders. Nobody with an invitation marker is ever removed.
  var invited = {};
  d.t.ShInvites.rows.forEach(function (r) { if (r.id && SH_INVITE_STATUSES.indexOf(status_(r.status)) !== -1) invited[r.candidateId] = true; });
  var candByExt = {};
  d.t.ShCandidates.rows.forEach(function (r) {
    if (r.id && r.source === PC_SOURCE && shPcRowInScope_(r)) candByExt[String(r.externalId).replace(/^'/, '')] = r;
  });
  var newCands = [];
  Object.keys(cands).forEach(function (ext) {
    var m = cands[ext], row = candByExt[ext];
    if (!row) {
      newCands.push({ id: Utilities.getUuid(), name: m.name, since: m.since, household: m.household, phone: m.phone, email: m.email,
        externalId: ext, source: PC_SOURCE, demo: false, createdAt: now, updatedAt: now, deletedAt: '' });
      counts.candidates.inserted++;
      return;
    }
    var want = { name: m.name, since: m.since, household: m.household, phone: m.phone, email: m.email };
    if (row.deletedAt) want.deletedAt = '';
    if (shPatchIfChanged_(d.t.ShCandidates, row, want)) counts.candidates.updated++;
  });
  Object.keys(candByExt).forEach(function (ext) {
    var row = candByExt[ext];
    if (cands[ext] || row.deletedAt || invited[row.id]) return;
    updateRow_(d.t.ShCandidates, row, { deletedAt: now, updatedAt: now });
    counts.candidates.removed++;
  });
  appendRows_('ShCandidates', newCands);
  return counts;
}

/** POST a JSON body to Planning Center. Same host guard as fetchJson_. TEST_MODE: records the call, never the network. */
function postJson_(url, creds, body) {
  if (String(url).indexOf('https://api.planningcenteronline.com/') !== 0) {
    throw new Error('refusing to send Planning Center credentials to another host.');
  }
  if (TEST_MODE) {
    TEST_PC_POSTS.push({ url: url, body: body });
    if (TEST_PC_POST_FAIL) throw new Error('Planning Center answered HTTP 500.');
    return { data: { id: 'test-pc-note-' + TEST_PC_POSTS.length } };
  }
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(body),
    headers: {
      Authorization: 'Basic ' + Utilities.base64Encode(creds.appId + ':' + creds.secret),
      Accept: 'application/json'
    },
    muteHttpExceptions: true,
    followRedirects: false
  });
  var code = res.getResponseCode();
  if (code !== 200 && code !== 201) {
    throw new Error('Planning Center answered HTTP ' + code +
      (code === 401 || code === 403 ? ' (check PC_APP_ID / PC_SECRET in Script properties).' : '.'));
  }
  return JSON.parse(res.getContentText());
}

/**
 * Run from the editor, or from the trigger setupShepherdingPcSync creates. Does NOTHING (no Planning Center call) unless
 * SHEPHERDING_PC_PUSH_ENABLED is "true" and PC_APP_ID / PC_SECRET are set. Then it sends queued rows to Planning Center
 * (at most SH_PUSH_BATCH per run), oldest first: notes ticked "Save to Elder Notes" and follow-up notes → a People note in
 * the Elder Notes category; prayer requests → a People note in the prayer category. Demo rows and people without a
 * Planning Center id are never sent and stay queued. Sent rows become status "sent"; a failure stops the run and leaves
 * the rest queued. Logs counts only.
 */
function pushShepherdingToPlanningCenter() {
  var r = pushShepherdingToPlanningCenter_();
  console.log('pushShepherdingToPlanningCenter: ' + JSON.stringify(r));
  return r;
}

function pushShepherdingToPlanningCenter_() {
  var s = shPcSettings_();
  if (!s.push) return { ok: true, skipped: 'disabled (Script Property SHEPHERDING_PC_PUSH_ENABLED is not "true")' };
  var creds = pcCredentials_();
  if (!creds) return { ok: true, skipped: 'PC_APP_ID / PC_SECRET not set' };
  if (!ensureShTabs_()) return busy_();
  return withLock_(function () { return shPcPush_(s, creds); });
}

function shPcPush_(s, creds) {
  var t = {};
  ['ShPeople', 'ShNotes', 'ShPrayer'].forEach(function (n) { t[n] = readTable_(n); });
  var pplById = indexById_(t.ShPeople.rows.filter(function (r) { return r.id; }));
  var out = { ok: true, notes: { sent: 0, skipped: 0 }, prayers: { sent: 0, skipped: 0 }, stopped: '' };
  var budget = SH_PUSH_BATCH;
  var idOk = function (v) { return /^\d{1,20}$/.test(String(v || '')); };
  var jobs = [
    { tab: 'ShNotes', bucket: out.notes, cat: s.noteCategoryId, text: function (r) { return unq_(r.text); },
      want: function (r) { return bool_(r.toPC); } },
    { tab: 'ShPrayer', bucket: out.prayers, cat: s.prayerCategoryId, text: function (r) { return 'Prayer request: ' + unq_(r.text); },
      want: function () { return true; } }
  ];
  for (var j = 0; j < jobs.length && !out.stopped; j++) {
    var job = jobs[j];
    var rows = t[job.tab].rows.filter(function (r) {
      return r.id && !r.deletedAt && status_(r.status) === 'queued' && !bool_(r.demo) && shDemoInScope_(job.tab, r) && job.want(r);
    }).sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); });
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var person = pplById[r.personId];
      var ext = person && !bool_(person.demo) ? String(person.externalId || '').replace(/^'/, '') : '';
      if (!idOk(job.cat) || !ext || !/^[A-Za-z0-9_-]{1,100}$/.test(ext)) { job.bucket.skipped++; continue; }
      if (budget <= 0) return out;
      budget--;
      try {
        var res = postJson_(SH_PC_PEOPLE_BASE + '/people/' + encodeURIComponent(ext) + '/notes', creds,
          { data: { type: 'Note', attributes: { note: job.text(r), note_category_id: Number(job.cat) } } });
        var newId = res && res.data && res.data.id ? String(res.data.id).slice(0, 100) : '';
        updateRow_(t[job.tab], r, { status: 'sent', externalId: newId, updatedAt: isoNow_() });
        job.bucket.sent++;
      } catch (e) {
        out.stopped = String(e && e.message ? e.message : e).slice(0, 200);
        break;
      }
    }
  }
  return out;
}

/**
 * Optional, after the final subdomain decision: creates the daily triggers (roster sync about 3 am, push-back about 6 am,
 * so a note typed today reaches Planning Center "tomorrow morning" as the page says). Only the ones whose switch is on;
 * refuses while both are off, so no trigger exists until Cristian turns the feature on.
 */
function setupShepherdingPcSync() {
  var s = shPcSettings_();
  if (!pcCredentials_() || (!s.sync && !s.push)) {
    console.log('setupShepherdingPcSync: NOT set up. Set SHEPHERDING_PC_SYNC_ENABLED and/or SHEPHERDING_PC_PUSH_ENABLED = true (and PC_APP_ID / PC_SECRET) first.');
    return 'not configured';
  }
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var fn = t.getHandlerFunction();
    if (fn === 'syncShepherdingPlanningCenter' || fn === 'pushShepherdingToPlanningCenter') ScriptApp.deleteTrigger(t);
  });
  if (s.sync) ScriptApp.newTrigger('syncShepherdingPlanningCenter').timeBased().everyDays(1).atHour(3).create();
  if (s.push) ScriptApp.newTrigger('pushShepherdingToPlanningCenter').timeBased().everyDays(1).atHour(6).create();
  console.log('setupShepherdingPcSync: daily triggers created for ' + [s.sync ? 'the roster sync' : '', s.push ? 'the push-back' : ''].filter(Boolean).join(' and ') + '.');
  return 'ok';
}

/* ------------------------------------------------------------------ */
/* Preaching Calendar (Dec 19, 2026; docs/preaching-calendar-handoff.md) */
/*  - Elders only (PREACHING_AREA_ROLES). Read-only in the app: there is */
/*    no save action; the owner keeps editing his Google Sheet.          */
/*  - syncPreachingCalendar copies the "Preaching_Calendar" sheet's year */
/*    tabs (2026, 2027 …; A Date, B Passage, C Series, D Preacher, E     */
/*    Notes) into the PreachingCalendar tab, source "preaching_sheet",   */
/*    the same pattern as the Planning Center calendar feed.             */
/*  - The sheet id lives ONLY in the Script Property PREACHING_SHEET_ID. */
/*    Unset = the sync does nothing (one log line, no error).            */
/*  - SCOPE: opening another spreadsheet (SpreadsheetApp.openById) is    */
/*    refused under spreadsheets.currentonly. This code does not touch   */
/*    appsscript.json. Until the owner decides (handoff, "The scope      */
/*    decision"), a set id fails with a clear message and changes        */
/*    nothing. PREACHING_SHEET_ID = "local" reads year tabs copied into  */
/*    THIS spreadsheet instead, which needs no wider scope.              */
/*  - Blank passage stays blank (never inferred). Title = what the sheet */
/*    gives: Series (C) and Notes (E) are passed through as they are.   */
/* ------------------------------------------------------------------ */

var PREACHING_AREA_ROLES = ['elder'];          // open the area (same as AREAS)
var PREACHING_FORBIDDEN = 'The preaching calendar is for elders.';
var PREACHING_SOURCE = 'preaching_sheet';      // PreachingCalendar.source for every synced row
var PREACHING_SHEET_PROP = 'PREACHING_SHEET_ID';
var PREACHING_LAST_SYNC_PROP = 'PREACHING_LAST_SYNC';
var PREACHING_LOCAL = 'local';                 // PREACHING_SHEET_ID value: read year tabs inside this spreadsheet
var PREACHING_FIELDS = ['date', 'passage', 'series', 'preacher', 'notes'];
var PREACHING_MAX = { passage: 200, series: 200, preacher: 120, notes: 500 };
var PREACHING_ADVENT_RE = /^vintage christmas\s*:/i;   // the Advent quirk: B = "Vintage Christmas: …", C = the Scripture
var PREACHING_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** A real calendar day as YYYY-MM-DD, or '' (rejects Feb 30 and the like). */
function preachingYmd_(y, m, d) {
  if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return '';
  var dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
  return dt.toISOString().slice(0, 10);
}

/**
 * Column A → YYYY-MM-DD, or '' if it is not a date. A real Date cell is read in the SOURCE spreadsheet's timezone (tz).
 * Text forms: 2026-12-20, 12/20/2026, 12/20/26, 12/20, Dec 20, Dec 20, 2026, December 20th 2026, "Sun, Dec 20" (a leading
 * weekday is ignored). Forms without a year use the tab's year (tabYear, or '' if the tab is not year-named).
 */
function parsePreachingDate_(v, tabYear, tz) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  var s = String(v == null ? '' : v).trim().replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i, '');
  if (!s) return '';
  var yr = function (t) { return t ? (t.length === 2 ? 2000 + Number(t) : Number(t)) : (tabYear ? Number(tabYear) : 0); };
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/.exec(s);
  if (m) return preachingYmd_(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?$/.exec(s);
  if (m) return preachingYmd_(yr(m[3]), Number(m[1]), Number(m[2]));
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/.exec(s);
  if (m && PREACHING_MONTHS[m[1].slice(0, 3).toLowerCase()]) {
    return preachingYmd_(yr(m[3]), PREACHING_MONTHS[m[1].slice(0, 3).toLowerCase()], Number(m[2]));
  }
  return '';
}

/**
 * One sheet row [A Date, B Passage, C Series, D Preacher, E Notes] → {date, passage, series, preacher, notes}, or null when
 * the date is not a date. Nothing is inferred: a blank cell stays '' (a blank passage is shown as "not set yet", never
 * guessed). The Advent quirk: when B begins "Vintage Christmas:" the sheet has the series in B and the Scripture reference
 * in C, so they swap (series = B as written, passage = C; a blank C leaves the passage blank).
 */
function normalizePreachingRow_(raw, tabYear, tz) {
  raw = raw || [];
  var date = parsePreachingDate_(raw[0], tabYear, tz);
  if (!date) return null;
  var text = function (v) { return v instanceof Date ? '' : String(v == null ? '' : v); };
  var b = cleanLine_(text(raw[1]), PREACHING_MAX.passage);
  var c = cleanLine_(text(raw[2]), PREACHING_MAX.series);
  var passage = b, series = c;
  if (PREACHING_ADVENT_RE.test(b)) { series = b; passage = c; }
  return { date: date, passage: passage, series: series,
    preacher: cleanLine_(text(raw[3]), PREACHING_MAX.preacher), notes: cleanLine_(text(raw[4]), PREACHING_MAX.notes) };
}

/**
 * One year tab's cell values → {rows, skipped}. Blank rows and the header row ("Date" in A) are ignored silently; a row
 * with something in it but no readable date is counted in skipped (never guessed at). Rows keep the sheet's order.
 */
function parsePreachingTab_(values, tabYear, tz) {
  var rows = [], skipped = 0;
  (values || []).forEach(function (raw) {
    raw = raw || [];
    var cells = [0, 1, 2, 3, 4].map(function (i) { return raw[i] instanceof Date ? '<date>' : String(raw[i] == null ? '' : raw[i]).trim(); });
    if (!cells.some(Boolean)) return;
    if (/^date$/i.test(cells[0])) return;
    var row = normalizePreachingRow_(raw, tabYear, tz);
    if (row) rows.push(row); else skipped++;
  });
  return { rows: rows, skipped: skipped };
}

/** The sheet id from Script Properties ('' = unset). */
function preachingSheetId_() {
  var v = TEST_MODE ? TEST_PREACHING_ID : PropertiesService.getScriptProperties().getProperty(PREACHING_SHEET_PROP);
  return String(v == null ? '' : v).trim();
}

/**
 * The ONE place the Preaching_Calendar spreadsheet is opened. Returns {tz, tabs: [{name, values}]} for the year tabs that
 * exist (years = e.g. [2026, 2027]). In TEST_MODE it serves TEST_PREACHING_SOURCE and opens nothing.
 * SpreadsheetApp.openById needs a wider scope than spreadsheets.currentonly; if the project still has the narrow scope,
 * Apps Script refuses and this throws the explanation below (nothing has been changed by then).
 */
function preachingReadSource_(id, years) {
  if (TEST_MODE) return TEST_PREACHING_SOURCE || { tz: hubTimezone_(), tabs: [] };
  var ss;
  try {
    ss = id === PREACHING_LOCAL ? SpreadsheetApp.getActiveSpreadsheet() : SpreadsheetApp.openById(id);
  } catch (err) {
    throw new Error('Could not open the Preaching_Calendar sheet (' + (err && err.message ? err.message : err) + '). If this ' +
      'mentions permission or authorization, the script is still on the narrow spreadsheets.currentonly scope that cannot ' +
      'open another spreadsheet; see docs/preaching-calendar-handoff.md, "The scope decision". Also check that the account ' +
      'running the script can open the sheet.');
  }
  var tabs = [];
  years.forEach(function (y) {
    var sh = ss.getSheetByName(String(y));
    if (!sh) return;
    var last = sh.getLastRow();
    tabs.push({ name: String(y), values: last >= 1 ? sh.getRange(1, 1, last, 5).getValues() : [] });
  });
  return { tz: ss.getSpreadsheetTimeZone() || hubTimezone_(), tabs: tabs };
}

/**
 * Run ONCE from the editor (Run › setupPreachingSync) after setting PREACHING_SHEET_ID under Project Settings › Script
 * properties (and settling the scope, see the handoff). Creates the PreachingCalendar tab, replaces any earlier
 * syncPreachingCalendar trigger with one hourly trigger, then runs one sync straight away and logs the counts.
 */
function setupPreachingSync() {
  if (!preachingSheetId_()) {
    console.log('Preaching calendar: NOT set up. Add PREACHING_SHEET_ID under Project Settings › Script properties, then run setupPreachingSync again.');
    return 'not configured';
  }
  if (!ensureTab_('PreachingCalendar')) { console.log('Preaching calendar: the hub was busy; try again.'); return 'busy'; }
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncPreachingCalendar') { ScriptApp.deleteTrigger(t); removed++; }
  });
  ScriptApp.newTrigger('syncPreachingCalendar').timeBased().everyHours(1).create();
  console.log('Preaching calendar: hourly sync trigger created' + (removed ? ' (replaced ' + removed + ').' : '.') + ' Running the first sync now…');
  return syncPreachingCalendar();
}

/**
 * Hourly trigger target (also safe to run by hand). PREACHING_SHEET_ID unset → one log line, no error, nothing changes.
 * A sheet that cannot be opened / read → nothing changes and the error is rethrown so Apps Script's trigger-failure
 * email reaches the owner (same as syncPlanningCenter). Returns {ok, skipped?, reason?, fetched, inserted, updated,
 * deleted, unchanged, skippedRows}.
 */
function syncPreachingCalendar() {
  var r;
  if (!TEST_MODE) remindQuestions_();   // Thursday reminder for discussion questions (does nothing at any other time)
  try {
    r = syncPreachingCalendar_();
  } catch (err) {
    console.error('syncPreachingCalendar: failed, nothing changed. ' + (err && err.message ? err.message : err));
    throw err;
  }
  if (r.skipped) return r;
  if (!r.ok) {
    console.error('syncPreachingCalendar: the hub was busy, nothing changed; the next run will catch up.');
    return r;
  }
  console.log('syncPreachingCalendar: fetched=' + r.fetched + ' inserted=' + r.inserted + ' updated=' + r.updated +
    ' deleted=' + r.deleted + ' unchanged=' + r.unchanged + ' unreadableRows=' + r.skippedRows);
  return r;
}

function syncPreachingCalendar_() {
  var id = preachingSheetId_();
  if (!id) {
    console.log('syncPreachingCalendar: skipped (PREACHING_SHEET_ID not set in Script properties).');
    return { ok: true, skipped: true, reason: 'not-configured' };
  }
  if (id !== PREACHING_LOCAL && !/^[A-Za-z0-9_-]{20,120}$/.test(id)) {
    console.log('syncPreachingCalendar: skipped (PREACHING_SHEET_ID does not look like a Google Sheet id; use the long id from the sheet\'s address, or "local").');
    return { ok: true, skipped: true, reason: 'invalid-id' };
  }
  if (!ensureTab_('PreachingCalendar')) return busy_();
  var tz = hubTimezone_();
  var year = Number(todayIn_(tz).slice(0, 4));

  // Read the sheet first, outside the lock. Any failure throws before a single hub write.
  var src = preachingReadSource_(id, [year, year + 1]);
  if (!src.tabs.length) {
    console.log('syncPreachingCalendar: skipped (no ' + year + ' or ' + (year + 1) + ' tab in the sheet; nothing changed).');
    return { ok: true, skipped: true, reason: 'no-year-tabs' };
  }
  var mapped = {}, order = [], years = {}, perDate = {}, skippedRows = 0;
  src.tabs.forEach(function (t) {
    var parsed = parsePreachingTab_(t.values, Number(t.name), src.tz || tz);
    skippedRows += parsed.skipped;
    years[t.name] = true;
    parsed.rows.forEach(function (row) {
      var n = perDate[row.date] === undefined ? 0 : perDate[row.date] + 1;
      perDate[row.date] = n;
      var ext = (TEST_MODE ? TEST_PREFIX : '') + row.date + '#' + n;
      years[row.date.slice(0, 4)] = true;
      mapped[ext] = row;
      order.push(ext);
    });
  });
  if (!order.length) {
    console.log('syncPreachingCalendar: skipped (the year tab(s) held no readable dates; refusing to clear the calendar).');
    return { ok: true, skipped: true, reason: 'no-rows' };
  }
  var counts = withLock_(function () { return upsertPreachingRows_(mapped, order, years); });
  if (counts.ok) {
    counts.skippedRows = skippedRows;
    if (!TEST_MODE) {
      try { PropertiesService.getScriptProperties().setProperty(PREACHING_LAST_SYNC_PROP, isoNow_()); } catch (e) { console.error('syncPreachingCalendar: ' + e); }
    }
  }
  return counts;
}

/** Test rows (externalId starts with __test__) and real rows never see each other: runTests touches only its own. */
function preachingRowInScope_(r) {
  var isTestRow = String(r.externalId || '').indexOf(TEST_PREFIX) === 0;
  return TEST_MODE ? isTestRow : !isTestRow;
}

/**
 * Upsert by externalId. Call inside the lock. Only synced rows (source "preaching_sheet") are matched or changed.
 * Inserts new rows, updates changed fields (reviving a soft-deleted row that came back), and soft-deletes synced rows
 * whose year was read this run (years) but that are no longer in the sheet. Rows of a year whose tab was not read are
 * left alone.
 */
function upsertPreachingRows_(mapped, order, years) {
  var table = readTable_('PreachingCalendar');
  var now = isoNow_();
  var counts = { ok: true, fetched: order.length, inserted: 0, updated: 0, deleted: 0, unchanged: 0 };
  var byExt = {};
  table.rows.forEach(function (r) {
    if (!r.id || r.source !== PREACHING_SOURCE || !preachingRowInScope_(r)) return;
    var ext = String(r.externalId || '').replace(/^'/, '');
    if (!ext) return;
    var cur = byExt[ext];
    if (!cur || (cur.deletedAt && !r.deletedAt)) byExt[ext] = r;   // prefer a live row
  });
  var fresh = [], seen = {};
  order.forEach(function (ext) {
    var ev = mapped[ext];
    seen[ext] = true;
    var row = byExt[ext];
    if (!row) {
      var obj = { id: Utilities.getUuid(), source: PREACHING_SOURCE, externalId: ext, createdAt: now, updatedAt: now, deletedAt: '' };
      PREACHING_FIELDS.forEach(function (k) { obj[k] = ev[k]; });
      fresh.push(obj);
      counts.inserted++;
      return;
    }
    var patch = {};
    PREACHING_FIELDS.forEach(function (k) { if (!sameCell_(row[k], ev[k])) patch[k] = ev[k]; });
    if (row.deletedAt) patch.deletedAt = '';
    if (Object.keys(patch).length) {
      patch.updatedAt = now;
      updateRow_(table, row, patch);
      counts.updated++;
    } else {
      counts.unchanged++;
    }
  });
  Object.keys(byExt).forEach(function (ext) {
    var row = byExt[ext];
    if (seen[ext] || row.deletedAt) return;
    var d = ymd_(row.date);
    if (!d || !years[d.slice(0, 4)]) return;       // that year's tab was not read: the sheet wasn't asked about it
    updateRow_(table, row, { deletedAt: now, updatedAt: now });
    counts.deleted++;
  });
  appendRows_('PreachingCalendar', fresh);
  return counts;
}

function publicPreaching_(r) {
  return { id: r.id, date: ymd_(r.date), passage: unq_(r.passage), series: unq_(r.series), preacher: unq_(r.preacher),
    notes: unq_(r.notes), source: PREACHING_SOURCE };
}

/**
 * Pure view builder (tested on fixtures). rows = public rows from this year's start; today = YYYY-MM-DD.
 * → {next, upcoming, earlier}: upcoming = date ≥ today in date order (a Sunday that is today counts as upcoming), next =
 * upcoming[0] or null, earlier = the rest, most recent first.
 */
function preachingView_(rows, today) {
  var sorted = rows.slice().sort(function (a, b) {
    return a.date !== b.date ? (a.date < b.date ? -1 : 1) : (a.externalOrder || 0) - (b.externalOrder || 0);
  });
  var upcoming = sorted.filter(function (r) { return r.date >= today; });
  var earlier = sorted.filter(function (r) { return r.date < today; }).reverse();
  return { next: upcoming.length ? upcoming[0] : null, upcoming: upcoming, earlier: earlier };
}

/**
 * getPreaching {token} → {today, next, upcoming, earlier, configured, lastSyncedAt}.
 * Elders only. Rows from January 1 of this year (hub timezone) forward; nothing is ever written. `configured` says whether
 * PREACHING_SHEET_ID is set (so an empty list can say "not connected yet"); lastSyncedAt is the last good sync (ISO) or ''.
 */
function getPreaching_(p) {
  var g = requireRoles_(p, PREACHING_AREA_ROLES, PREACHING_FORBIDDEN);
  if (g.error) return g.error;
  if (!ensureTab_('PreachingCalendar')) return busy_();
  var today = todayIn_(hubTimezone_());
  var yearStart = today.slice(0, 4) + '-01-01';
  var rows = readTable_('PreachingCalendar').rows.filter(function (r) {
    var d = ymd_(r.date);
    return r.id && !r.deletedAt && r.source === PREACHING_SOURCE && preachingRowInScope_(r) && d && d >= yearStart;
  }).map(function (r) {
    var o = publicPreaching_(r);
    var m = /#(\d+)$/.exec(String(r.externalId || ''));
    o.externalOrder = m ? Number(m[1]) : 0;
    return o;
  });
  var view = preachingView_(rows, today);
  [view.next].concat(view.upcoming, view.earlier).forEach(function (r) { if (r) delete r.externalOrder; });
  var last = '';
  if (!TEST_MODE) {
    try { last = PropertiesService.getScriptProperties().getProperty(PREACHING_LAST_SYNC_PROP) || ''; } catch (e) { last = ''; }
  }
  return { ok: true, today: today, next: view.next, upcoming: view.upcoming, earlier: view.earlier,
    configured: !!preachingSheetId_(), lastSyncedAt: last };
}

/* ------------------------------------------------------------------ */
/* Auth                                                                 */
/* ------------------------------------------------------------------ */

/**
 * authenticate(token) → {person, roles, device} or null.
 * Joins Devices + People: not revoked, not expired (sliding + absolute; elders 30 / 90 days, everyone else 90 / 180),
 * person active. Fresh roles every call. lastSeenAt/expiresAt touched at most once per 24h (lock-free otherwise).
 * If the touch finds the device row gone or revoked (signed out meanwhile), the call is signed out (null) too.
 */
function authenticate(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  var tokenHash = hmac_('tok:' + token);
  var devices = readTable_('Devices');
  var device = null;
  devices.rows.forEach(function (r) {
    if (safeEqual_(r.tokenHash, tokenHash)) device = r;
  });
  if (!device) return null;
  if (bool_(device.revoked)) return null;

  var nowMs = nowMs_();
  var createdMs = parseMs_(device.createdAt);
  if (!createdMs || !parseMs_(device.expiresAt)) return null;

  var person = null;
  readTable_('People').rows.forEach(function (r) { if (r.id === device.personId) person = r; });
  if (!person || !bool_(person.active)) return null;
  var roles = parseRoles_(person.roles);
  var life = tokenLifetimes_(roles);
  if (deviceExpired_(device, nowMs, life)) return null;

  var lastSeenMs = parseMs_(device.lastSeenAt);
  if (!lastSeenMs || nowMs - lastSeenMs >= TOKEN_TOUCH_MS) {
    if (TEST_MODE && TEST_AUTH_BEFORE_TOUCH_) TEST_AUTH_BEFORE_TOUCH_(device);
    var gone = false;
    var lock = scriptLock_(LOCK_WAIT_MS);
    if (lock) {
      try {
        var fresh = readTable_('Devices');
        var row = null;
        fresh.rows.forEach(function (r) { if (r.id === device.id) row = r; });
        if (row && !bool_(row.revoked)) {
          updateRow_(fresh, row, {
            lastSeenAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(Math.min(nowMs + life.sliding, createdMs + life.absolute)).toISOString()
          });
        } else {
          gone = true;                     // signed out (or pruned) since the lock-free read above
        }
      } finally {
        try { flush_(); } finally { lock.releaseLock(); }
      }
    }
    if (gone) return null;
    // If the lock is busy, skip the touch; it will happen on a later call.
  }

  return { person: person, roles: roles, device: device };
}

function findActivePersonByEmail_(email) {
  var found = null;
  readTable_('People').rows.forEach(function (r) {
    if (normEmail_(r.email) === email && bool_(r.active)) found = r;
  });
  return found;
}

function publicMe_(person) {
  return {
    id: person.id,
    name: person.name,
    email: normEmail_(person.email),
    roles: parseRoles_(person.roles),
    assignmentEmails: bool_(person.assignmentEmails)
  };
}

/**
 * Stored roles cell → deduped array in ROLES order. Legacy names are normalized on read
 * (LEGACY_ROLE_ALIASES: "pastor" → "elder"); unknown names are dropped.
 */
function parseRoles_(v) {
  var seen = {};
  String(v == null ? '' : v).split(',').forEach(function (s) {
    s = s.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(LEGACY_ROLE_ALIASES, s)) s = LEGACY_ROLE_ALIASES[s];
    if (ROLES.indexOf(s) !== -1) seen[s] = true;
  });
  return ROLES.filter(function (r) { return seen[r]; });
}

/**
 * Areas visible for a role list, in AREAS order. Invitation-only areas (Projects, Updates) are included
 * only when projectAccess is true; if projectAccess is omitted it comes from the roles alone (elder).
 */
function areasForRoles_(roles, projectAccess) {
  roles = roles || [];
  if (projectAccess === undefined) projectAccess = hasAnyRole_(roles, PROJECT_SEE_ALL_ROLES);
  return AREAS.filter(function (a) {
    if (a.invite) return !!projectAccess;
    if (a.roles === '*') return true;
    return hasAnyRole_(roles, a.roles);
  }).map(function (a) { return { key: a.key, title: a.title, state: a.state }; });
}

/** Areas for a People row: role areas + Projects/Updates only when hasProjectAccess_ (docs/part4-mini-spec.md). */
function areasFor_(person, data) {
  return areasForRoles_(parseRoles_(person.roles), hasProjectAccess_(person, data));
}

/**
 * Projects access is invitation-only (spec Part 4, Dec 9 patch): true when the person is an elder,
 * OR owns a non-archived project, OR is the assignee of a non-deleted task/subtask in a non-archived project.
 * data (optional) = { projects: Projects rows, tasks: non-deleted Tasks rows } to reuse rows already read.
 */
function hasProjectAccess_(person, data) {
  if (!person) return false;
  if (hasAnyRole_(parseRoles_(person.roles), PROJECT_SEE_ALL_ROLES)) return true;
  var projects = data && data.projects ? data.projects : readTable_('Projects').rows;
  var tasks = data && data.tasks ? data.tasks : liveTasks_();
  var live = {};
  for (var i = 0; i < projects.length; i++) {
    var pr = projects[i];
    if (status_(pr.status) === 'archived') continue;
    if (pr.ownerId === person.id) return true;
    live[pr.id] = true;
  }
  for (var j = 0; j < tasks.length; j++) {
    var t = tasks[j];
    if (!t.deletedAt && t.assigneeId === person.id && live[t.projectId]) return true;
  }
  return false;
}

function hasAnyRole_(roles, list) {
  for (var i = 0; i < list.length; i++) if (roles.indexOf(list[i]) !== -1) return true;
  return false;
}

function areaByKey_(key) {
  for (var i = 0; i < AREAS.length; i++) if (AREAS[i].key === key) return AREAS[i];
  return {};
}

/* ------------------------------------------------------------------ */
/* Crypto (spec Part 3). Never Math.random() / crypto.getRandomValues. */
/* ------------------------------------------------------------------ */

function authSalt_() {
  var salt = PropertiesService.getScriptProperties().getProperty('AUTH_SALT');
  if (!salt) throw new Error('AUTH_SALT missing: run initHub() first.'); // fail closed
  return salt;
}

function bytesToHex_(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i++) out += ('0' + (bytes[i] & 0xff).toString(16)).slice(-2);
  return out;
}

/** HMAC-SHA256(AUTH_SALT, msg) as hex. Callers supply the domain prefix (email:/otp:/tok:). */
function hmac_(msg) {
  return bytesToHex_(Utilities.computeHmacSha256Signature(String(msg), authSalt_(), Utilities.Charset.UTF_8));
}

function codeHash_(emailHash, salt, code) {
  return hmac_('otp:' + emailHash + ':' + salt + ':' + code);
}

/** 32 random bytes (SHA-256 of three UUIDs), web-safe base64 without padding. */
function randomB64_() {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid());
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

/** 16 random bytes as hex (per-code salt column). */
function randomHex_() {
  return bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    Utilities.getUuid() + Utilities.getUuid())).slice(0, 32);
}

/** Device token: exactly the spec recipe (43 chars). */
function newToken_() {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid())).replace(/=+$/, '');
}

/** 6-digit code: SHA-256 of two UUIDs → uint32 with rejection sampling, % 1e6, zero-padded. */
function generateCode_() {
  for (var attempt = 0; attempt < 64; attempt++) {
    var b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Utilities.getUuid());
    var n = (((b[0] & 0xff) << 24) | ((b[1] & 0xff) << 16) | ((b[2] & 0xff) << 8) | (b[3] & 0xff)) >>> 0;
    if (n < 4294000000) return ('000000' + (n % 1000000)).slice(-6);
  }
  throw new Error('generateCode_: rejection sampling exhausted');
}

/** Constant-time string comparison (no early exit). */
function safeEqual_(a, b) {
  a = String(a == null ? '' : a);
  b = String(b == null ? '' : b);
  var diff = a.length ^ b.length;
  var n = Math.max(a.length, b.length);
  for (var i = 0; i < n; i++) {
    diff |= (i < a.length ? a.charCodeAt(i) : 0) ^ (i < b.length ? b.charCodeAt(i) : 0);
  }
  return diff === 0;
}

/* ------------------------------------------------------------------ */
/* Sheet helpers                                                        */
/* ------------------------------------------------------------------ */

/**
 * Formula-injection guard: every Sheet write goes through here.
 * Normalizes to text, trims, caps length, prefixes ' when the value starts with = + - @
 * (optionally after leading whitespace).
 */
function safeCell_(v, maxLen) {
  var cap = maxLen || 2000;
  var s;
  if (v === null || v === undefined) s = '';
  else if (v === true) s = 'TRUE';
  else if (v === false) s = 'FALSE';
  else if (v instanceof Date) s = v.toISOString();
  else s = String(v);
  s = s.trim();
  if (s.length > cap) s = s.slice(0, cap);
  if (/^[\s\t\r\n]*[=+\-@]/.test(s)) s = "'" + s;
  return s;
}

/** Normalize a cell value on read: Date → UTC ISO string, everything else → string. */
function readCell_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  if (v === null || v === undefined) return '';
  if (v === true) return 'TRUE';
  if (v === false) return 'FALSE';
  return String(v);
}

function bool_(v) {
  return v === true || String(v).toUpperCase() === 'TRUE';
}

function toInt_(v) {
  var n = parseInt(String(v), 10);
  return isNaN(n) ? 0 : n;
}

function parseMs_(iso) {
  if (!iso) return 0;
  var t = new Date(iso).getTime();
  return isNaN(t) ? 0 : t;
}

function getSheet_(name) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet) throw new Error('Missing tab "' + name + '": run initHub() first.');
  return sheet;
}

/** Reads a tab into {sheet, headers, rows}; each row object carries its 1-based sheet row as _row. */
function readTable_(name) {
  var sheet = getSheet_(name);
  var headers = TABS[name];
  var last = sheet.getLastRow();
  var rows = [];
  if (last >= 2) {
    var values = sheet.getRange(2, 1, last - 1, headers.length).getValues();
    for (var i = 0; i < values.length; i++) {
      var obj = { _row: i + 2 };
      for (var c = 0; c < headers.length; c++) obj[headers[c]] = readCell_(values[i][c]);
      rows.push(obj);
    }
  }
  return { name: name, sheet: sheet, headers: headers, rows: rows };
}

function appendRow_(name, obj) {
  var sheet = getSheet_(name);
  var headers = TABS[name];
  var r = sheet.getLastRow() + 1;
  if (r > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 50);
  var range = sheet.getRange(r, 1, 1, headers.length);
  range.setNumberFormat('@');
  range.setValues([headers.map(function (h) { return safeCell_(obj[h], cellMax_(name, h)); })]);
  noteTestRow_(name, obj);
  return r;
}

/** runTests only: remember every row id appended while TEST_MODE is on, so cleanup deletes exactly those rows. */
function noteTestRow_(name, obj) {
  if (!TEST_MODE || !TEST_CREATED_ || !obj || obj.id === undefined || obj.id === null || obj.id === '') return;
  (TEST_CREATED_[name] = TEST_CREATED_[name] || {})[String(obj.id)] = true;
  TEST_REGISTRY_DIRTY_ = true;
}

function testCreated_(name, id) {
  return !!(TEST_CREATED_ && TEST_CREATED_[name] && TEST_CREATED_[name][id] === true);
}

/** Cell cap for one column: CELL_MAX override, or undefined (= safeCell_'s default 2000). */
function cellMax_(name, header) {
  return CELL_MAX[name] && CELL_MAX[name][header] ? CELL_MAX[name][header] : undefined;
}

/** Appends many rows in one write (every cell through safeCell_). Call inside the lock. */
function appendRows_(name, objs) {
  if (!objs.length) return;
  var sheet = getSheet_(name);
  var headers = TABS[name];
  var first = sheet.getLastRow() + 1;
  var short = first + objs.length - 1 - sheet.getMaxRows();
  if (short > 0) sheet.insertRowsAfter(sheet.getMaxRows(), short + 50);
  var range = sheet.getRange(first, 1, objs.length, headers.length);
  range.setNumberFormat('@');
  range.setValues(objs.map(function (o) { return headers.map(function (h) { return safeCell_(o[h], cellMax_(name, h)); }); }));
  objs.forEach(function (o) { noteTestRow_(name, o); });
}

/**
 * Writes patch fields onto an existing row (and mirrors them on the in-memory row object). Security batch 1 (L1): the
 * whole row (every TABS column) is written in ONE setValues call instead of one call per cell; every value, patched or
 * not, still goes through safeCell_. Columns right of TABS[name] are never touched. Call inside the lock, with a row
 * read in that same lock (unchanged columns are written back from the in-memory row).
 */
function updateRow_(table, row, patch) {
  Object.keys(patch).forEach(function (k) {
    if (table.headers.indexOf(k) === -1) throw new Error('updateRow_: unknown column ' + k);
  });
  var values = table.headers.map(function (h) {
    var v = Object.prototype.hasOwnProperty.call(patch, h) ? patch[h] : row[h];
    var val = safeCell_(v, cellMax_(table.name, h));
    row[h] = val;
    return val;
  });
  table.sheet.getRange(row._row, 1, 1, table.headers.length).setNumberFormat('@').setValues([values]);
}

/**
 * Deletes Codes rows older than CODE_KEEP_MS (24 h) in batches (deleteWhere_: one deleteRows per contiguous run,
 * bottom-up, with the spare-row guard under the frozen header). Call inside the lock. In TEST_MODE only this run's
 * own test rows are ever pruned (the test clock runs ahead, which would otherwise make real rows look old).
 */
function pruneCodes_(nowMs) {
  return deleteWhere_('Codes', function (r) {
    if (TEST_MODE && !testCreated_('Codes', r.id)) return false;
    var created = parseMs_(r.createdAt);
    return !!created && nowMs - created > CODE_KEEP_MS;
  });
}

/**
 * Deletes Devices rows that can never sign in again: signed out (revoked) or expired (by the longest lifetimes, so an
 * elder's row is kept until its own expiresAt passes). Same batching and guard as pruneCodes_; runs on each sign-in.
 * In TEST_MODE only this run's own test rows.
 */
function pruneDevices_(nowMs) {
  return deleteWhere_('Devices', function (r) {
    if (!r.id) return false;
    if (TEST_MODE && !testCreated_('Devices', r.id)) return false;
    return bool_(r.revoked) || deviceExpired_(r, nowMs);
  });
}

function withLock_(fn) {
  var lock = scriptLock_(LOCK_WAIT_MS);
  if (!lock) return fail_('busy', 'The hub is busy. Please try again in a moment.');
  try {
    return fn();
  } finally {
    try { flush_(); } finally { lock.releaseLock(); }
  }
}

/**
 * Lock + flush wrappers. Live (TEST_MODE false): the real script lock via tryLock, and a real SpreadsheetApp.flush()
 * before every releaseLock — the same discipline as before. TEST_MODE only: both are no-ops, because runTests() is
 * single-threaded and holds the real script lock once for its whole run (per-call locks + flushes made 127 checks
 * take ~25 minutes). scriptLock_ returns the held lock, or null when busy.
 */
var NOOP_LOCK_ = { releaseLock: function () {} };
function scriptLock_(waitMs) {
  if (TEST_MODE) return NOOP_LOCK_;
  var lock = LockService.getScriptLock();
  return lock.tryLock(waitMs) ? lock : null;
}

function flush_() {
  if (!TEST_MODE) SpreadsheetApp.flush();
}

function setting_(key, fallback) {
  var val = null;
  readTable_('Settings').rows.forEach(function (r) { if (r.key === key) val = r.value; });
  return val === null || val === '' ? fallback : val;
}

function appName_() {
  return setting_('app_name', DEFAULT_APP_NAME);
}

/* ------------------------------------------------------------------ */
/* Misc helpers                                                         */
/* ------------------------------------------------------------------ */

function nowMs_() {
  return Date.now() + (TEST_MODE ? TEST_CLOCK_OFFSET_MS : 0);
}

function isoNow_() {
  return new Date(nowMs_()).toISOString();
}

function normEmail_(v) {
  return String(v == null ? '' : v).trim().toLowerCase();
}

function isEmail_(s) {
  return typeof s === 'string' && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/** Device label: strip control chars, collapse whitespace, cap at 60 chars. */
function sanitizeLabel_(v) {
  var s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > LABEL_MAX) s = s.slice(0, LABEL_MAX).trim();
  return s || 'Unknown device';
}

/** Every email goes through here. TEST_MODE logs to sentEmails[] and sends nothing. */
function sendEmail_(to, subject, body, opts) {
  var options = { name: appName_(), noReply: true };
  if (opts) Object.keys(opts).forEach(function (k) { options[k] = opts[k]; });
  if (TEST_MODE) {
    sentEmails.push({ to: to, subject: subject, body: body, options: options });
    return;
  }
  MailApp.sendEmail(to, subject, body, options);
}

/* ------------------------------------------------------------------ */
/* Tests — run from the editor: Run › runTests. Uses __test__ data only. */
/* ------------------------------------------------------------------ */

var TEST_PREFIX = '__test__';
var TEST_REGISTRY_KEY = 'th_test_registry';      // CacheService: ids this run created (for cleanup after a crash)
var ALLOW_TESTS_PROP = 'ALLOW_TESTS';            // Script Property; runTests runs only when it is "true"

/**
 * Run from the editor (Run › runTests) during a test round only. It writes __test__ rows to the live Sheet and holds the
 * script lock for the whole run (live calls wait or get "busy"), so it refuses to run unless the Script Property
 * ALLOW_TESTS is "true" (security batch 1). Cleanup deletes exactly the rows this run created (by id), never a
 * name/prefix sweep.
 */
function testsAllowed_(v) {
  return String(v == null ? '' : v).trim().toLowerCase() === 'true';
}

function runTests() {
  if (!testsAllowed_(PropertiesService.getScriptProperties().getProperty(ALLOW_TESTS_PROP))) {
    throw new Error('runTests is switched off on this deployment (it writes test rows to the live Sheet). To run it for ' +
      'a test round: Project Settings (gear icon) › Script properties › Add script property › Property: ' +
      ALLOW_TESTS_PROP + ', Value: true › Save, then Run › runTests. When you are done, delete the ' + ALLOW_TESTS_PROP +
      ' property again (or set it to false).');
  }
  authSalt_(); // fail early if initHub has not run
  Object.keys(LAZY_TABS).forEach(function (name) {
    if (!ensureTab_(name)) throw new Error('runTests: busy creating tab ' + name + ', try again.');
  });
  Object.keys(TABS).forEach(getSheet_);

  // Hold the real script lock ONCE for the whole run (it can't be smaller: test rows are added and deleted, which moves
  // row numbers under any live write). While TEST_MODE is on, the per-call lock and flush wrappers are no-ops
  // (scriptLock_ / flush_), and the app's live calls simply wait or get "busy".
  var runLock = LockService.getScriptLock();
  if (!runLock.tryLock(30000)) throw new Error('runTests: the hub is busy right now; try again in a minute.');

  var results = [];
  try {
    // A run that was cut off (e.g. the 6-minute limit) leaves its id list in the cache: delete exactly those rows.
    var leftover = loadTestRegistry_();
    if (leftover) {
      TEST_MODE = true;
      cleanupTestData_(leftover);
      clearTestRegistry_();
      Logger.log('runTests: removed the rows left by an interrupted earlier run.');
    }
    var stray = readTable_('People').rows.filter(function (r) { return isTestPerson_(r); }).length;
    if (stray) {
      throw new Error('runTests: the People tab already has ' + stray + ' __test__ row(s) from an earlier run that was ' +
        'cut off more than 6 hours ago. Delete those rows (and their Devices / Codes / Log rows) by hand, then run again.');
    }
  } catch (preErr) {
    TEST_MODE = false;
    try { SpreadsheetApp.flush(); } finally { runLock.releaseLock(); }
    throw preErr;
  }

  TEST_MODE = true;
  TEST_ALLOW_RESERVED_ = true;
  TEST_CACHE_ = {};
  TEST_CREATED_ = {};
  TEST_REGISTRY_DIRTY_ = false;
  sentEmails = [];
  TEST_CLOCK_OFFSET_MS = 0;
  var savedGlobalMax = CODE_GLOBAL_MAX;
  var savedPlaceMax = CG_PLACE_MAX_PER_HOUR;
  var savedJcArea = JC_AREA_ROLES;      // the Journey "widening later" check swaps these for a moment
  var savedJcCaps = JC_CAPS;
  var savedShArea = SH_AREA_ROLES;      // the Shepherding "widening later" check swaps these (and the push batch) for a moment
  var savedShCaps = SH_CAPS;
  var savedShBatch = SH_PUSH_BATCH;

  // Each result is logged as soon as it is known, so progress shows in the execution log while the suite runs.
  // The id registry is saved to the cache as the run goes, so an interrupted run can still be cleaned up next time.
  function check(name, cond, detail) {
    var r = { name: name, pass: !!cond, detail: cond ? '' : JSON.stringify(detail) };
    results.push(r);
    Logger.log((r.pass ? 'PASS  ' : 'FAIL  ') + r.name + (r.pass ? '' : '  ' + r.detail));
    saveTestRegistry_();
  }
  function advance(ms) { TEST_CLOCK_OFFSET_MS += ms; }
  function lastCodeFor(email) {
    // Newest sign-in code email to that address (the "New sign-in" notice that follows a sign-in is skipped).
    for (var i = sentEmails.length - 1; i >= 0; i--) {
      if (sentEmails[i].to === email && / code$/.test(sentEmails[i].subject)) {
        var m = /code: (\d{6})/.exec(sentEmails[i].body);
        return m ? m[1] : null;
      }
    }
    return null;
  }
  function shape(r) { return r.ok ? 'ok' : r.error + ': ' + r.message; }
  function noticesTo(email) {
    return sentEmails.filter(function (m) { return m.to === email && m.subject.indexOf('New sign-in to ') === 0; });
  }
  function wrong(code) { return ('000000' + ((Number(code) + 1) % 1000000)).slice(-6); }
  function signIn(email) {
    var r1 = requestCode_({ email: email });
    var c = lastCodeFor(email);
    var r2 = verifyCode_({ email: email, code: c, label: TEST_PREFIX + 'device' });
    advance(CODE_RESEND_COOLDOWN_MS + 1000);
    return { request: r1, verify: r2 };
  }

  var emailA = TEST_PREFIX + 'member.a@example.test';
  var emailB = TEST_PREFIX + 'member.b@example.test';
  var emailC = TEST_PREFIX + 'elder.c@example.test';
  var emailD = TEST_PREFIX + 'member.d@example.test';
  var emailNobody = TEST_PREFIX + 'nobody@example.test';
  var emailNobody2 = TEST_PREFIX + 'nobody.two@example.test';
  var emailDay = TEST_PREFIX + 'member.day@example.test';
  var emailLife = TEST_PREFIX + 'elder.life@example.test';

  try {
    var now = isoNow_();
    check('runTests guard: only ALLOW_TESTS = "true" switches the suite on',
      testsAllowed_('true') && testsAllowed_(' TRUE ') && !testsAllowed_('') && !testsAllowed_(null) &&
      !testsAllowed_('yes') && !testsAllowed_('false'));
    [
      { id: TEST_PREFIX + 'pA', name: TEST_PREFIX + 'Member A', email: emailA, roles: '' },
      { id: TEST_PREFIX + 'pB', name: TEST_PREFIX + 'Member B', email: emailB, roles: 'design' },
      { id: TEST_PREFIX + 'pC', name: TEST_PREFIX + 'Elder C', email: emailC, roles: 'elder' },
      { id: TEST_PREFIX + 'pD', name: TEST_PREFIX + 'Member D', email: emailD, roles: '' },
      { id: TEST_PREFIX + 'pDay', name: TEST_PREFIX + 'Member Day', email: emailDay, roles: '' },
      { id: TEST_PREFIX + 'pLife', name: TEST_PREFIX + 'Elder Life', email: emailLife, roles: 'elder' }
    ].forEach(function (p) {
      p.active = true; p.assignmentEmails = true; p.createdAt = now; p.updatedAt = now;
      appendRow_('People', p);
    });
    flush_();

    // Crypto sanity.
    var codesOk = true;
    for (var i = 0; i < 50; i++) if (!/^\d{6}$/.test(generateCode_())) codesOk = false;
    check('code generator yields 6 digits', codesOk);
    check('device token is 43 url-safe chars', /^[A-Za-z0-9_-]{43}$/.test(newToken_()));
    check('HMAC domain separation', hmac_('email:x') !== hmac_('tok:x'));
    check('constant-time compare', safeEqual_('abc', 'abc') && !safeEqual_('abc', 'abd') && !safeEqual_('abc', 'ab'));

    // Generic reply for unknown email, no email sent.
    var before = sentEmails.length;
    var rn = requestCode_({ email: emailNobody });
    check('unknown email gets identical generic reply', rn.ok && rn.message === GENERIC_CODE_MESSAGE, rn);
    check('unknown email sends nothing', sentEmails.length === before);
    // Security batch 1 (H3): no Codes row for an unknown email; its limits and code tries still answer like a known one.
    var hashNobody = hmac_('email:' + emailNobody);
    check('unknown email writes no Codes row',
      !readTable_('Codes').rows.some(function (r) { return r.emailHash === hashNobody; }));
    var rnCool = requestCode_({ email: emailNobody });
    check('unknown email: resend within 60 s rate-limited with the same reply as a known email',
      shape(rnCool) === 'rate-limited: Please wait a minute before asking for another code.', rnCool);
    var vn = verifyCode_({ email: emailNobody, code: '123456' });
    check('unknown email: a code try answers like a wrong code (invalid-code, triesLeft 4)',
      !vn.ok && vn.error === 'invalid-code' && vn.triesLeft === 4, vn);
    advance(CODE_RESEND_COOLDOWN_MS + 1000);

    // 1. Wrong code.
    var ra = requestCode_({ email: emailA });
    var codeA = lastCodeFor(emailA);
    check('known email gets identical generic reply', ra.ok && ra.message === GENERIC_CODE_MESSAGE, ra);
    check('code email sent (TEST_MODE, not MailApp)', !!codeA && sentEmails[sentEmails.length - 1].subject === 'Your ' + appName_() + ' code');
    var rw = verifyCode_({ email: emailA, code: wrong(codeA) });
    check('wrong code rejected', !rw.ok && rw.error === 'invalid-code' && rw.triesLeft === 4, rw);

    // 2. Expired code (correct code after 11 minutes).
    advance(11 * 60 * 1000);
    var rx = verifyCode_({ email: emailA, code: codeA });
    check('expired code rejected', !rx.ok && rx.error === 'code-expired', rx);

    // 3. 6th try blocked (5 wrong tries, then the right code).
    requestCode_({ email: emailA });
    var codeA2 = lastCodeFor(emailA);
    var tryErrors = [];
    for (var t = 0; t < 5; t++) tryErrors.push(verifyCode_({ email: emailA, code: wrong(codeA2) }).error);
    var r6 = verifyCode_({ email: emailA, code: codeA2 });
    check('tries 1-4 invalid-code, 5th too-many-tries',
      tryErrors.slice(0, 4).every(function (e) { return e === 'invalid-code'; }) && tryErrors[4] === 'too-many-tries', tryErrors);
    check('6th try blocked even with the right code', !r6.ok && r6.error === 'too-many-tries', r6);
    advance(CODE_RESEND_COOLDOWN_MS + 1000);

    // 4. 4th code in an hour rate-limited (+ 60-second cooldown).
    var rl = [];
    var rdCool = null;
    for (var k = 0; k < 4; k++) {
      rl.push(requestCode_({ email: emailD }));
      if (k === 0) rdCool = requestCode_({ email: emailD }); // immediate resend
      advance(CODE_RESEND_COOLDOWN_MS + 1000);
    }
    check('resend within 60 s rate-limited', !rdCool.ok && rdCool.error === 'rate-limited', rdCool);
    check('codes 1-3 accepted', rl[0].ok && rl[1].ok && rl[2].ok, rl);
    check('4th code in an hour rate-limited', !rl[3].ok && rl[3].error === 'rate-limited', rl[3]);

    // Security batch 1 (H3): daily cap (10 per email per 24 h), and a known and an unknown email get the very same
    // answers request by request (4 tries an hour for 4 hours: 3 + 3 + 3 + 1 accepted, then "today").
    var seqKnown = [];
    var seqUnknown = [];
    for (var hr = 0; hr < 4; hr++) {
      for (var k2 = 0; k2 < 4; k2++) {
        seqKnown.push(shape(requestCode_({ email: emailDay })));
        seqUnknown.push(shape(requestCode_({ email: emailNobody2 })));
        advance(CODE_RESEND_COOLDOWN_MS + 1000);
      }
      advance(CODE_HOUR_MS);
    }
    var okCount = seqKnown.filter(function (s) { return s === 'ok'; }).length;
    check('daily cap: 10 codes per email per 24 hours, then rate-limited ("today")',
      okCount === CODE_MAX_PER_DAY && seqKnown[13] === 'rate-limited: Too many codes requested today. Please try again tomorrow.',
      seqKnown);
    check('known and unknown emails get identical answers for the whole sequence',
      seqKnown.join('|') === seqUnknown.join('|'), { known: seqKnown, unknown: seqUnknown });
    check('daily-cap Codes rows kept for 24 h (not pruned at 1 h)',
      readTable_('Codes').rows.filter(function (r) { return r.emailHash === hmac_('email:' + emailDay); }).length === CODE_MAX_PER_DAY);

    // Global cap across all emails (lowered to 2 for the check; the live value is CODE_GLOBAL_MAX = 60 per 10 minutes).
    advance(CODE_GLOBAL_WINDOW_MS + 60000);
    CODE_GLOBAL_MAX = 2;
    var g1 = requestCode_({ email: emailA });
    var g2 = requestCode_({ email: TEST_PREFIX + 'nobody.three@example.test' });
    var g3 = requestCode_({ email: emailC });
    var g4 = requestCode_({ email: TEST_PREFIX + 'nobody.four@example.test' });
    CODE_GLOBAL_MAX = savedGlobalMax;
    var busyMsg = 'rate-limited: Sign-in is very busy right now. Please try again in a few minutes.';
    check('global cap: codes across all emails are capped per 10 minutes (known and unknown alike)',
      g1.ok && g2.ok && shape(g3) === busyMsg && shape(g4) === busyMsg && g3.retryAfterSec >= 60, [g1, g2, g3, g4]);
    advance(CODE_GLOBAL_WINDOW_MS + 60000);

    // Batched prune: test Codes rows older than 24 h go in one pass; newer ones stay.
    var oldIso = new Date(nowMs_() - CODE_KEEP_MS - 60000).toISOString();
    var pruneIds = [Utilities.getUuid(), Utilities.getUuid(), Utilities.getUuid()];
    appendRows_('Codes', pruneIds.map(function (id) {
      return { id: id, emailHash: hmac_('email:' + emailNobody), codeHash: 'x', salt: 'x', createdAt: oldIso,
        expiresAt: oldIso, tries: 0, usedAt: oldIso };
    }));
    var keepId = Utilities.getUuid();
    appendRow_('Codes', { id: keepId, emailHash: hmac_('email:' + emailNobody), codeHash: 'x', salt: 'x', createdAt: isoNow_(),
      expiresAt: isoNow_(), tries: 0, usedAt: isoNow_() });
    var pruned = pruneCodes_(nowMs_());
    var codeIdsAfter = readTable_('Codes').rows.map(function (r) { return r.id; });
    check('pruneCodes_ deletes rows older than 24 h in a batch and keeps newer ones',
      pruned >= 3 && pruneIds.every(function (id) { return codeIdsAfter.indexOf(id) === -1; }) && codeIdsAfter.indexOf(keepId) !== -1,
      pruned);

    // 5. Prior code invalidated on resend.
    requestCode_({ email: emailB });
    var codeB1 = lastCodeFor(emailB);
    advance(CODE_RESEND_COOLDOWN_MS + 1000);
    requestCode_({ email: emailB });
    var codeB2 = lastCodeFor(emailB);
    var hashB = hmac_('email:' + emailB);
    var activeB = readTable_('Codes').rows.filter(function (r) { return r.emailHash === hashB && !r.usedAt; });
    check('only one active code per email', activeB.length === 1, activeB.length);
    var rOld = codeB1 === codeB2 ? { ok: false, error: 'invalid-code', note: 'same code drawn' }
      : verifyCode_({ email: emailB, code: codeB1 });
    check('prior code invalidated on resend', !rOld.ok, rOld);
    var rNew = verifyCode_({ email: emailB, code: codeB2, label: TEST_PREFIX + 'phone' });
    check('new code signs in', rNew.ok && /^[A-Za-z0-9_-]{43}$/.test(rNew.token) && rNew.me.id === TEST_PREFIX + 'pB', rNew);
    // Part 4: Projects is invitation-only, so a design-only person with no project involvement gets just Design requests.
    check('areas returned for roles (no project invitation → no projects)',
      rNew.ok && rNew.areas.map(function (a) { return a.key; }).join(',') === 'design_requests', rNew.areas);
    var rReuse = verifyCode_({ email: emailB, code: codeB2 });
    check('code is one use only', !rReuse.ok, rReuse);
    var devB = readTable_('Devices').rows.filter(function (r) { return r.personId === TEST_PREFIX + 'pB'; })[0];
    check('only tokenHash stored', devB && devB.tokenHash !== rNew.token && devB.tokenHash.length === 64, devB);
    // Security batch 1 (L6): sign-in is logged (device id + label only) and the person gets a "New sign-in" email.
    var inLogs = readTable_('Log').rows.filter(function (r) { return r.action === 'auth.signin' && devB && r.targetId === devB.id; });
    check('auth.signin logged with the device id and label only (no code, token or email)',
      inLogs.length === 1 && inLogs[0].targetType === 'device' && inLogs[0].affectedPersonId === TEST_PREFIX + 'pB' &&
      inLogs[0].detail === 'label=' + TEST_PREFIX + 'phone', inLogs);
    var nB = noticesTo(emailB);
    check('new-device email: device label and time, no code or token',
      nB.length === 1 && nB[0].body.indexOf('Device: ' + TEST_PREFIX + 'phone') !== -1 && nB[0].body.indexOf('When: ') !== -1 &&
      nB[0].body.indexOf(codeB2) === -1 && nB[0].body.indexOf(rNew.token) === -1, nB);
    advance(CODE_RESEND_COOLDOWN_MS + 1000);

    // 6. Revoked token rejected.
    var tokB = rNew.token;
    var meB = me_({ token: tokB });
    check('valid token accepted by me', meB.ok && meB.me.email === emailB, meB);
    var so = signOut_({ token: tokB });
    var meB2 = me_({ token: tokB });
    check('signOut revokes server-side', so.ok, so);
    check('revoked token rejected', !meB2.ok && meB2.error === 'signed-out', meB2);
    var outLogs = readTable_('Log').rows.filter(function (r) { return r.action === 'auth.signout' && devB && r.targetId === devB.id; });
    check('auth.signout logged with the device id and label only',
      outLogs.length === 1 && outLogs[0].detail === 'label=' + TEST_PREFIX + 'phone', outLogs);

    // 7. Deactivated user token rejected.
    var sc = signIn(emailC);
    var tokC = sc.verify.token;
    var meC = me_({ token: tokC });
    check('elder signs in with all areas', meC.ok && meC.areas.length === AREAS.length, meC);
    var people = readTable_('People');
    var rowC = people.rows.filter(function (r) { return r.id === TEST_PREFIX + 'pC'; })[0];
    updateRow_(people, rowC, { active: false });
    var meC2 = me_({ token: tokC });
    check('deactivated user token rejected', !meC2.ok && meC2.error === 'signed-out', meC2);
    var sc2 = signIn(emailC);
    check('deactivated user cannot sign in', !sc2.verify.ok, sc2.verify);

    // Token expiry (sliding window).
    var sa = signIn(emailA);
    advance(TOKEN_SLIDING_MS + DAY_MS);
    var meExp = me_({ token: sa.verify.token });
    check('token past 90-day sliding window rejected', sa.verify.ok && !meExp.ok && meExp.error === 'signed-out', meExp);

    // Security batch 1 (L6): elder devices 30-day sliding / 90-day absolute; non-elders keep 90 / 180.
    TEST_MAIL_QUOTA = QUOTA_WARN_BELOW - 1;
    var sLife = signIn(emailLife);
    TEST_MAIL_QUOTA = 1500;
    check('new-device email skipped when the daily quota is low (the sign-in code itself still sent)',
      sLife.verify.ok && noticesTo(emailLife).length === 0 && !!lastCodeFor(emailLife), noticesTo(emailLife));
    var sMem = signIn(emailA);
    var devOf = function (pid) {
      return readTable_('Devices').rows.filter(function (d) { return d.personId === pid; })
        .sort(function (a, b) { return parseMs_(b.createdAt) - parseMs_(a.createdAt); })[0] || {};
    };
    var lifeDev = devOf(TEST_PREFIX + 'pLife');
    var memDev = devOf(TEST_PREFIX + 'pA');
    var spanDays = function (d) { return Math.round((parseMs_(d.expiresAt) - parseMs_(d.createdAt)) / DAY_MS); };
    check('new device expiresAt: elder +30 days, non-elder +90 days', spanDays(lifeDev) === 30 && spanDays(memDev) === 90,
      [spanDays(lifeDev), spanDays(memDev)]);
    advance(31 * DAY_MS);
    check('elder token idle past 30 days rejected; non-elder token still fine at 31 days',
      me_({ token: sLife.verify.token }).error === 'signed-out' && me_({ token: sMem.verify.token }).ok);
    var sLife2 = signIn(emailLife);
    check('expired elder device row pruned on the next sign-in', !findById_(readTable_('Devices').rows, lifeDev.id));
    var lifeOk = [];
    for (var w = 0; w < 4; w++) { advance(20 * DAY_MS); lifeOk.push(me_({ token: sLife2.verify.token }).ok); }
    advance(11 * DAY_MS);
    var lifeEnd = me_({ token: sLife2.verify.token });
    check('elder token used regularly still ends at 90 days (absolute)',
      lifeOk.every(Boolean) && lifeEnd.error === 'signed-out', [lifeOk, lifeEnd]);
    // L2: a device signed out between authenticate's lock-free read and its daily touch → signed-out, not a session.
    var sTouch = signIn(emailA);
    advance(TOKEN_TOUCH_MS + 60000);
    TEST_AUTH_BEFORE_TOUCH_ = function (dev) {
      var dt = readTable_('Devices');
      var drow = findById_(dt.rows, dev.id);
      if (drow) updateRow_(dt, drow, { revoked: true });
    };
    var meRace = me_({ token: sTouch.verify.token });
    TEST_AUTH_BEFORE_TOUCH_ = null;
    check('authenticate: device revoked before the touch → signed-out (no fall-through)',
      sTouch.verify.ok && meRace.error === 'signed-out', meRace);
    var peopleL = readTable_('People');
    updateRow_(peopleL, findById_(peopleL.rows, TEST_PREFIX + 'pLife'), { active: false });   // keep the elder count as before

    // 8. Formula-injection string escaped.
    var evil = ['=HYPERLINK("http://x","y")', '+1', '-1+1', '@SUM(A1)', ' \t=1+1'];
    check('safeCell_ prefixes formula starters',
      evil.every(function (s) { return safeCell_(s).charAt(0) === "'"; }) && safeCell_('Plain name') === 'Plain name',
      evil.map(function (s) { return safeCell_(s); }));
    var injRow = appendRow_('People', {
      id: TEST_PREFIX + 'inj', name: '=1+1', email: TEST_PREFIX + 'inj@example.test', roles: '',
      active: false, assignmentEmails: false, createdAt: now, updatedAt: now
    });
    flush_();
    var cell = getSheet_('People').getRange(injRow, 2);
    check('formula-injection string stored as text', cell.getFormula() === '' && String(cell.getDisplayValue()).indexOf('=1+1') !== -1,
      { formula: cell.getFormula(), display: cell.getDisplayValue() });
    check('label sanitized to 60 chars', sanitizeLabel_(new Array(100).join('ab') + '\n<x>').length <= LABEL_MAX);
    // Security batch 1 (L1): updateRow_ writes the whole row in one setValues, every value through safeCell_.
    var injT = readTable_('People');
    var injR = findById_(injT.rows, TEST_PREFIX + 'inj');
    updateRow_(injT, injR, { name: '@SUM(A1)', roles: 'design' });
    var injFresh = findById_(readTable_('People').rows, TEST_PREFIX + 'inj');
    var injNameCell = getSheet_('People').getRange(injR._row, TABS.People.indexOf('name') + 1);
    var injEmailCell = getSheet_('People').getRange(injR._row, TABS.People.indexOf('email') + 1);
    check('updateRow_: one-row write keeps other columns, escapes formulas in patched and unpatched cells',
      injFresh.roles === 'design' && injFresh.email === TEST_PREFIX + 'inj@example.test' && injFresh.active === 'FALSE' &&
      injNameCell.getFormula() === '' && String(injNameCell.getDisplayValue()).indexOf('@SUM(A1)') !== -1 &&
      injEmailCell.getFormula() === '' && injR.name === "'@SUM(A1)", injFresh);

    /* ---------------- Step 2: Home, preferences, People and roles ---------------- */
    // The last-elder guard only counts __test__ people while TEST_MODE is on (see otherActiveElders_).
    // P1 is stored as "elder"; P2 is stored with the legacy "pastor" role (Elder role merge, read as elder).
    var pP1 = TEST_PREFIX + 'pP1', pP2 = TEST_PREFIX + 'pP2', pM1 = TEST_PREFIX + 'pM1', pM2 = TEST_PREFIX + 'pM2';
    var pC = TEST_PREFIX + 'pC';
    var emailP1 = TEST_PREFIX + 'elder.p1@example.test';
    var emailP1b = TEST_PREFIX + 'elder.p1b@example.test';
    var emailP2 = TEST_PREFIX + 'elder.p2@example.test';
    var emailM1 = TEST_PREFIX + 'member.m1@example.test';
    var emailM2 = TEST_PREFIX + 'member.m2@example.test';
    var emailM2b = TEST_PREFIX + 'member.m2b@example.test';
    var emailN1 = TEST_PREFIX + 'new.n1@example.test';
    var now2 = isoNow_();
    [
      { id: pP1, name: TEST_PREFIX + 'Elder P1', email: emailP1, roles: 'elder' },
      { id: pP2, name: TEST_PREFIX + 'Elder P2', email: emailP2, roles: 'pastor' },   // legacy row
      { id: pM1, name: TEST_PREFIX + 'Member M1', email: emailM1, roles: '' },
      { id: pM2, name: TEST_PREFIX + 'Member M2', email: emailM2, roles: 'design' }
    ].forEach(function (p) {
      p.active = true; p.assignmentEmails = true; p.createdAt = now2; p.updatedAt = now2;
      appendRow_('People', p);
    });
    flush_();
    var tokP1 = signIn(emailP1).verify.token;
    var tokP2 = signIn(emailP2).verify.token;
    var tokM1 = signIn(emailM1).verify.token;
    var tokM2 = signIn(emailM2).verify.token;
    check('step 2 test people signed in', !!(tokP1 && tokP2 && tokM1 && tokM2));

    // getHome on empty data.
    var hEmpty = getHome_({ token: tokM1 });
    // Part 4: a no-role person with no project involvement gets no areas at all (Projects is invitation-only).
    check('getHome: no projects/tasks → zeros and null topProject (and no areas until invited)',
      hEmpty.ok && hEmpty.thisWeek.dueThisWeek === 0 && hEmpty.thisWeek.waiting === 0 && hEmpty.topProject === null &&
      hEmpty.me.id === pM1 && hEmpty.areas.length === 0 && hEmpty.device && !hEmpty.device.tokenHash, hEmpty);
    check('getHome without a valid token → signed-out', getHome_({ token: 'nope' }).error === 'signed-out');

    // getHome counts (Settings.timezone calendar days).
    var today = todayIn_(hubTimezone_());
    var day = function (n) { return addDaysYmd_(today, n); };
    appendRow_('Projects', { id: TEST_PREFIX + 'proj1', title: TEST_PREFIX + 'Project 1', notes: '', ownerId: pM1,
      dueDate: day(3), status: 'active', createdAt: now2, updatedAt: now2 });
    appendRow_('Projects', { id: TEST_PREFIX + 'proj2', title: TEST_PREFIX + 'Project 2', notes: '', ownerId: pP1,
      dueDate: day(1), status: 'archived', createdAt: now2, updatedAt: now2 });
    var order = 0;
    var task = function (id, proj, parent, status, due, opts) {
      opts = opts || {};
      appendRow_('Tasks', {
        id: TEST_PREFIX + id, projectId: TEST_PREFIX + proj, parentId: parent ? TEST_PREFIX + parent : '',
        title: TEST_PREFIX + id, notes: '', assigneeId: opts.assignee || pM1, notifiedAssigneeId: opts.assignee || pM1,
        dueDate: due, status: status, order: ++order, doneAt: status === 'done' ? now2 : '',
        deletedAt: opts.deleted ? now2 : '', createdAt: now2, updatedAt: now2
      });
    };
    task('t1', 'proj1', '', 'open', day(2));       // due
    task('t2', 'proj1', '', 'waiting', '');        // waiting, no date
    task('t3', 'proj1', '', 'open', day(-5));      // overdue → due
    task('t4', 'proj1', '', 'open', day(30));      // later
    task('t5', 'proj1', '', 'done', day(0));       // done
    task('t6', 'proj1', 't5', 'open', day(0));     // subtask of a done parent → not due
    task('t7', 'proj1', 't1', 'open', day(1));     // subtask → due
    task('t8', 'proj1', '', 'open', day(0), { deleted: true }); // soft-deleted
    task('t9', 'proj2', '', 'open', day(0));       // archived project
    task('t10', 'proj1', '', 'waiting', day(7));   // today+7 boundary → due and waiting
    task('t11', 'proj1', '', 'open', day(8));      // later
    task('t12', 'proj1', '', 'open', day(0), { assignee: pP2 }); // someone else's
    flush_();
    var hM1 = getHome_({ token: tokM1 });
    check('getHome dueThisWeek (open/waiting, ≤ today+7 incl. overdue, skips done-parent subtasks, deleted, archived)',
      hM1.ok && hM1.thisWeek.dueThisWeek === 4, hM1.thisWeek);
    check('getHome waiting count', hM1.ok && hM1.thisWeek.waiting === 2, hM1.thisWeek);
    check('getHome topProject with top-level progress',
      hM1.ok && hM1.topProject && hM1.topProject.id === TEST_PREFIX + 'proj1' && hM1.topProject.done === 1 &&
      hM1.topProject.total === 8 && hM1.topProject.progress === 0.125 && hM1.topProject.dueDate === day(3), hM1.topProject);
    var hM2 = getHome_({ token: tokM2 });
    check('getHome hides projects the person is not in', hM2.ok && hM2.topProject === null &&
      hM2.thisWeek.dueThisWeek === 0 && hM2.thisWeek.waiting === 0, hM2);

    // Non-elders are refused by every admin action (the design role is not enough either).
    var fSave = savePerson_({ token: tokM1, name: TEST_PREFIX + 'X', email: TEST_PREFIX + 'dup.x@example.test', roles: [] });
    check('non-elder savePerson refused (forbidden)', !fSave.ok && fSave.error === 'forbidden', fSave);
    var fRole = savePerson_({ token: tokM1, id: pM1, name: TEST_PREFIX + 'Member M1', email: emailM1, roles: ['elder'] });
    var m1Row = findById_(readTable_('People').rows, pM1);
    check('non-elder changing roles refused, row unchanged', fRole.error === 'forbidden' && m1Row.roles === '', fRole);
    var fOthers = [listPeopleAdmin_({ token: tokM1 }), deactivatePerson_({ token: tokM1, id: pM2 }),
      revokeDevice_({ token: tokM1, deviceId: TEST_PREFIX + 'x' }), listPeopleAdmin_({ token: tokM2 })];
    check('non-elder listPeopleAdmin / deactivatePerson / revokeDevice refused',
      fOthers.every(function (r) { return !r.ok && r.error === 'forbidden'; }), fOthers);

    // Elder role merge: a People row stored with the legacy "pastor" role is read as an elder.
    var allKeys = AREAS.map(function (a) { return a.key; }).join(',');
    var meP2 = me_({ token: tokP2 });
    check('stored "pastor" is read as elder: roles, all areas (incl. projects, design, calendar)',
      meP2.ok && meP2.me.roles.join(',') === 'elder' &&
      meP2.areas.map(function (a) { return a.key; }).join(',') === allKeys, meP2);
    var lpP2 = listPeopleAdmin_({ token: tokP2 });
    var lpP2Self = lpP2.ok ? findById_(lpP2.people, pP2) : null;
    check('stored "pastor" gets People and roles admin; admin view shows role elder',
      lpP2.ok && lpP2Self && lpP2Self.roles.join(',') === 'elder' && lpP2.roles.indexOf('pastor') === -1, lpP2Self);
    var dsP2 = listDesignRequests_({ token: tokP2 });
    var evP2 = listEvents_({ token: tokP2 });
    check('stored "pastor" gets Design requests (can change status) and Calendar (can edit)',
      dsP2.ok && dsP2.canChangeStatus === true && evP2.ok && evP2.canEdit === true, [dsP2.error, evP2.error]);
    var sPastorNew = savePerson_({ token: tokP1, name: TEST_PREFIX + 'X', email: TEST_PREFIX + 'dup.x@example.test', roles: ['pastor'] });
    var sPastorEdit = savePerson_({ token: tokP1, id: pM2, name: TEST_PREFIX + 'Member M2', email: emailM2, roles: ['design', 'Pastor'] });
    var rowsP = readTable_('People').rows;
    check('savePerson refuses "pastor" as an unknown role (add and edit); nothing written',
      sPastorNew.error === 'validation-error' && sPastorNew.field === 'roles' &&
      sPastorEdit.error === 'validation-error' && sPastorEdit.field === 'roles' &&
      findById_(rowsP, pM2).roles === 'design' &&
      !rowsP.some(function (r) { return normEmail_(r.email) === TEST_PREFIX + 'dup.x@example.test'; }), [sPastorNew, sPastorEdit]);

    // listPeopleAdmin (elder).
    var lp = listPeopleAdmin_({ token: tokP1 });
    var lpM1 = lp.ok ? findById_(lp.people, pM1) : null;
    var lpC = lp.ok ? findById_(lp.people, pC) : null;
    check('listPeopleAdmin returns people with devices',
      lp.ok && lpM1 && lpM1.devices.length >= 1 && typeof lpM1.devices[0].revoked === 'boolean' &&
      !!lpM1.devices[0].createdAt && !!lpM1.devices[0].lastSeenAt && lpM1.email === emailM1, lpM1);
    check('listPeopleAdmin includes inactive people, marked', lpC && lpC.active === false, lpC);
    check('listPeopleAdmin email quota status',
      lp.ok && typeof lp.emailQuota.remaining === 'number' && lp.emailQuota.warning === (lp.emailQuota.remaining < QUOTA_WARN_BELOW), lp.emailQuota);
    var everyone = lp.ok ? lp.roleAreas.filter(function (r) { return r.role === null; })[0] : null;
    check('listPeopleAdmin returns "What each role sees" from AREAS (elder first with all areas; no pastor role)',
      lp.ok && lp.roleAreas.length === ROLES.length + 1 && everyone && everyone.areas.length === 2 &&
      everyone.areas.every(function (a) { return a.inviteOnly === true; }) &&
      lp.roles.join(',') === 'elder,group_leader,design,calendar' &&
      !lp.roleAreas.some(function (r) { return r.role === 'pastor'; }) &&
      lp.roleAreas[0].role === 'elder' && lp.roleAreas[0].areas.length === AREAS.length &&
      lp.roleAreas[0].areas.every(function (a) { return !a.inviteOnly; }), lp.roleAreas);
    var lpJson = JSON.stringify(lp);
    check('listPeopleAdmin never exposes token hashes', lpJson.indexOf('tokenHash') === -1 &&
      readTable_('Devices').rows.every(function (d) { return !d.tokenHash || lpJson.indexOf(d.tokenHash) === -1; }));

    // savePerson: add + validation.
    var sNoName = savePerson_({ token: tokP1, name: '   ', email: emailN1, roles: [] });
    var sBadRole = savePerson_({ token: tokP1, name: TEST_PREFIX + 'New N1', email: emailN1, roles: ['calendar', 'admin'] });
    var sBadEmail = savePerson_({ token: tokP1, name: TEST_PREFIX + 'New N1', email: 'not-an-email', roles: [] });
    check('savePerson validates name, email and roles',
      sNoName.error === 'validation-error' && sBadRole.error === 'validation-error' && sBadEmail.error === 'validation-error',
      [sNoName, sBadRole, sBadEmail]);
    var sNew = savePerson_({ token: tokP1, name: '  ' + TEST_PREFIX + 'New   N1 ', email: '  ' + emailN1.toUpperCase() + ' ',
      roles: ['calendar', 'calendar'] });
    var n1Id = sNew.ok ? sNew.person.id : '';
    check('savePerson adds a person (email normalized, roles deduped, active)',
      sNew.ok && sNew.person.email === emailN1 && sNew.person.name === TEST_PREFIX + 'New N1' &&
      sNew.person.roles.join(',') === 'calendar' && sNew.person.active === true, sNew);

    // Duplicate emails (active row, inactive row, and on edit), case-insensitive.
    var d1 = savePerson_({ token: tokP1, name: TEST_PREFIX + 'Dup', email: emailA.toUpperCase(), roles: [] });
    var d2 = savePerson_({ token: tokP1, name: TEST_PREFIX + 'Dup', email: emailC, roles: [] });
    var d3 = savePerson_({ token: tokP1, id: n1Id, name: TEST_PREFIX + 'New N1', email: emailM2, roles: ['calendar'] });
    check('duplicate email rejected (active row)', d1.error === 'validation-error', d1);
    check('duplicate email rejected (inactive row)', d2.error === 'validation-error', d2);
    check('duplicate email rejected on edit', d3.error === 'validation-error', d3);
    check('no duplicate rows written', readTable_('People').rows.filter(function (r) {
      return normEmail_(r.email) === emailA;
    }).length === 1);
    var nLogs = readTable_('Log').rows.filter(function (r) { return r.targetId === n1Id; });
    check('savePerson logged as targetType person, no email in detail', nLogs.length >= 1 && nLogs.every(function (r) {
      return r.targetType === 'person' && r.actorId === pP1 && r.detail.indexOf('@') === -1;
    }), nLogs);
    check('savePerson on unknown id → not-found',
      savePerson_({ token: tokP1, id: TEST_PREFIX + 'ghost', name: 'x', email: TEST_PREFIX + 'dup.x@example.test', roles: [] }).error === 'not-found');

    // updatePreferences: only ever the caller's own row.
    var up = updatePreferences_({ token: tokM1, id: pM2, personId: pM2, assignmentEmails: false });
    var rowsNow = readTable_('People').rows;
    check('updatePreferences cannot change another person\'s setting',
      up.ok && up.me.id === pM1 && up.me.assignmentEmails === false &&
      bool_(findById_(rowsNow, pM1).assignmentEmails) === false && bool_(findById_(rowsNow, pM2).assignmentEmails) === true, up);
    var upBad = updatePreferences_({ token: tokM1, assignmentEmails: 'false' });
    check('updatePreferences requires a boolean', upBad.error === 'validation-error', upBad);
    var upBack = updatePreferences_({ token: tokM1, assignmentEmails: true });
    check('updatePreferences turns emails back on', upBack.ok && upBack.me.assignmentEmails === true, upBack);

    // Last-elder guard, part 1: the stored-"pastor" person (P2) counts as an elder.
    var demoteP1a = savePerson_({ token: tokP1, id: pP1, name: TEST_PREFIX + 'Elder P1', email: emailP1, roles: [] });
    check('elder may self-demote while a stored-"pastor" elder remains (legacy row counts as an elder)', demoteP1a.ok, demoteP1a);
    check('demoted elder loses admin access immediately', listPeopleAdmin_({ token: tokP1 }).error === 'forbidden');
    var lastP2 = savePerson_({ token: tokP2, id: pP2, name: TEST_PREFIX + 'Elder P2', email: emailP2, roles: ['design'] });
    var offP2 = savePerson_({ token: tokP2, id: pP2, name: TEST_PREFIX + 'Elder P2', email: emailP2, roles: ['elder'], active: false });
    var deactP2 = deactivatePerson_({ token: tokP2, id: pP2 });
    var deactP2Prev = deactivatePerson_({ token: tokP2, id: pP2, preview: true });
    check('last-elder guard protects a stored-"pastor" person who is the only elder (demote, deactivate, preview)',
      lastP2.error === 'cannot-remove-last-elder' && offP2.error === 'cannot-remove-last-elder' &&
      deactP2.error === 'cannot-remove-last-elder' && deactP2Prev.error === 'cannot-remove-last-elder',
      [lastP2, offP2, deactP2, deactP2Prev]);
    var p2Row = findById_(readTable_('People').rows, pP2);
    check('refused change leaves the legacy row untouched', bool_(p2Row.active) && p2Row.roles === 'pastor', p2Row);
    var reP1 = savePerson_({ token: tokP2, id: pP1, name: TEST_PREFIX + 'Elder P1', email: emailP1, roles: ['elder'] });
    var normP2 = savePerson_({ token: tokP2, id: pP2, name: TEST_PREFIX + 'Elder P2', email: emailP2, roles: ['elder'] });
    var p2Norm = findById_(readTable_('People').rows, pP2);
    var p2Logs = readTable_('Log').rows.filter(function (r) { return r.targetId === pP2 && r.action === 'person.update'; });
    check('savePerson writes back only normalized roles (stored "pastor" → "elder") and logs it',
      reP1.ok && normP2.ok && normP2.person.roles.join(',') === 'elder' && p2Norm.roles === 'elder' &&
      p2Logs.some(function (r) { return r.detail.indexOf('roles normalized=elder') !== -1; }), [normP2, p2Norm.roles, p2Logs]);

    // Last-elder guard, part 2.
    var demoteP2 = savePerson_({ token: tokP2, id: pP2, name: TEST_PREFIX + 'Elder P2', email: emailP2, roles: [] });
    check('elder may self-demote while another active elder remains', demoteP2.ok, demoteP2);
    check('demoted elder (P2) loses admin access immediately', listPeopleAdmin_({ token: tokP2 }).error === 'forbidden');
    var demoteP1 = savePerson_({ token: tokP1, id: pP1, name: TEST_PREFIX + 'Elder P1', email: emailP1, roles: ['design'] });
    check('last-elder self-demotion refused (cannot-remove-last-elder)', demoteP1.error === 'cannot-remove-last-elder', demoteP1);
    var offP1 = savePerson_({ token: tokP1, id: pP1, name: TEST_PREFIX + 'Elder P1', email: emailP1, roles: ['elder'], active: false });
    var deactP1 = deactivatePerson_({ token: tokP1, id: pP1 });
    var deactP1Prev = deactivatePerson_({ token: tokP1, id: pP1, preview: true });
    check('last elder cannot be deactivated (savePerson, deactivatePerson, preview)',
      offP1.error === 'cannot-remove-last-elder' && deactP1.error === 'cannot-remove-last-elder' &&
      deactP1Prev.error === 'cannot-remove-last-elder', [offP1, deactP1, deactP1Prev]);
    var p1Row = findById_(readTable_('People').rows, pP1);
    check('last elder row unchanged', bool_(p1Row.active) && p1Row.roles === 'elder', p1Row);

    // Email edit: invalidates pending codes, revokes devices.
    var pend = requestCode_({ email: emailM2 });
    var hashM2 = hmac_('email:' + emailM2);
    var unusedM2 = function () {
      return readTable_('Codes').rows.filter(function (r) { return r.emailHash === hashM2 && !r.usedAt; }).length;
    };
    var pendingBefore = unusedM2();
    var eM2 = savePerson_({ token: tokP1, id: pM2, name: TEST_PREFIX + 'Member M2', email: emailM2b, roles: ['design'] });
    check('email edit invalidates pending codes', pend.ok && pendingBefore === 1 && eM2.ok && unusedM2() === 0,
      { pend: pend, before: pendingBefore, edit: eM2 });
    check('email edit revokes the person\'s devices', me_({ token: tokM2 }).error === 'signed-out');
    advance(CODE_RESEND_COOLDOWN_MS + 1000);
    var tokP1Other = signIn(emailP1).verify.token;
    var eP1 = savePerson_({ token: tokP1, id: pP1, name: TEST_PREFIX + 'Elder P1', email: emailP1b, roles: ['elder'] });
    check('own email edit keeps this device and revokes other devices',
      eP1.ok && me_({ token: tokP1 }).ok && me_({ token: tokP1Other }).error === 'signed-out', eP1);

    // deactivatePerson.
    var prev = deactivatePerson_({ token: tokP1, id: pM1, preview: true });
    check('deactivate preview returns counts and changes nothing',
      prev.ok && prev.preview === true && prev.activeOwnedProjects === 1 && prev.openAssignedTasks === 8 && me_({ token: tokM1 }).ok, prev);
    var dM1 = deactivatePerson_({ token: tokP1, id: pM1 });
    check('deactivatePerson returns {activeOwnedProjects, openAssignedTasks}',
      dM1.ok && dM1.activeOwnedProjects === 1 && dM1.openAssignedTasks === 8, dM1);
    var m1After = findById_(readTable_('People').rows, pM1);
    check('deactivated person row kept with active FALSE', m1After && !bool_(m1After.active), m1After);
    check('deactivation revokes all devices immediately', me_({ token: tokM1 }).error === 'signed-out' &&
      readTable_('Devices').rows.filter(function (d) { return d.personId === pM1; }).every(function (d) { return bool_(d.revoked); }));
    check('deactivatePerson on unknown id → not-found', deactivatePerson_({ token: tokP1, id: TEST_PREFIX + 'ghost' }).error === 'not-found');

    // revokeDevice.
    var tokN1 = signIn(emailN1).verify.token;
    var devN1 = readTable_('Devices').rows.filter(function (d) { return d.personId === n1Id && !bool_(d.revoked); })[0];
    var rv = devN1 ? revokeDevice_({ token: tokP1, deviceId: devN1.id }) : { ok: false, error: 'no device' };
    check('revokeDevice signs that device out', !!tokN1 && rv.ok && rv.device.revoked === true && me_({ token: tokN1 }).error === 'signed-out', rv);
    // (Security batch 1: the device's auth.signin row has the same targetId, so filter on the action.)
    var rvLogs = devN1 ? readTable_('Log').rows.filter(function (r) { return r.targetId === devN1.id && r.action === 'device.revoke'; }) : [];
    check('revokeDevice logged as targetType device', rvLogs.length === 1 && rvLogs[0].targetType === 'device' &&
      rvLogs[0].affectedPersonId === n1Id, rvLogs);
    check('revokeDevice on unknown id → not-found', revokeDevice_({ token: tokP1, deviceId: TEST_PREFIX + 'ghost' }).error === 'not-found');

    // Security batch 1 (L6): self-service devices. N1 has the calendar role only (not an elder).
    var tokN1b = signIn(emailN1).verify.token;
    check('revoked device rows are pruned on the next sign-in', !!devN1 && !findById_(readTable_('Devices').rows, devN1.id));
    var tokN1c = signIn(emailN1).verify.token;
    var myDev = listMyDevices_({ token: tokN1b });
    var otherN1 = myDev.ok ? myDev.devices.filter(function (x) { return !x.current; })[0] : null;
    check('listMyDevices: own live devices only, this device first, no token hashes',
      myDev.ok && myDev.devices.length === 2 && myDev.devices[0].current === true && !!otherN1 &&
      JSON.stringify(myDev).indexOf('tokenHash') === -1 && myDev.devices.every(function (x) { return !x.revoked; }), myDev);
    check('listMyDevices without a valid token → signed-out', listMyDevices_({ token: 'nope' }).error === 'signed-out');
    var p1Dev = devOf(pP1);
    var rvOther = revokeDevice_({ token: tokN1b, deviceId: p1Dev.id });
    check('non-elder cannot sign out someone else\'s device (forbidden, same as an unknown id)',
      rvOther.error === 'forbidden' && me_({ token: tokP1 }).ok &&
      revokeDevice_({ token: tokN1b, deviceId: TEST_PREFIX + 'ghost' }).error === 'forbidden', rvOther);
    var rvOwn = otherN1 ? revokeDevice_({ token: tokN1b, deviceId: otherN1.id }) : { ok: false };
    check('anyone can sign out their own other device from Me',
      rvOwn.ok && rvOwn.signedOutSelf === false && me_({ token: tokN1c }).error === 'signed-out' && me_({ token: tokN1b }).ok, rvOwn);

    /* ---------------- Part 4: Projects invitation-only, Design requests, Calendar ---------------- */
    var pG = TEST_PREFIX + 'pG', pDs = TEST_PREFIX + 'pDs', pDs2 = TEST_PREFIX + 'pDs2', pDs3 = TEST_PREFIX + 'pDs3';
    var emailDs3 = TEST_PREFIX + 'design.ds3@example.test';
    var pCal = TEST_PREFIX + 'pCal', pE = TEST_PREFIX + 'pE';
    var emailG = TEST_PREFIX + 'leader.g@example.test';
    var emailDs = TEST_PREFIX + 'design.ds@example.test';
    var emailDs2 = TEST_PREFIX + 'design.ds2@example.test';
    var emailCal = TEST_PREFIX + 'calendar.cal@example.test';
    var emailE = TEST_PREFIX + 'elder.e@example.test';
    var now4 = isoNow_();
    [
      { id: pG, name: TEST_PREFIX + 'Leader G', email: emailG, roles: 'group_leader' },
      { id: pDs, name: TEST_PREFIX + 'Design Ds', email: emailDs, roles: 'design' },
      { id: pDs2, name: TEST_PREFIX + 'Design Ds2', email: emailDs2, roles: 'design' },
      { id: pDs3, name: TEST_PREFIX + 'Design Ds3', email: emailDs3, roles: 'design' },
      { id: pCal, name: TEST_PREFIX + 'Calendar Cal', email: emailCal, roles: 'calendar' },
      { id: pE, name: TEST_PREFIX + 'Elder E', email: emailE, roles: 'elder' }
    ].forEach(function (p) {
      p.active = true; p.assignmentEmails = true; p.createdAt = now4; p.updatedAt = now4;
      appendRow_('People', p);
    });
    flush_();
    var sG = signIn(emailG);
    var tokG = sG.verify.token;
    var tokDs = signIn(emailDs).verify.token;
    var tokDs2 = signIn(emailDs2).verify.token;
    var tokDs3 = signIn(emailDs3).verify.token;
    var tokCal = signIn(emailCal).verify.token;
    var tokE = signIn(emailE).verify.token;
    check('part 4 test people signed in', !!(tokG && tokDs && tokDs2 && tokCal && tokE));
    var keysOf = function (areas) { return (areas || []).map(function (a) { return a.key; }).join(','); };

    // Projects invitation-only.
    check('verifyCode: group leader with no project involvement → no projects/updates',
      sG.verify.ok && keysOf(sG.verify.areas) === 'community_groups', sG.verify.areas);
    var meG0 = me_({ token: tokG });
    var hG0 = getHome_({ token: tokG });
    check('me + getHome: areas exclude projects/updates for an uninvited person',
      keysOf(meG0.areas) === 'community_groups' && keysOf(hG0.areas) === 'community_groups', [meG0.areas, hG0.areas]);
    check('elder gets projects/updates without an invitation',
      keysOf(me_({ token: tokE }).areas) === 'projects,updates,shepherding,community_groups,design_requests,calendar,journey_class,preaching');
    appendRow_('Projects', { id: TEST_PREFIX + 'proj4', title: TEST_PREFIX + 'Project 4', notes: '', ownerId: pP1,
      dueDate: '', status: 'active', createdAt: now4, updatedAt: now4 });
    task('t20', 'proj2', '', 'open', '', { assignee: pG });                  // proj2 is archived
    task('t21', 'proj4', '', 'open', '', { assignee: pG, deleted: true });   // soft-deleted
    flush_();
    check('task in an archived project, or a deleted task, is not an invitation',
      keysOf(me_({ token: tokG }).areas) === 'community_groups' && !hasProjectAccess_(findById_(readTable_('People').rows, pG)));
    task('t22', 'proj4', '', 'open', day(2), { assignee: pG });
    flush_();
    var meG1 = me_({ token: tokG });
    var hG1 = getHome_({ token: tokG });
    check('assigned a task in a live project → me + getHome areas include projects and updates',
      keysOf(meG1.areas) === 'projects,updates,community_groups' && keysOf(hG1.areas) === 'projects,updates,community_groups',
      [meG1.areas, hG1.areas]);
    var calBefore = keysOf(me_({ token: tokCal }).areas);
    appendRow_('Projects', { id: TEST_PREFIX + 'proj5', title: TEST_PREFIX + 'Project 5', notes: '', ownerId: pCal,
      dueDate: '', status: 'done', createdAt: now4, updatedAt: now4 });
    flush_();
    check('owning a non-archived (done) project is an invitation',
      calBefore === 'calendar' && keysOf(me_({ token: tokCal }).areas) === 'projects,updates,calendar', calBefore);

    // Design requests: area access.
    var dF = listDesignRequests_({ token: tokG });
    check('listDesignRequests refused (forbidden) without an area role', !dF.ok && dF.error === 'forbidden', dF);
    var dF2 = [saveDesignRequest_({ token: tokG, title: TEST_PREFIX + 'x' }),
      updateDesignStatus_({ token: tokG, id: TEST_PREFIX + 'x', take: true }),
      deleteDesignRequest_({ token: tokG, id: TEST_PREFIX + 'x' })];
    check('save/update/delete design refused (forbidden) without an area role',
      dF2.every(function (r) { return !r.ok && r.error === 'forbidden'; }), dF2);
    check('listDesignRequests without a valid token → signed-out', listDesignRequests_({ token: 'nope' }).error === 'signed-out');

    // Design requests: validation.
    var dBad = [
      saveDesignRequest_({ token: tokDs, title: '   ' }),
      saveDesignRequest_({ token: tokDs, title: TEST_PREFIX + 'x', neededBy: '2026-02-30' }),
      saveDesignRequest_({ token: tokDs, title: TEST_PREFIX + 'x', assigneeId: pM1 }),          // pM1 is inactive
      saveDesignRequest_({ token: tokDs, title: TEST_PREFIX + 'x', fileLinks: 'javascript:alert(1)' }),
      saveDesignRequest_({ token: tokDs, title: TEST_PREFIX + 'x', status: 'archived' })
    ];
    check('saveDesignRequest validates title, neededBy, assignee, links, status',
      dBad.every(function (r) { return !r.ok && r.error === 'validation-error'; }), dBad);

    // Design requests: create by a design person.
    var dNew = saveDesignRequest_({ token: tokDs, title: TEST_PREFIX + 'Slides', details: '=HYPERLINK("http://x","y")',
      neededBy: day(5), fileLinks: 'https://example.org/a\n\n  https://example.org/b  ', requesterId: pP1 });
    var dId = dNew.ok ? dNew.request.id : '';
    check('saveDesignRequest by a design person works (requester = caller, status open)',
      dNew.ok && dNew.request.requesterId === pDs && dNew.request.requesterName === TEST_PREFIX + 'Design Ds' &&
      dNew.request.status === 'open' && dNew.request.neededBy === day(5) && dNew.request.fileLinks.length === 2 &&
      dNew.request.canEdit === true && dNew.request.canDelete === true, dNew);
    var dRow = findById_(readTable_('DesignRequests').rows, dId);
    var dCell = dRow ? getSheet_('DesignRequests').getRange(dRow._row, TABS.DesignRequests.indexOf('details') + 1) : null;
    check('design request details stored as text (formula escaped)', dCell && dCell.getFormula() === '',
      dCell ? dCell.getFormula() : 'no row');
    advance(1000);
    var dNew2 = saveDesignRequest_({ token: tokDs, title: TEST_PREFIX + 'Bulletin', assigneeId: pDs });
    check('create with an assignee starts as taken', dNew2.ok && dNew2.request.status === 'taken' &&
      dNew2.request.assigneeName === TEST_PREFIX + 'Design Ds', dNew2);

    // Edit / take / status.
    var dEdit = saveDesignRequest_({ token: tokDs2, id: dId, title: TEST_PREFIX + 'Hijack' });
    check('design person who is not requester/assignee cannot edit (forbidden)', dEdit.error === 'forbidden', dEdit);
    var dTake = updateDesignStatus_({ token: tokDs2, id: dId, take: true, title: TEST_PREFIX + 'ignored', details: 'ignored' });
    check('take it: assigns caller + status taken; other fields ignored (whitelist)',
      dTake.ok && dTake.request.assigneeId === pDs2 && dTake.request.status === 'taken' &&
      dTake.request.title === TEST_PREFIX + 'Slides' && dTake.request.details === dNew.request.details, dTake);
    var dEdit2 = saveDesignRequest_({ token: tokDs2, id: dId, title: TEST_PREFIX + 'Slides v2', assigneeId: pDs2,
      status: 'done', neededBy: '', fileLinks: ['https://example.org/c'] });
    check('assignee can edit (incl. status)', dEdit2.ok && dEdit2.request.title === TEST_PREFIX + 'Slides v2' &&
      dEdit2.request.status === 'done' && dEdit2.request.neededBy === '' && dEdit2.request.fileLinks.join() === 'https://example.org/c', dEdit2);
    var dStatusBad = updateDesignStatus_({ token: tokDs, id: dId, status: 'nope' });
    var dNothing = updateDesignStatus_({ token: tokDs, id: dId });
    check('updateDesignStatus validates status and needs a change',
      dStatusBad.error === 'validation-error' && dNothing.error === 'validation-error', [dStatusBad, dNothing]);
    var dReopen = updateDesignStatus_({ token: tokE, id: dId, status: 'open', assigneeId: '' });
    check('elder can change status and unassign', dReopen.ok && dReopen.request.status === 'open' && dReopen.request.assigneeId === '', dReopen);

    // Security batch 1 (M2): outsiders (design, not requester / assignee / elder) may only take open + unassigned requests.
    var dM = saveDesignRequest_({ token: tokDs, title: TEST_PREFIX + 'Poster' });
    var dmId = dM.ok ? dM.request.id : TEST_PREFIX + 'missing';
    var dmTake = updateDesignStatus_({ token: tokDs2, id: dmId, take: true });
    var dmGrab = [
      updateDesignStatus_({ token: tokDs3, id: dmId, take: true }),
      updateDesignStatus_({ token: tokDs3, id: dmId, assigneeId: pDs3 }),
      updateDesignStatus_({ token: tokDs3, id: dmId, assigneeId: '' }),
      updateDesignStatus_({ token: tokDs3, id: dmId, status: 'done' })
    ];
    var dmRow = findById_(readTable_('DesignRequests').rows, dmId) || {};
    check('outsider cannot take, reassign, unassign or change status of a request someone has (forbidden; row unchanged)',
      dmTake.ok && dmGrab.every(function (r) { return r.error === 'forbidden'; }) && dmRow.assigneeId === pDs2 &&
      dmRow.status === 'taken', dmGrab);
    var dmReq = updateDesignStatus_({ token: tokDs, id: dmId, assigneeId: pDs3 });          // requester reassigns
    var dmAsg = updateDesignStatus_({ token: tokDs3, id: dmId, assigneeId: pDs2 });         // current assignee hands on
    check('requester and current assignee may reassign',
      dmReq.ok && dmReq.request.assigneeId === pDs3 && dmAsg.ok && dmAsg.request.assigneeId === pDs2, [dmReq, dmAsg]);
    var dmOpenAssigned = updateDesignStatus_({ token: tokE, id: dmId, status: 'open' });     // open but still assigned
    var dmTake2 = updateDesignStatus_({ token: tokDs3, id: dmId, take: true });
    var dmDone = updateDesignStatus_({ token: tokE, id: dmId, status: 'done', assigneeId: '' });   // unassigned but done
    var dmTake3 = updateDesignStatus_({ token: tokDs3, id: dmId, take: true });
    var dmReopen = updateDesignStatus_({ token: tokE, id: dmId, status: 'open' });             // open and unassigned
    var dmTake4 = updateDesignStatus_({ token: tokDs3, id: dmId, take: true });
    check('outsider take needs open AND unassigned (assigned-but-open and unassigned-but-done refused)',
      dmOpenAssigned.ok && dmTake2.error === 'forbidden' && dmDone.ok && dmTake3.error === 'forbidden' &&
      dmReopen.ok && dmTake4.ok && dmTake4.request.assigneeId === pDs3 && dmTake4.request.status === 'taken',
      [dmTake2, dmTake3, dmTake4]);
    deleteDesignRequest_({ token: tokE, id: dmId });
    var dHttp = saveDesignRequest_({ token: tokDs, title: TEST_PREFIX + 'x', fileLinks: 'http://example.org/plain' });
    check('design links must be https:// (plain http refused)', dHttp.error === 'validation-error' && dHttp.field === 'fileLinks', dHttp);

    // List.
    var dList = listDesignRequests_({ token: tokE });
    var dMine = dList.ok ? dList.requests.filter(function (r) { return r.title.indexOf(TEST_PREFIX) === 0; }) : [];
    check('listDesignRequests: newest first, names resolved',
      dList.ok && dMine.length === 2 && dMine[0].id === dNew2.request.id && dMine[1].id === dId &&
      dMine[0].assigneeName === TEST_PREFIX + 'Design Ds' && dMine[1].canEdit === true && dMine[1].canDelete === true, dMine);
    var dListDs2 = listDesignRequests_({ token: tokDs2 });
    var dDs2View = dListDs2.ok ? findById_(dListDs2.requests, dId) : null;
    check('design person who is not requester/assignee sees canEdit/canDelete false (elder sees true)',
      dDs2View && dDs2View.canEdit === false && dDs2View.canDelete === false, dDs2View);
    var dsIdx = dList.ok ? dList.assignees.map(function (a) { return a.id; }) : [];
    check('assignee picker: active people, design team first, no emails or inactive people',
      dList.ok && dsIdx.indexOf(pDs) !== -1 && dsIdx.indexOf(pM1) === -1 &&
      dsIdx.indexOf(pDs) < dsIdx.indexOf(pE) && JSON.stringify(dList).indexOf('"email"') === -1 &&
      dList.assignees.every(function (a, i, arr) { return i === 0 || !(a.design && !arr[i - 1].design); }), dList.assignees);

    // Delete.
    var dDelF = deleteDesignRequest_({ token: tokDs2, id: dId });   // design, not requester, not elder
    check('deleteDesignRequest by a non-requester non-elder refused (forbidden)', dDelF.error === 'forbidden', dDelF);
    var dDel = deleteDesignRequest_({ token: tokDs, id: dId });     // requester
    var dDelE = deleteDesignRequest_({ token: tokE, id: dNew2.request.id }); // elder, not requester
    var dAfter = listDesignRequests_({ token: tokDs });
    var dRowAfter = findById_(readTable_('DesignRequests').rows, dId);
    check('requester and elder can soft-delete; list excludes; row kept with deletedAt',
      dDel.ok && dDelE.ok && dAfter.ok && dAfter.requests.every(function (r) { return r.id !== dId && r.id !== dNew2.request.id; }) &&
      dRowAfter && !!dRowAfter.deletedAt, [dDel, dDelE]);
    check('deleted request → not-found on edit/status/delete',
      saveDesignRequest_({ token: tokDs, id: dId, title: TEST_PREFIX + 'x' }).error === 'not-found' &&
      updateDesignStatus_({ token: tokDs, id: dId, take: true }).error === 'not-found' &&
      deleteDesignRequest_({ token: tokDs, id: dId }).error === 'not-found');
    var dLogs = readTable_('Log').rows.filter(function (r) { return r.targetId === dId; });
    check('design changes logged as targetType design with title only (no details/links/emails)',
      dLogs.length >= 5 && dLogs.every(function (r) {
        return r.targetType === 'design' && r.detail.indexOf('HYPERLINK') === -1 && r.detail.indexOf('example.org') === -1 &&
          r.detail.indexOf('@') === -1;
      }), dLogs);

    // Calendar.
    var eF = listEvents_({ token: tokG });
    check('listEvents refused (forbidden) without an area role', !eF.ok && eF.error === 'forbidden', eF);
    var eDesign = saveEvent_({ token: tokDs, title: TEST_PREFIX + 'Design event', date: day(1) });
    check('saveEvent without the elder or calendar role refused (forbidden)', !eDesign.ok && eDesign.error === 'forbidden', eDesign);
    var eElder = saveEvent_({ token: tokE, title: TEST_PREFIX + 'Elder event', date: day(1) });
    check('saveEvent by an elder works', eElder.ok && eElder.event.createdBy === pE, eElder);
    var eElderDel = eElder.ok ? deleteEvent_({ token: tokE, id: eElder.event.id }) : eElder;
    check('deleteEvent by an elder works', eElderDel.ok, eElderDel);
    advance(1000);
    var eBad = [
      saveEvent_({ token: tokCal, title: ' ', date: day(1) }),
      saveEvent_({ token: tokCal, title: TEST_PREFIX + 'x', date: '12/25/2026' }),
      saveEvent_({ token: tokCal, title: TEST_PREFIX + 'x', date: day(1), startTime: '25:00' }),
      saveEvent_({ token: tokCal, title: TEST_PREFIX + 'x', date: day(1), startTime: '10:00', endTime: '09:30' }),
      saveEvent_({ token: tokCal, title: TEST_PREFIX + 'x', date: day(1), endTime: '09:30' })
    ];
    check('saveEvent validates title, date, times, end ≥ start',
      eBad.every(function (r) { return !r.ok && r.error === 'validation-error'; }), eBad);
    var ev = function (title, d, s, e) {
      var r = saveEvent_({ token: tokCal, title: TEST_PREFIX + title, date: d, startTime: s || '', endTime: e || '',
        location: TEST_PREFIX + 'Hall', notes: '' });
      advance(1000);
      return r;
    };
    var e1 = ev('Afternoon', day(1), '14:00', '15:30');
    var e2 = ev('Morning', day(1), '09:00', '');
    var e3 = ev('All day', day(1));
    var eOld = ev('Too old', day(-8), '10:00');
    var eEdge = ev('Week ago', day(-7));
    var eGone = ev('Deleted', day(2));
    var eFar = ev('Far ahead', day(70), '18:00');
    check('saveEvent by a calendar-role person works',
      e1.ok && e1.event.createdBy === pCal && e1.event.startTime === '14:00' && e1.event.endTime === '15:30' &&
      e1.event.date === day(1) && e3.ok && e3.event.startTime === '', e1);
    var eDelG = deleteEvent_({ token: tokG, id: eGone.event.id });
    check('deleteEvent without the elder or calendar role refused (forbidden)', eDelG.error === 'forbidden', eDelG);
    var eDel = deleteEvent_({ token: tokCal, id: eGone.event.id });
    check('deleteEvent by a calendar-role person works', eDel.ok, eDel);
    var eEdit = saveEvent_({ token: tokP1, id: e1.event.id, title: TEST_PREFIX + 'Afternoon v2', date: day(1),
      startTime: '14:00', endTime: '16:00', location: '', notes: '=1+1' });
    check('elder can edit an event', eEdit.ok && eEdit.event.title === TEST_PREFIX + 'Afternoon v2' && eEdit.event.endTime === '16:00', eEdit);
    var eList = listEvents_({ token: tokE });
    var eIds = eList.ok ? eList.events.filter(function (e) { return e.title.indexOf(TEST_PREFIX) === 0; })
      .map(function (e) { return e.id; }) : [];
    check('listEvents excludes soft-deleted and old events (keeps today − 7)',
      eList.ok && eIds.indexOf(eOld.event.id) === -1 && eIds.indexOf(eGone.event.id) === -1 &&
      eIds.indexOf(eEdge.event.id) !== -1 && eList.today === today && eList.canEdit === true, eIds);
    check('listEvents default window ends at today + 62 (event at +70 left out)',
      eList.ok && eIds.indexOf(eFar.event.id) === -1 && eList.from === day(-7) && eList.to === day(62), eList.to);
    var eRange = listEvents_({ token: tokE, from: day(60), to: day(75) });
    var eRangeIds = eRange.ok ? eRange.events.map(function (e) { return e.id; }) : [];
    check('listEvents from/to returns an event inside the range and not one outside it',
      eRange.ok && eRangeIds.indexOf(eFar.event.id) !== -1 && eRangeIds.indexOf(e1.event.id) === -1 &&
      eRange.from === day(60) && eRange.to === day(75) && eRange.today === today, eRangeIds);
    var eRangeBad = [
      listEvents_({ token: tokE, from: day(1) }),
      listEvents_({ token: tokE, from: day(5), to: day(1) }),
      listEvents_({ token: tokE, from: '2026-13-01', to: day(1) }),
      listEvents_({ token: tokE, from: day(0), to: day(400) })
    ];
    check('listEvents rejects a half, reversed, malformed or over-long range',
      eRangeBad.every(function (r) { return !r.ok && r.error === 'validation-error'; }), eRangeBad);
    var eRangeF = listEvents_({ token: tokG, from: day(60), to: day(75) });
    check('listEvents with a range still refused (forbidden) without an area role',
      !eRangeF.ok && eRangeF.error === 'forbidden', eRangeF);
    check('listEvents sorted by date, then startTime (all-day first), then createdAt',
      eIds.join(',') === [eEdge.event.id, e3.event.id, e2.event.id, e1.event.id].join(','), eIds);
    check('calendar role sees canEdit', listEvents_({ token: tokCal }).canEdit === true);
    var eLogs = readTable_('Log').rows.filter(function (r) { return r.targetId === e1.event.id; });
    check('event changes logged as targetType event, no notes in detail',
      eLogs.length === 2 && eLogs.every(function (r) { return r.targetType === 'event' && r.detail.indexOf('=1+1') === -1; }), eLogs);

    /* ---------------- Planning Center feed (fetch seam: fixture pages + fake credentials, no network) ---------------- */
    var tzPc = hubTimezone_();
    // Expected local date/time worked out independently of mapPcInstance_: shift the UTC instant by the zone offset.
    var localOf = function (iso) {
      var z = /^([+-])(\d{2})(\d{2})$/.exec(Utilities.formatDate(new Date(iso), tzPc, 'Z'));
      var off = z ? (z[1] === '-' ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3])) : 0;
      var s = new Date(new Date(iso).getTime() + off * 60000).toISOString();
      return { date: s.slice(0, 10), time: s.slice(11, 16) };
    };
    var pcBase = PC_API_BASE + '/event_instances';
    var pcInst = function (id, name, startIso, endIso, allDay, location) {
      return { type: 'EventInstance', id: TEST_PREFIX + id, attributes: { name: TEST_PREFIX + name,
        starts_at: startIso, ends_at: endIso, all_day_event: allDay, location: location } };
    };
    var s1 = day(3) + 'T15:30:00Z', s1e = day(3) + 'T17:00:00Z';
    var s2 = day(5) + 'T05:00:00Z';
    var s3 = day(4) + 'T01:00:00Z', s3e = day(4) + 'T02:00:00Z';   // evening before, in zones west of UTC
    var pcWorship = pcInst('pc1', 'Sunday worship', s1, s1e, false, TEST_PREFIX + 'Church - 1 Example Avenue, Sample City');
    var pcAllDay = pcInst('pc2', 'Office closed', s2, day(6) + 'T05:00:00Z', true, null);
    var pcEvening = pcInst('pc3', 'Evening prayer', s3, s3e, false, '');
    TEST_PC_CREDS = { appId: 'test-app-id', secret: 'test-secret' };   // fake placeholders, never sent anywhere
    TEST_PC_FETCHES = [];
    TEST_PC_PAGES = [
      { data: [pcWorship, pcAllDay], links: { next: pcBase + '?offset=' + PC_PER_PAGE } },
      { data: [pcEvening], links: {} }
    ];
    var manualBefore = JSON.stringify(findById_(readTable_('Events').rows, e2.event.id));
    var pcRows = function () {
      var out = {};
      readTable_('Events').rows.forEach(function (r) {
        if (String(r.externalId).indexOf(TEST_PREFIX) === 0) out[r.externalId.slice(TEST_PREFIX.length)] = r;
      });
      return out;
    };
    var sync1 = syncPlanningCenter();
    var pr1 = pcRows();
    var w1 = pr1.pc1 || {}, w2 = pr1.pc2 || {}, w3 = pr1.pc3 || {};
    check('Planning Center sync inserts mapped events across pages (source + externalId set, no network)',
      sync1.ok && sync1.inserted === 3 && sync1.updated === 0 && sync1.deleted === 0 && TEST_PC_FETCHES.length === 2 &&
      TEST_PC_FETCHES[0].indexOf(pcBase + '?') === 0 && TEST_PC_FETCHES[0].indexOf('per_page=100') !== -1 &&
      TEST_PC_FETCHES[0].indexOf(encodeURIComponent('where[starts_at][gte]') + '=') !== -1 &&
      [w1, w2, w3].every(function (r) { return r.source === PC_SOURCE && r.createdBy === '' && r.notes === '' && !r.deletedAt; }),
      { sync: sync1, fetches: TEST_PC_FETCHES });
    var L1 = localOf(s1), L1e = localOf(s1e), L2 = localOf(s2), L3 = localOf(s3), L3e = localOf(s3e);
    check('Planning Center times converted to Settings.timezone; all-day → blank times; null location → blank',
      ymd_(w1.date) === L1.date && hm_(w1.startTime) === L1.time && hm_(w1.endTime) === L1e.time &&
      w1.title === TEST_PREFIX + 'Sunday worship' && String(w1.location).indexOf('1 Example Avenue') !== -1 &&
      ymd_(w2.date) === L2.date && w2.startTime === '' && w2.endTime === '' && w2.location === '' &&
      ymd_(w3.date) === L3.date && hm_(w3.startTime) === L3.time &&
      (L3e.date === L3.date ? hm_(w3.endTime) === L3e.time : w3.endTime === ''), { tz: tzPc, w1: w1, w2: w2, w3: w3 });
    var pcList = listEvents_({ token: tokCal });
    var pcL1 = pcList.ok ? findById_(pcList.events, w1.id) : null;
    var pcLm = pcList.ok ? findById_(pcList.events, e2.event.id) : null;
    check('listEvents returns source ("planningcenter" for synced, "" for manual)',
      pcL1 && pcL1.source === PC_SOURCE && pcLm && pcLm.source === '', [pcL1, pcLm]);
    var w1Id = w1.id || TEST_PREFIX + 'missing';
    var pcSave = saveEvent_({ token: tokE, id: w1Id, title: TEST_PREFIX + 'Hijack', date: day(3) });
    var pcDel = deleteEvent_({ token: tokCal, id: w1Id });
    var w1Still = pcRows().pc1 || {};
    check('saveEvent / deleteEvent refuse a Planning Center row (validation-error), row unchanged',
      pcSave.error === 'validation-error' && pcSave.message === PC_READONLY_MESSAGE && pcDel.error === 'validation-error' &&
      w1Still.title === TEST_PREFIX + 'Sunday worship' && !w1Still.deletedAt, [pcSave, pcDel]);
    advance(1000);
    pcWorship.attributes.name = TEST_PREFIX + 'Sunday worship (Lessons and Carols)';
    TEST_PC_PAGES = [{ data: [pcWorship, pcEvening], links: {} }];        // pc2 vanished from Planning Center
    var sync2 = syncPlanningCenter();
    var pr2 = pcRows();
    check('second sync updates a changed title and soft-deletes a vanished instance',
      sync2.ok && sync2.inserted === 0 && sync2.updated === 1 && sync2.deleted === 1 && sync2.unchanged === 1 &&
      pr2.pc1 && pr2.pc1.title === TEST_PREFIX + 'Sunday worship (Lessons and Carols)' && !pr2.pc1.deletedAt &&
      pr2.pc1.id === w1.id && pr2.pc2 && !!pr2.pc2.deletedAt && pr2.pc3 && pr2.pc3.updatedAt === w3.updatedAt, sync2);
    check('Planning Center sync never touches manual rows',
      JSON.stringify(findById_(readTable_('Events').rows, e2.event.id)) === manualBefore);
    TEST_PC_CREDS = null;                                                  // = PC_APP_ID / PC_SECRET not set
    var pcFetchCount = TEST_PC_FETCHES.length;
    var pcRowCount = readTable_('Events').rows.length;
    var sync3 = syncPlanningCenter();
    check('sync with PC_APP_ID / PC_SECRET missing skips without error (no fetch, no writes)',
      sync3 && sync3.ok === true && sync3.skipped === true && TEST_PC_FETCHES.length === pcFetchCount &&
      readTable_('Events').rows.length === pcRowCount, sync3);

    /* ---------------- Step 3: Projects, tasks, Updates, assignment emails ---------------- */
    var s3E = TEST_PREFIX + 's3E', s3O = TEST_PREFIX + 's3O', s3A = TEST_PREFIX + 's3A';
    var s3B = TEST_PREFIX + 's3B', s3Q = TEST_PREFIX + 's3Q';
    var emailS3E = TEST_PREFIX + 'step3.elder@example.test';
    var emailS3O = TEST_PREFIX + 'step3.owner@example.test';
    var emailS3A = TEST_PREFIX + 'step3.assignee@example.test';
    var emailS3B = TEST_PREFIX + 'step3.design@example.test';
    var emailS3Q = TEST_PREFIX + 'step3.optout@example.test';
    var now3 = isoNow_();
    [
      { id: s3E, name: TEST_PREFIX + 'Elder Three', email: emailS3E, roles: 'elder' },
      { id: s3O, name: TEST_PREFIX + 'Owner Three', email: emailS3O, roles: '' },
      { id: s3A, name: TEST_PREFIX + 'Assignee Three', email: emailS3A, roles: '' },
      { id: s3B, name: TEST_PREFIX + 'Design Three', email: emailS3B, roles: 'design' },
      { id: s3Q, name: TEST_PREFIX + 'Quiet Three', email: emailS3Q, roles: '', assignmentEmails: false }
    ].forEach(function (p) {
      p.active = true;
      if (p.assignmentEmails === undefined) p.assignmentEmails = true;
      p.createdAt = now3; p.updatedAt = now3;
      appendRow_('People', p);
    });
    flush_();
    var tok3E = signIn(emailS3E).verify.token;
    var tok3O = signIn(emailS3O).verify.token;
    var tok3A = signIn(emailS3A).verify.token;
    var tok3B = signIn(emailS3B).verify.token;
    check('step 3 test people signed in', !!(tok3E && tok3O && tok3A && tok3B));
    var taskRow = function (id) { return findById_(readTable_('Tasks').rows, id) || {}; };
    var idOf = function (res) { return res && res.ok && res.task ? res.task.id : TEST_PREFIX + 'missing'; };
    var newTaskMails = function () {
      return sentEmails.filter(function (m) { return m.subject.indexOf('New task: ') === 0; });
    };
    var allForbidden = function (list) { return list.every(function (r) { return !r.ok && r.error === 'forbidden'; }); };
    var allInvalid = function (list) { return list.every(function (r) { return !r.ok && r.error === 'validation-error'; }); };

    // Invitation-only access: an uninvited person gets nothing from the Projects actions.
    check('uninvited person: listProjects / listDirectory / getUpdates refused (forbidden)',
      allForbidden([listProjects_({ token: tok3B }), listDirectory_({ token: tok3B }), getUpdates_({ token: tok3B })]));
    var spA = saveProject_({ token: tok3A, title: TEST_PREFIX + 'Nope' });
    check('non-elder creating a project refused (forbidden)', spA.error === 'forbidden', spA);
    check('saveProject validates title, dueDate, status and an inactive owner', allInvalid([
      saveProject_({ token: tok3E, title: '  ' }),
      saveProject_({ token: tok3E, title: TEST_PREFIX + 'x', dueDate: '2026-02-30' }),
      saveProject_({ token: tok3E, title: TEST_PREFIX + 'x', status: 'paused' }),
      saveProject_({ token: tok3E, title: TEST_PREFIX + 'x', ownerId: pM1 })            // pM1 was deactivated above
    ]));

    // Elders create projects (owner defaults to the elder, or an active person they pick).
    var P1 = saveProject_({ token: tok3E, title: TEST_PREFIX + 'Christmas Eve', notes: 'Candles', dueDate: day(10), ownerId: s3O });
    var p1 = P1.ok ? P1.project.id : TEST_PREFIX + 'missing';
    check('elder creates a project for an owner (active, no tasks → progress 0)',
      P1.ok && P1.project.ownerId === s3O && P1.project.status === 'active' && P1.project.total === 0 &&
      P1.project.progress === 0 && P1.tasks.length === 0 && P1.project.dueDate === day(10), P1);
    var P2 = saveProject_({ token: tok3E, title: TEST_PREFIX + 'Elders only', dueDate: day(20) });
    var p2 = P2.ok ? P2.project.id : TEST_PREFIX + 'missing2';
    check('project owner defaults to the elder who creates it', P2.ok && P2.project.ownerId === s3E && P2.project.canEdit, P2);
    check('owning a project is an invitation (owner gets projects/updates)',
      keysOf(me_({ token: tok3O }).areas) === 'projects,updates');

    // getProject visibility (spec Part 8: design-team person requesting unassigned project refused).
    var gB = getProject_({ token: tok3B, id: p1 });
    check('design-team person requesting a project they are not in → forbidden', !gB.ok && gB.error === 'forbidden', gB);
    var gA0 = getProject_({ token: tok3A, id: p1 });
    var gO2 = getProject_({ token: tok3O, id: p2 });
    check('member not in a project → getProject forbidden (also an owner asking for someone else\'s project)',
      gA0.error === 'forbidden' && gO2.error === 'forbidden', [gA0, gO2]);
    check('getProject unknown id → not-found', getProject_({ token: tok3E, id: TEST_PREFIX + 'ghost' }).error === 'not-found');

    // Assignment emails (spec Part 7).
    var m0 = newTaskMails().length;
    var T1 = saveTask_({ token: tok3O, projectId: p1, title: TEST_PREFIX + 'Service slides', assigneeId: s3A,
      dueDate: day(2), notes: '=1+1' });
    var t1 = idOf(T1);
    var mT1 = newTaskMails().slice(m0);
    var mailBase = appUrl_();
    check('assignment email sent to the assignee (subject, project, task, assigner, #project link)',
      T1.ok && T1.email === 'sent' && mT1.length === 1 && mT1[0].to === emailS3A &&
      mT1[0].subject === 'New task: ' + TEST_PREFIX + 'Service slides' &&
      mT1[0].body.indexOf('Project: ' + TEST_PREFIX + 'Christmas Eve') !== -1 &&
      mT1[0].body.indexOf('Assigned by: ' + TEST_PREFIX + 'Owner Three') !== -1 &&
      mT1[0].body.indexOf(mailBase + '#project/' + p1) !== -1, { email: T1.email, mails: mT1 });
    var appUrlSetting = String(setting_('app_url', '') || '').trim().replace(/#.*$/, '');
    check('email link base: Settings.app_url, else the GitHub Pages fallback (never the /exec URL)',
      /^https:\/\//.test(mailBase) && mailBase.indexOf('script.google') === -1 &&
      (mailBase === DEFAULT_APP_URL || mailBase === appUrlSetting), mailBase);
    check('notifiedAssigneeId set on assign', taskRow(t1).notifiedAssigneeId === s3A, taskRow(t1));
    var t1Cell = taskRow(t1)._row ? getSheet_('Tasks').getRange(taskRow(t1)._row, TABS.Tasks.indexOf('notes') + 1) : null;
    check('task notes formula stored as text', t1Cell && t1Cell.getFormula() === '', t1Cell ? t1Cell.getFormula() : 'no row');
    var T1b = saveTask_({ token: tok3O, id: t1, title: TEST_PREFIX + 'Service slides v2', assigneeId: s3A, dueDate: day(2), notes: '' });
    var T1c = updateTaskStatus_({ token: tok3O, id: t1, status: 'waiting' });
    check('duplicate assignment email suppressed (edit + status change keep the same assignee)',
      T1b.ok && T1b.email === 'none' && T1c.ok && newTaskMails().length === m0 + 1, [T1b.email, newTaskMails().length]);

    // The assignment is the invitation (spec Part 4).
    check('being assigned a task is the invitation (assignee now gets projects/updates)',
      keysOf(me_({ token: tok3A }).areas) === 'projects,updates');
    var lpA = listProjects_({ token: tok3A });
    check('assignee listProjects: only the projects they are in, marked mine; cannot create',
      lpA.ok && lpA.projects.map(function (x) { return x.id; }).join() === p1 && lpA.projects[0].mine === true &&
      lpA.canCreate === false && lpA.seesAll === false, lpA);
    var lpE = listProjects_({ token: tok3E });
    var lpEIds = lpE.ok ? lpE.projects.map(function (x) { return x.id; }) : [];
    check('elder listProjects: every non-archived project; can create',
      lpE.ok && lpEIds.indexOf(p1) !== -1 && lpEIds.indexOf(p2) !== -1 && lpE.canCreate === true && lpE.seesAll === true, lpEIds);
    var gA = getProject_({ token: tok3A, id: p1 });
    var gAt1 = gA.ok ? findById_(gA.tasks, t1) : null;
    check('assignee getProject: read-only project; own task: status + add subtask, no edit',
      gA.ok && gA.project.canEdit === false && gAt1 && gAt1.canEdit === false && gAt1.canStatus === true &&
      gAt1.canAddSubtask === true, gAt1);
    var dirIds = gA.ok ? gA.directory.map(function (x) { return x.id; }) : [];
    check('directory: active people {id, name} only (no emails, no inactive people)',
      gA.ok && dirIds.indexOf(s3B) !== -1 && dirIds.indexOf(pM1) === -1 && JSON.stringify(gA).indexOf('@') === -1 &&
      gA.directory.every(function (x) { return Object.keys(x).join() === 'id,name'; }), gA.directory);
    var ldA = listDirectory_({ token: tok3A });
    check('listDirectory works once invited (same shape)', ldA.ok && ldA.people.length === gA.directory.length, ldA);

    // Self-assign, opt-out, unassign, quota guard, reassign.
    var m1 = newTaskMails().length;
    var T2 = saveTask_({ token: tok3O, projectId: p1, title: TEST_PREFIX + 'Order candles', assigneeId: s3O });
    var T3 = saveTask_({ token: tok3O, projectId: p1, title: TEST_PREFIX + 'Volunteer schedule', assigneeId: s3Q });
    var t2 = idOf(T2), t3 = idOf(T3);
    check('no email for a self-assign or an opted-out assignee; notifiedAssigneeId still set',
      T2.ok && T2.email === 'none' && T3.ok && T3.email === 'off' && newTaskMails().length === m1 &&
      taskRow(t2).notifiedAssigneeId === s3O && taskRow(t3).notifiedAssigneeId === s3Q, [T2.email, T3.email]);
    var T3u = saveTask_({ token: tok3O, id: t3, title: TEST_PREFIX + 'Volunteer schedule', assigneeId: '' });
    check('unassigning clears notifiedAssigneeId', T3u.ok && taskRow(t3).notifiedAssigneeId === '' && taskRow(t3).assigneeId === '', taskRow(t3));
    TEST_MAIL_QUOTA = QUOTA_WARN_BELOW - 1;
    var T4 = saveTask_({ token: tok3O, projectId: p1, title: TEST_PREFIX + 'Print programs', assigneeId: s3A, dueDate: day(-1) });
    TEST_MAIL_QUOTA = 1500;
    var t4 = idOf(T4);
    check('quota guard: under 300 left, the assignment email pauses (task still saved, notifiedAssigneeId set)',
      T4.ok && T4.email === 'paused' && newTaskMails().length === m1 && taskRow(t4).notifiedAssigneeId === s3A, T4.email);
    var T3r = saveTask_({ token: tok3O, id: t3, title: TEST_PREFIX + 'Volunteer schedule', assigneeId: s3A });
    check('reassigning to someone new emails them once', T3r.ok && T3r.email === 'sent' && newTaskMails().length === m1 + 1, T3r.email);
    check('inactive assignee rejected', saveTask_({ token: tok3O, projectId: p1, title: TEST_PREFIX + 'x', assigneeId: pM1 }).error === 'validation-error');
    check('saveTask validates title, dueDate and status', allInvalid([
      saveTask_({ token: tok3O, projectId: p1, title: ' ' }),
      saveTask_({ token: tok3O, projectId: p1, title: TEST_PREFIX + 'x', dueDate: '12/24/2026' }),
      saveTask_({ token: tok3O, projectId: p1, title: TEST_PREFIX + 'x', status: 'blocked' })
    ]));

    // Subtask rules (spec Part 5).
    var S1 = saveTask_({ token: tok3O, projectId: p1, parentId: t1, title: TEST_PREFIX + 'Lyrics to designer', assigneeId: s3A });
    var s1 = idOf(S1);
    check('subtasks are one level deep (no subtask of a subtask, same project, not its own parent, no reparenting a parent)',
      S1.ok && S1.task.parentId === t1 && allInvalid([
        saveTask_({ token: tok3O, projectId: p1, parentId: s1, title: TEST_PREFIX + 'x' }),
        saveTask_({ token: tok3E, projectId: p2, parentId: t1, title: TEST_PREFIX + 'x' }),
        saveTask_({ token: tok3O, id: t1, parentId: t1, title: TEST_PREFIX + 'x', assigneeId: s3A }),
        saveTask_({ token: tok3O, id: t1, parentId: t2, title: TEST_PREFIX + 'x', assigneeId: s3A })
      ]), S1);

    // Non-editor assignee (spec Part 4).
    var SA1 = saveTask_({ token: tok3A, projectId: p1, parentId: t1, title: TEST_PREFIX + 'Sermon title slide', assigneeId: s3A });
    var SA2 = saveTask_({ token: tok3A, projectId: p1, parentId: t1, title: TEST_PREFIX + 'Final check' });
    check('non-editor assignee adds subtasks under their own task (to self or unassigned)',
      SA1.ok && SA2.ok && SA1.task.parentId === t1 && SA2.task.assigneeId === '', [SA1, SA2]);
    var SAx = saveTask_({ token: tok3A, projectId: p1, parentId: t1, title: TEST_PREFIX + 'Outsider', assigneeId: s3B });
    check('non-editor assignee assigning a subtask to an outsider refused (forbidden); outsider stays uninvited',
      SAx.error === 'forbidden' && keysOf(me_({ token: tok3B }).areas) === 'design_requests' &&
      !readTable_('Tasks').rows.some(function (t) { return t.title === TEST_PREFIX + 'Outsider'; }), SAx);
    check('non-editor assignee cannot add top-level tasks, subtasks on others\' tasks, edit, delete or change others\' status',
      allForbidden([
        saveTask_({ token: tok3A, projectId: p1, title: TEST_PREFIX + 'x' }),
        saveTask_({ token: tok3A, projectId: p1, parentId: t2, title: TEST_PREFIX + 'x' }),
        saveTask_({ token: tok3A, id: t1, title: TEST_PREFIX + 'Hijack', assigneeId: s3A }),
        deleteTask_({ token: tok3A, id: t1 }),
        updateTaskStatus_({ token: tok3A, id: t2, status: 'done' }),
        saveProject_({ token: tok3A, id: p1, title: TEST_PREFIX + 'Hijack' })
      ]));
    check('outsider cannot touch a project they are not in',
      allForbidden([updateTaskStatus_({ token: tok3B, id: t1, status: 'done' }), deleteTask_({ token: tok3B, id: t1 }),
        saveTask_({ token: tok3B, projectId: p1, parentId: t1, title: TEST_PREFIX + 'x' })]));
    check('order is sequential per (project, parent)',
      [t1, t2, t3, t4].map(function (id) { return toInt_(taskRow(id).order); }).join() === '1,2,3,4' &&
      [s1, idOf(SA1), idOf(SA2)].map(function (id) { return toInt_(taskRow(id).order); }).join() === '1,2,3');

    // updateTaskStatus: field-whitelisted, doneAt.
    var stDone = updateTaskStatus_({ token: tok3A, id: s1, status: 'done', title: TEST_PREFIX + 'ignored', assigneeId: s3B });
    var s1Row = taskRow(s1);
    check('assignee marks own subtask done: doneAt set, other fields ignored (whitelist)',
      stDone.ok && s1Row.status === 'done' && !!s1Row.doneAt && s1Row.title === TEST_PREFIX + 'Lyrics to designer' &&
      s1Row.assigneeId === s3A, s1Row);
    var stOpen = updateTaskStatus_({ token: tok3A, id: s1, status: 'open' });
    check('reopening clears doneAt', stOpen.ok && taskRow(s1).doneAt === '' && taskRow(s1).status === 'open', taskRow(s1));
    check('updateTaskStatus rejects an unknown status', updateTaskStatus_({ token: tok3A, id: s1, status: 'finished' }).error === 'validation-error');

    // Progress math + subtask counter.
    updateTaskStatus_({ token: tok3O, id: t2, status: 'done' });
    [s1, idOf(SA1), idOf(SA2)].forEach(function (id) { updateTaskStatus_({ token: tok3O, id: id, status: 'done' }); });
    var T5 = saveTask_({ token: tok3O, projectId: p1, title: TEST_PREFIX + 'Gone', status: 'done' });
    deleteTask_({ token: tok3O, id: idOf(T5) });
    var gP = getProject_({ token: tok3O, id: p1 });
    var gPt1 = gP.ok ? findById_(gP.tasks, t1) : null;
    check('progress = done / total over live top-level tasks (subtasks and deleted tasks excluded)',
      gP.ok && gP.project.done === 1 && gP.project.total === 4 && gP.project.progress === 0.25 && gP.project.canEdit === true, gP.project);
    check('subtask counter = doneSubtasks of totalSubtasks; parent is not auto-completed',
      gPt1 && gPt1.totalSubtasks === 3 && gPt1.doneSubtasks === 3 && gPt1.status === 'waiting', gPt1);
    var lpO = listProjects_({ token: tok3O });
    var card = lpO.ok ? findById_(lpO.projects, p1) : null;
    check('project card: progress, x of y, people = owner first + assignees',
      card && card.done === 1 && card.total === 4 && card.people.length === 2 && card.people[0].id === s3O &&
      card.people[1].id === s3A && card.ownerName === TEST_PREFIX + 'Owner Three', card);

    // Owner edits the project.
    var eP = saveProject_({ token: tok3O, id: p1, title: TEST_PREFIX + 'Christmas Eve service', dueDate: day(9), notes: '' });
    check('owner can edit their project', eP.ok && eP.project.title === TEST_PREFIX + 'Christmas Eve service' &&
      eP.project.ownerId === s3O && eP.project.dueDate === day(9), eP);

    // getHome This week.
    var hA = getHome_({ token: tok3A });
    var hT4 = hA.ok ? findById_(hA.thisWeek.tasks, t4) : null;
    check('getHome This week lists the caller\'s due/overdue tasks with the project title',
      hT4 && hT4.overdue === true && hT4.projectId === p1 && hT4.projectTitle === TEST_PREFIX + 'Christmas Eve service' &&
      hA.thisWeek.today === today && hA.thisWeek.tasks.length <= HOME_TASKS_MAX, hA.thisWeek);

    // Delete cascades.
    var D1 = deleteTask_({ token: tok3O, id: t1 });
    var gone = [t1, s1, idOf(SA1), idOf(SA2)].map(taskRow);
    check('deleteTask soft-deletes the task and its subtasks (rows kept); progress drops them',
      D1.ok && D1.deleted === 4 && gone.every(function (r) { return !!r.id && !!r.deletedAt; }) &&
      D1.project.total === 3 && D1.project.done === 1, D1.project);
    check('deleted task → not-found on status / edit / delete',
      updateTaskStatus_({ token: tok3O, id: s1, status: 'open' }).error === 'not-found' &&
      saveTask_({ token: tok3O, id: t1, title: TEST_PREFIX + 'x' }).error === 'not-found' &&
      deleteTask_({ token: tok3O, id: t1 }).error === 'not-found');

    // Updates scoping (spec Part 4): only project/task rows of projects the caller can see now.
    saveTask_({ token: tok3E, projectId: p2, title: TEST_PREFIX + 'Elders agenda' });
    var uA = getUpdates_({ token: tok3A });
    var uE = getUpdates_({ token: tok3E });
    check('getUpdates: assignee sees only their projects\' project/task changes',
      uA.ok && uA.updates.length > 0 && uA.updates.every(function (u) {
        return u.projectId === p1 && (u.kind === 'project' || u.kind === 'task');
      }), uA.ok ? uA.updates.length : uA);
    var uAssigned = uA.ok ? uA.updates.filter(function (u) { return u.action === 'task.add' && u.targetId === t1; })[0] : null;
    check('getUpdates: newest first; assignment item names who assigned whom; no emails',
      uA.ok && uA.updates.every(function (u, i, a) { return i === 0 || parseMs_(a[i - 1].at) >= parseMs_(u.at); }) &&
      uAssigned && uAssigned.assigned === true && uAssigned.personId === s3A &&
      uAssigned.personName === TEST_PREFIX + 'Assignee Three' && uAssigned.actorName === TEST_PREFIX + 'Owner Three' &&
      JSON.stringify(uA).indexOf('@') === -1, uAssigned);
    check('getUpdates: elder sees both projects, and never person/device/design/event rows',
      uE.ok && uE.updates.some(function (u) { return u.projectId === p2; }) &&
      uE.updates.some(function (u) { return u.projectId === p1; }) &&
      uE.updates.every(function (u) { return u.kind === 'project' || u.kind === 'task'; }) && uE.updates.length <= UPDATES_MAX);
    var logs3 = readTable_('Log').rows.filter(function (r) { return r.projectId === p1; });
    check('project/task changes logged with projectId; detail never has notes or emails',
      logs3.length >= 15 && logs3.every(function (r) {
        return (r.targetType === 'project' || r.targetType === 'task') && r.detail.indexOf('=1+1') === -1 &&
          r.detail.indexOf('Candles') === -1 && r.detail.indexOf('@') === -1;
      }), logs3.length);

    // Archiving hides the project everywhere and ends the invitation.
    var arch = saveProject_({ token: tok3E, id: p1, title: TEST_PREFIX + 'Christmas Eve service', status: 'archived',
      dueDate: day(9), notes: '' });
    var lpE2 = listProjects_({ token: tok3E });
    check('archived project: hidden from lists, Updates and the invitation',
      arch.ok && lpE2.ok && !findById_(lpE2.projects, p1) && getUpdates_({ token: tok3A }).error === 'forbidden' &&
      keysOf(me_({ token: tok3A }).areas) === '' &&
      getUpdates_({ token: tok3E }).updates.every(function (u) { return u.projectId !== p1; }), arch);
    check('archived project: elders can still open it (to restore), others cannot; its tasks are frozen',
      getProject_({ token: tok3E, id: p1 }).ok && getProject_({ token: tok3A, id: p1 }).error === 'forbidden' &&
      saveTask_({ token: tok3E, projectId: p1, title: TEST_PREFIX + 'x' }).error === 'validation-error');
    var delArch = deleteTask_({ token: tok3E, id: t2 });
    check('archived project: deleteTask is frozen too (validation-error, task not deleted)',
      delArch.error === 'validation-error' && !taskRow(t2).deletedAt, delArch);

    /* ---------------- Part 2: Community Groups ---------------- */
    // Live Cg* rows may exist (after the real import): every check below is relative to __test__ rows only.
    var cE1 = TEST_PREFIX + 'cgE1', cE2 = TEST_PREFIX + 'cgE2', cE3 = TEST_PREFIX + 'cgE3', cL1 = TEST_PREFIX + 'cgL1';
    var cL2 = TEST_PREFIX + 'cgL2', cGL0 = TEST_PREFIX + 'cgGL0', cNo = TEST_PREFIX + 'cgNo', cOff = TEST_PREFIX + 'cgOff';
    var cM = TEST_PREFIX + 'cgM';                                                                     // plain member of G1
    var cgEmail = function (n) { return TEST_PREFIX + 'cg.' + n + '@example.test'; };
    var nowCg = isoNow_();
    [
      { id: cE1, name: TEST_PREFIX + 'CG Elder One', email: cgEmail('e1'), roles: 'elder' },          // no group
      { id: cE2, name: TEST_PREFIX + 'CG Elder Two', email: cgEmail('e2'), roles: 'elder' },          // leads G2
      { id: cE3, name: TEST_PREFIX + 'CG Elder Three', email: cgEmail('e3'), roles: 'elder' },        // plain member of G3
      { id: cL1, name: TEST_PREFIX + 'CG Leader One', email: cgEmail('l1'), roles: 'group_leader' },  // leads G1
      { id: cL2, name: TEST_PREFIX + 'CG Support Two', email: cgEmail('l2'), roles: 'group_leader' }, // support in G2
      { id: cGL0, name: TEST_PREFIX + 'CG Leader Zero', email: cgEmail('gl0'), roles: 'design' },     // gets group_leader below
      { id: cNo, name: TEST_PREFIX + 'CG No Role', email: cgEmail('none'), roles: '' },
      { id: cM, name: TEST_PREFIX + 'CG Member', email: cgEmail('m1'), roles: 'group_leader' },       // team role member in G1
      { id: cOff, name: TEST_PREFIX + 'CG Inactive', email: cgEmail('off'), roles: 'group_leader', active: false }
    ].forEach(function (p) {
      if (p.active === undefined) p.active = true;
      p.assignmentEmails = true; p.createdAt = nowCg; p.updatedAt = nowCg;
      appendRow_('People', p);
    });
    var tkE1 = signIn(cgEmail('e1')).verify.token;
    var tkE2 = signIn(cgEmail('e2')).verify.token;
    var tkE3 = signIn(cgEmail('e3')).verify.token;
    var tkL1 = signIn(cgEmail('l1')).verify.token;
    var tkL2 = signIn(cgEmail('l2')).verify.token;
    var tkGL0 = signIn(cgEmail('gl0')).verify.token;
    var tkNo = signIn(cgEmail('none')).verify.token;
    var tkM = signIn(cgEmail('m1')).verify.token;
    check('cg: test people signed in', !!(tkE1 && tkE2 && tkE3 && tkL1 && tkL2 && tkGL0 && tkNo && tkM));
    var cgMemberRowsFor = function (pid) {
      return readTable_('CgMembers').rows.filter(function (m) { return m.personId === pid; }).length;
    };

    // Area access.
    check('cg: signed out → signed-out', cgOverview_({ token: 'nope' }).error === 'signed-out');
    check('cg: no area role → forbidden on every action',
      cgOverview_({ token: tkNo }).error === 'forbidden' && cgListGuide_({ token: tkNo }).error === 'forbidden' &&
      cgGetGroup_({ token: tkNo, groupId: 'x' }).error === 'forbidden' && cgAdmin_({ token: tkNo }).error === 'forbidden' &&
      cgSaveGroup_({ token: tkNo, name: TEST_PREFIX + 'G' }).error === 'forbidden' &&
      cgOverview_({ token: tkGL0 }).error === 'forbidden');
    check('cg: area shows in getHome only with elder or group_leader',
      keysOf(me_({ token: tkL1 }).areas).indexOf('community_groups') !== -1 &&
      keysOf(me_({ token: tkNo }).areas).indexOf('community_groups') === -1);
    check('cg: no lesson or quiz actions/tabs exist',
      !Object.keys(ACTIONS).some(function (k) { return /lesson|quiz/i.test(k); }) &&
      !Object.keys(TABS).some(function (k) { return /lesson|quiz|progress/i.test(k); }));

    // Granting elder / group_leader never creates a membership.
    var grant1 = savePerson_({ token: tkE1, id: cGL0, name: TEST_PREFIX + 'CG Leader Zero', email: cgEmail('gl0'),
      roles: ['design', 'group_leader'] });
    var grant2 = savePerson_({ token: tkE1, id: cNo, name: TEST_PREFIX + 'CG No Role', email: cgEmail('none'), roles: ['elder'] });
    check('cg: granting group_leader / elder creates no group membership',
      grant1.ok && grant2.ok && cgMemberRowsFor(cGL0) === 0 && cgMemberRowsFor(cNo) === 0, [grant1, grant2]);
    var ovNo = cgOverview_({ token: tkNo });
    check('cg: newly granted elder sees no My Group', ovNo.ok && ovNo.isAdmin && ovNo.myGroups.length === 0, ovNo);
    savePerson_({ token: tkE1, id: cNo, name: TEST_PREFIX + 'CG No Role', email: cgEmail('none'), roles: [] });
    check('cg: removing the role closes the area again', cgOverview_({ token: tkNo }).error === 'forbidden');

    // Groups: create (elder only), validation, no fixed count, creator is not a member.
    var before = cgAdmin_({ token: tkE1 });
    var liveBefore = before.ok ? before.groups.filter(function (x) { return !x.archived; }).length : -1;
    check('cg: group create is elder-only',
      cgSaveGroup_({ token: tkL1, name: TEST_PREFIX + 'Nope' }).error === 'forbidden');
    check('cg: group name required', cgSaveGroup_({ token: tkE1, name: '  ' }).error === 'validation-error' &&
      cgSaveGroup_({ token: tkE1, name: 5 }).error === 'validation-error');
    var G1 = cgSaveGroup_({ token: tkE1, name: TEST_PREFIX + 'North', meets: 'Tue 7pm', area: 'North side' });
    var G2 = cgSaveGroup_({ token: tkE1, name: TEST_PREFIX + 'South', meets: 'Wed 7pm', area: 'South side' });
    var G3 = cgSaveGroup_({ token: tkE1, name: TEST_PREFIX + 'East', meets: '', area: '' });
    var G4 = cgSaveGroup_({ token: tkE1, name: TEST_PREFIX + 'West' });
    var g1 = G1.ok ? G1.group.id : '', g2 = G2.ok ? G2.group.id : '', g3 = G3.ok ? G3.group.id : '', g4 = G4.ok ? G4.group.id : '';
    check('cg: elder creates groups with name / meets / area',
      G1.ok && G1.group.name === TEST_PREFIX + 'North' && G1.group.meets === 'Tue 7pm' && G1.group.area === 'North side' &&
      G2.ok && G3.ok && G4.ok, [G1, G2, G3, G4]);
    check('cg: a new group starts empty and the creator is not a member',
      G1.ok && G1.group.team.length === 0 && !G1.group.mine && G1.group.label === G1.group.name &&
      cgMemberRowsFor(cE1) === 0 && G1.group.counts.committed === 0);
    var after = cgAdmin_({ token: tkE1 });
    check('cg: group count grows with what elders add (no fixed list)',
      after.ok && after.groups.filter(function (x) { return !x.archived; }).length === liveBefore + 4);
    check('cg: duplicate live name rejected (case-insensitive)',
      cgSaveGroup_({ token: tkE1, name: TEST_PREFIX + 'NORTH' }).error === 'validation-error');
    var edG4 = cgSaveGroup_({ token: tkE1, id: g4, name: TEST_PREFIX + 'West Side', meets: 'Thu 6:30pm', area: 'West' });
    check('cg: elder edits group details', edG4.ok && edG4.group.name === TEST_PREFIX + 'West Side' &&
      edG4.group.meets === 'Thu 6:30pm' && edG4.group.area === 'West', edG4);
    var injG = cgSaveGroup_({ token: tkE1, id: g4, name: '=HYPERLINK("x")', meets: '', area: '' });
    // Same check as the Step 1 injection test: no formula in the cell, the text kept (Sheets may drop the leading ').
    var cgNoFormula = function (tab, row, header) {
      return !!row && readTable_(tab).sheet.getRange(row._row, TABS[tab].indexOf(header) + 1).getFormula() === '';
    };
    var g4row = findById_(readTable_('CgGroups').rows, g4);
    check('cg: formula-like group name stored as text, shown as typed',
      injG.ok && cgNoFormula('CgGroups', g4row, 'name') && String(g4row.name).replace(/^'/, '') === '=HYPERLINK("x")' &&
      injG.group.name === '=HYPERLINK("x")', g4row);
    cgSaveGroup_({ token: tkE1, id: g4, name: TEST_PREFIX + 'West Side', meets: '', area: '' });

    // Team assignments: elder only, explicit, any team role.
    check('cg: assigning is elder-only',
      cgSaveMember_({ token: tkL1, groupId: g1, personId: cL1, teamRole: 'leader' }).error === 'forbidden');
    check('cg: assignment validation (role, inactive person, unknown group)',
      cgSaveMember_({ token: tkE1, groupId: g1, personId: cL1, teamRole: 'boss' }).error === 'validation-error' &&
      cgSaveMember_({ token: tkE1, groupId: g1, personId: cOff, teamRole: 'leader' }).error === 'validation-error' &&
      cgSaveMember_({ token: tkE1, groupId: TEST_PREFIX + 'nogroup', personId: cL1, teamRole: 'leader' }).error === 'not-found');
    var mL1 = cgSaveMember_({ token: tkE1, groupId: g1, personId: cL1, teamRole: 'leader' });
    var mE2 = cgSaveMember_({ token: tkE1, groupId: g2, personId: cE2, teamRole: 'leader' });
    var mL2 = cgSaveMember_({ token: tkE1, groupId: g2, personId: cL2, teamRole: 'support' });
    var mE3 = cgSaveMember_({ token: tkE1, groupId: g3, personId: cE3, teamRole: 'member' });
    var mNo = cgSaveMember_({ token: tkE1, groupId: g3, personId: cNo, teamRole: 'connector' });
    var mM = cgSaveMember_({ token: tkE1, groupId: g1, personId: cM, teamRole: 'member' });
    check('cg: elder assigns leaders / support / plain members',
      mL1.ok && mE2.ok && mL2.ok && mE3.ok && mNo.ok && mM.ok && mL1.member.teamRole === 'leader' &&
      mL2.member.teamRole === 'support' && mE3.member.teamRole === 'member' && mM.member.teamRole === 'member',
      [mL1, mE2, mL2, mE3, mM]);
    check('cg: assigning someone without an area role says so (and changes no roles)',
      mNo.ok && mNo.hasAreaRole === false && mL1.hasAreaRole === true &&
      parseRoles_(findById_(readTable_('People').rows, cNo).roles).length === 0);
    var mL1again = cgSaveMember_({ token: tkE1, groupId: g1, personId: cL1, teamRole: 'leader' });
    check('cg: re-assigning upserts (one row per person per group)',
      mL1again.ok && mL1again.member.id === mL1.member.id &&
      readTable_('CgMembers').rows.filter(function (m) { return m.personId === cL1 && !m.removedAt; }).length === 1);

    // My Group vs admin view.
    var ovE1 = cgOverview_({ token: tkE1 });
    check('cg: elder with no group → no My Group, but every group listed',
      ovE1.ok && ovE1.isAdmin && ovE1.myGroups.length === 0 &&
      [g1, g2, g3, g4].every(function (id) { return !!findById_(ovE1.groups, id); }) &&
      ovE1.groups.every(function (x) { return !x.mine && x.label === x.name; }), ovE1.ok ? ovE1.myGroups : ovE1);
    var vE1 = cgGetGroup_({ token: tkE1, groupId: g1 });
    check('cg: elder viewing a group they are not in gets the group\'s name, not "My group"',
      vE1.ok && vE1.group.label === TEST_PREFIX + 'North' && vE1.group.mine === false && vE1.group.myTeamRole === '', vE1);
    var ovE2 = cgOverview_({ token: tkE2 });
    var vE2own = cgGetGroup_({ token: tkE2, groupId: g2 });
    var vE2other = cgGetGroup_({ token: tkE2, groupId: g1 });
    check('cg: elder who leads a group → that group is My group; other groups keep their names',
      ovE2.ok && ovE2.myGroups.length === 1 && ovE2.myGroups[0].id === g2 && ovE2.myGroups[0].label === CG_MY_GROUP_LABEL &&
      vE2own.ok && vE2own.group.mine && vE2own.group.myTeamRole === 'leader' &&
      vE2other.ok && !vE2other.group.mine && vE2other.group.label === TEST_PREFIX + 'North');
    var ovE3 = cgOverview_({ token: tkE3 });
    check('cg: elder who is a plain participant → My group with role member',
      ovE3.ok && ovE3.myGroups.length === 1 && ovE3.myGroups[0].id === g3 && ovE3.myGroups[0].myTeamRole === 'member');
    var ovL1 = cgOverview_({ token: tkL1 });
    check('cg: group leader sees only their own group',
      ovL1.ok && !ovL1.isAdmin && ovL1.myGroups.length === 1 && ovL1.myGroups[0].id === g1 &&
      ovL1.groups.length === 1 && ovL1.groups[0].label === CG_MY_GROUP_LABEL, ovL1);
    check('cg: group leader cannot open another group or the admin',
      cgGetGroup_({ token: tkL1, groupId: g2 }).error === 'forbidden' && cgAdmin_({ token: tkL1 }).error === 'forbidden' &&
      cgListHouseholds_({ token: tkL1, groupId: g2 }).error === 'forbidden');
    var ovGL0 = cgOverview_({ token: tkGL0 });
    check('cg: group_leader with no assignment → area opens, no groups at all',
      ovGL0.ok && ovGL0.myGroups.length === 0 && ovGL0.groups.length === 0 &&
      cgGetGroup_({ token: tkGL0, groupId: g1 }).error === 'forbidden', ovGL0);
    var adm = cgAdmin_({ token: tkE1 });
    check('cg: admin lists group leaders who have no group',
      adm.ok && adm.unassignedLeaders.some(function (x) { return x.id === cGL0; }) &&
      !adm.unassignedLeaders.some(function (x) { return x.id === cL1; }) &&
      JSON.stringify(adm.people).indexOf('@') === -1, adm.ok ? adm.unassignedLeaders : adm);

    // Group details: elders and the group's own leader; not support.
    var edL1 = cgSaveGroup_({ token: tkL1, id: g1, name: TEST_PREFIX + 'North', meets: 'Tue 7:30pm', area: 'North side' });
    check('cg: group leader edits their own group\'s details', edL1.ok && edL1.group.meets === 'Tue 7:30pm', edL1);
    check('cg: support cannot edit group details; leaders cannot edit other groups',
      cgSaveGroup_({ token: tkL2, id: g2, name: TEST_PREFIX + 'South', meets: 'x', area: '' }).error === 'forbidden' &&
      cgSaveGroup_({ token: tkL1, id: g2, name: TEST_PREFIX + 'South', meets: 'x', area: '' }).error === 'forbidden');
    // Security batch 1 (L4): existence and permission come before the name check (no learning other groups' names).
    var clashOther = cgSaveGroup_({ token: tkL1, id: g2, name: TEST_PREFIX + 'North', meets: '', area: '' });
    var clashGhost = cgSaveGroup_({ token: tkE1, id: TEST_PREFIX + 'nogroup', name: TEST_PREFIX + 'North', meets: '', area: '' });
    check('cg: cgSaveGroup checks the group and the permission before the name (forbidden / not-found, not "name taken")',
      clashOther.error === 'forbidden' && clashGhost.error === 'not-found', [clashOther, clashGhost]);

    // Families: picker (no contact details), place, status, remove, one group at a time. The church list (households)
    // came from the one-time import, which is gone (security batch 1), so the fixture rows are written directly.
    // Household ids are UUIDs, as Log.detail now carries them.
    var Gold = cgSaveGroup_({ token: tkE1, name: TEST_PREFIX + 'Old North', meets: 'Fri 7pm', area: 'Old area' });
    var oldNorthId = Gold.ok ? Gold.group.id : TEST_PREFIX + 'missing';
    var hhRivera = Utilities.getUuid(), hhPark = Utilities.getUuid(), hhKim = Utilities.getUuid();
    var hhExtra = [Utilities.getUuid(), Utilities.getUuid()];
    var nowHh = isoNow_();
    var hhRow = function (id, kind, last, status) {
      return { id: id, kind: kind, lastName: last, status: status, ownHousehold: false, adultChild: false, fromHousehold: '',
        createdAt: nowHh, updatedAt: nowHh, removedAt: '', legacyId: '' };
    };
    appendRows_('CgHouseholds', [hhRow(hhRivera, 'family', TEST_PREFIX + 'Rivera', ''), hhRow(hhPark, 'person', '', 'visitor'),
      hhRow(hhKim, 'person', '', ''), hhRow(hhExtra[0], 'person', '', ''), hhRow(hhExtra[1], 'person', '', '')]);
    var hpRow = function (hid, name, phone, email, child, age, order) {
      return { id: Utilities.getUuid(), householdId: hid, name: name, isChild: !!child, age: age || '', phone: phone || '',
        email: email || '', order: order, createdAt: nowHh, updatedAt: nowHh, removedAt: '', legacyId: '' };
    };
    appendRows_('CgHouseholdPeople', [
      hpRow(hhRivera, TEST_PREFIX + 'Ana Rivera', '555-0100', 'ana@example.test', false, '', 1),
      hpRow(hhRivera, TEST_PREFIX + 'Leo Rivera', '', '', true, '7', 2),
      hpRow(hhPark, TEST_PREFIX + 'Sam Park', '555-0199', 'sam.park@example.test', false, '', 1),
      hpRow(hhKim, TEST_PREFIX + 'Jo Kim', '', '', false, '', 1),
      hpRow(hhExtra[0], TEST_PREFIX + 'Extra One', '', '', false, '', 1),
      hpRow(hhExtra[1], TEST_PREFIX + 'Extra Two', '', '', false, '', 1)]);
    appendRow_('CgPlacements', { id: Utilities.getUuid(), householdId: hhRivera, groupId: oldNorthId, status: 'committed',
      addedBy: cE1, addedByName: '', createdAt: nowHh, updatedAt: nowHh, removedAt: '', legacyId: '' });
    appendRow_('CgGuide', { id: Utilities.getUuid(), kind: 'link', title: TEST_PREFIX + 'Uploaded slides', subtitle: '', body: '',
      url: '', note: '', featured: false, order: 0, createdBy: '', createdAt: nowHh, updatedAt: nowHh, deletedAt: '', legacyId: '' });

    var pick = cgListHouseholds_({ token: tkL1, groupId: g1 });
    var pickPark = pick.ok ? findById_(pick.households, hhPark) : null;
    var pickRivera = pick.ok ? findById_(pick.households, hhRivera) : null;
    check('cg: picker lists families with who is taken, and no phone numbers or emails',
      pick.ok && pickPark && !pickPark.placement && pickRivera && pickRivera.placement && !pickRivera.placement.here &&
      pickRivera.name === TEST_PREFIX + 'Rivera family' && JSON.stringify(pick).indexOf('555-0100') === -1 &&
      JSON.stringify(pick).indexOf('ana@example.test') === -1, pickRivera);
    check('cg: picker shows only the other group\'s name for a family placed elsewhere (no status, no placement id)',
      pickRivera && pickRivera.placement.groupName === TEST_PREFIX + 'Old North' && pickRivera.placement.status === undefined &&
      pickRivera.placement.placementId === '', pickRivera);
    var pl1 = cgPlace_({ token: tkL1, groupId: g1, householdId: hhPark });
    check('cg: leader adds a family to their group (status reached)',
      pl1.ok && pl1.placements.some(function (x) { return x.householdId === hhPark && x.status === 'reached'; }) &&
      pl1.group.counts.reached === 1, pl1);
    check('cg: a family is in one group at a time; leaders cannot place into other groups',
      cgPlace_({ token: tkE1, groupId: g2, householdId: hhPark }).error === 'validation-error' &&
      cgPlace_({ token: tkL1, groupId: g2, householdId: hhRivera }).error === 'forbidden' &&
      cgPlace_({ token: tkL1, groupId: g1, householdId: hhRivera }).error === 'validation-error');
    var plId = pl1.ok ? pl1.placementId : '';
    var st1 = cgUpdatePlacement_({ token: tkL1, id: plId, status: 'committed' });
    check('cg: leader updates a member status', st1.ok && st1.group.counts.committed === 1 &&
      cgUpdatePlacement_({ token: tkL1, id: plId, status: 'gone' }).error === 'validation-error' &&
      cgUpdatePlacement_({ token: tkL2, id: plId, status: 'notnow' }).error === 'forbidden');
    var vDet = cgGetGroup_({ token: tkE1, groupId: oldNorthId });
    check('cg: group screen shows contact details to the group (family members, kids)',
      vDet.ok && vDet.canManage === true && vDet.placements.length === 1 && vDet.placements[0].household.people.length === 2 &&
      vDet.placements[0].household.people[0].phone === '555-0100' && vDet.placements[0].household.people[1].child === true, vDet);
    var vL1 = cgGetGroup_({ token: tkL1, groupId: g1 });
    check('cg: the group\'s leader can manage it (canManage true, contact details shown)',
      vL1.ok && vL1.canManage === true && vL1.group.canManage === true &&
      vL1.placements.some(function (x) { return x.household.people[0].phone === '555-0199'; }), vL1);

    // Security batch 1 (H2/M1): a plain team "member" views the group but cannot manage it or see contact details.
    var vM = cgGetGroup_({ token: tkM, groupId: g1 });
    var vMtxt = JSON.stringify(vM);
    check('cg: a plain member sees the group without phones / emails (canManage false)',
      vM.ok && vM.canManage === false && vM.group.canManage === false && vM.group.myTeamRole === 'member' &&
      vM.placements.some(function (x) { return x.householdId === hhPark; }) &&
      vM.placements.every(function (x) {
        return x.household.people.every(function (pp) { return !('phone' in pp) && !('email' in pp); });
      }) && vMtxt.indexOf('555-0199') === -1 && vMtxt.indexOf('sam.park@example.test') === -1, vM);
    check('cg: a plain member cannot list the church families or place / move / remove anyone',
      cgListHouseholds_({ token: tkM, groupId: g1 }).error === 'forbidden' &&
      cgPlace_({ token: tkM, groupId: g1, householdId: hhKim }).error === 'forbidden' &&
      cgUpdatePlacement_({ token: tkM, id: plId, status: 'notnow' }).error === 'forbidden' &&
      cgUpdatePlacement_({ token: tkM, id: plId, remove: true }).error === 'forbidden' &&
      !findById_(readTable_('CgPlacements').rows, plId).removedAt);

    // Security batch 1 (H2): non-elders may add at most CG_PLACE_MAX_PER_HOUR families an hour; elders are not limited.
    CG_PLACE_MAX_PER_HOUR = 3;                                      // L1 already added Park (1) in this hour
    var rl1 = cgPlace_({ token: tkL1, groupId: g1, householdId: hhKim });
    var rl2 = cgPlace_({ token: tkL1, groupId: g1, householdId: hhExtra[0] });
    var rl3 = cgPlace_({ token: tkL1, groupId: g1, householdId: hhExtra[1] });
    check('cg: placing is rate-limited per person per hour (non-elders)',
      rl1.ok && rl2.ok && rl3.error === 'rate-limited' && rl3.retryAfterSec >= 60 &&
      !readTable_('CgPlacements').rows.some(function (r) { return r.householdId === hhExtra[1] && !r.removedAt; }), rl3);
    var rlKim = rl1.ok ? rl1.placementId : '';
    var unKim = cgUpdatePlacement_({ token: tkL1, id: rlKim, remove: true });
    check('cg: removing a family does not give the hourly allowance back',
      unKim.ok && cgPlace_({ token: tkL1, groupId: g1, householdId: hhKim }).error === 'rate-limited');
    var rlE = cgPlace_({ token: tkE1, groupId: g1, householdId: hhExtra[1] });
    check('cg: elders are not rate-limited', rlE.ok, rlE);
    advance(CODE_HOUR_MS + 60 * 1000);
    var rlLater = cgPlace_({ token: tkL1, groupId: g1, householdId: hhKim });
    check('cg: the limit clears after an hour', rlLater.ok, rlLater);
    CG_PLACE_MAX_PER_HOUR = savedPlaceMax;
    var plLogs = readTable_('Log').rows.filter(function (r) { return r.targetType === 'cg' && r.actorId === cL1; });
    var plLogPark = plLogs.filter(function (r) { return r.action === 'cg.place' && r.targetId === plId; })[0];
    var unLogKim = plLogs.filter(function (r) { return r.action === 'cg.unplace' && r.targetId === rlKim; })[0];
    check('cg: place / unplace Log rows carry the household id (UUID only, no names)',
      plLogPark && plLogPark.detail.indexOf('householdId=' + hhPark) !== -1 &&
      unLogKim && unLogKim.detail.indexOf('householdId=' + hhKim) !== -1 &&
      plLogPark.detail.indexOf('Park') === -1, [plLogPark, unLogKim]);

    /* ---- People linking + team roles from the family list (Dec 16, 2026) ---- */
    // Own groups, people and families, so none of the checks above or below are affected. Fixture rows are written
    // directly (the church list is frozen); every account the actions create is registered for cleanup by appendRow_.
    var fEmail = function (n) { return TEST_PREFIX + 'fl.' + n + '@example.test'; };
    var cA = TEST_PREFIX + 'flA', cS = TEST_PREFIX + 'flS', cB = TEST_PREFIX + 'flB', cLd = TEST_PREFIX + 'flLd';
    var cEx = TEST_PREFIX + 'flEx', cExOff = TEST_PREFIX + 'flOff', cDup = TEST_PREFIX + 'flDup', cR = TEST_PREFIX + 'flR';
    var cBob = TEST_PREFIX + 'flBob', cBulk = TEST_PREFIX + 'flBulk', cBulkSh = TEST_PREFIX + 'flBulkSh', cBulkKid = TEST_PREFIX + 'flBulkKid';
    var nowFl = isoNow_();
    [
      { id: cA, name: TEST_PREFIX + 'FL Leader', email: fEmail('a'), roles: 'group_leader' },       // leads GA
      { id: cS, name: TEST_PREFIX + 'FL Support', email: fEmail('s'), roles: 'group_leader' },      // support in GA
      { id: cB, name: TEST_PREFIX + 'FL Member', email: fEmail('b'), roles: 'group_leader' },       // plain member of GA
      { id: cLd, name: TEST_PREFIX + 'FL Other Leader', email: fEmail('ld'), roles: 'group_leader' },// second leader of GA
      { id: cEx, name: TEST_PREFIX + 'FL Existing', email: fEmail('ex'), roles: 'design' },
      { id: cExOff, name: TEST_PREFIX + 'FL Switched Off', email: fEmail('off'), roles: '', active: false },
      { id: cDup, name: TEST_PREFIX + 'Dana Duplicate', email: fEmail('dup-account'), roles: '' },
      { id: cR, name: TEST_PREFIX + 'FL Rate Leader', email: fEmail('r'), roles: 'group_leader' },
      { id: cBob, name: TEST_PREFIX + 'Bobby Linkable', email: fEmail('bobby-acct'), roles: '' },   // same person, other email
      { id: cBulk, name: TEST_PREFIX + 'FL Bulk', email: fEmail('bulk-match'), roles: '' },
      { id: cBulkSh, name: TEST_PREFIX + 'FL Bulk Shared', email: fEmail('bulk-shared'), roles: '' },
      { id: cBulkKid, name: TEST_PREFIX + 'FL Bulk Kid', email: fEmail('bulk-kid'), roles: '' }
    ].forEach(function (p) {
      if (p.active === undefined) p.active = true;
      p.assignmentEmails = true; p.createdAt = nowFl; p.updatedAt = nowFl;
      appendRow_('People', p);
    });
    var tkA = signIn(fEmail('a')).verify.token;
    var tkS = signIn(fEmail('s')).verify.token;
    var tkB = signIn(fEmail('b')).verify.token;
    var tkR = signIn(fEmail('r')).verify.token;
    check('cg link: test people signed in', !!(tkA && tkS && tkB && tkR));
    var GA = cgSaveGroup_({ token: tkE1, name: TEST_PREFIX + 'Link Group' });
    var GR = cgSaveGroup_({ token: tkE1, name: TEST_PREFIX + 'Rate Group' });
    var ga = GA.ok ? GA.group.id : '', gr = GR.ok ? GR.group.id : '';
    var mA = cgSaveMember_({ token: tkE1, groupId: ga, personId: cA, teamRole: 'leader' });
    cgSaveMember_({ token: tkE1, groupId: ga, personId: cS, teamRole: 'support' });
    cgSaveMember_({ token: tkE1, groupId: ga, personId: cB, teamRole: 'member' });
    cgSaveMember_({ token: tkE1, groupId: ga, personId: cLd, teamRole: 'leader' });
    cgSaveMember_({ token: tkE1, groupId: gr, personId: cR, teamRole: 'leader' });
    var flHh = {};     // household ids by key
    var flHpIds = {};  // household-person ids by key
    var flHhRows = [], flHpRows = [], flPlRows = [];
    var flHousehold = function (key, kind, gid, removed) {
      var id = Utilities.getUuid();
      flHh[key] = id;
      var r = hhRow(id, kind, kind === 'family' ? TEST_PREFIX + 'Linkable' : '', '');
      if (removed) r.removedAt = nowFl;
      flHhRows.push(r);
      if (gid) flPlRows.push({ id: Utilities.getUuid(), householdId: id, groupId: gid, status: 'reached', addedBy: cE1,
        addedByName: '', createdAt: nowFl, updatedAt: nowFl, removedAt: '', legacyId: '' });
      return id;
    };
    var flPerson_ = function (key, hid, name, email, child, age, removed) {
      var r = hpRow(hid, TEST_PREFIX + name, '', email, child, age, flHpRows.length + 1);
      if (removed) r.removedAt = nowFl;
      flHpIds[key] = r.id;
      flHpRows.push(r);
    };
    var hFam = flHousehold('fam', 'family', ga);
    flPerson_('bobby', hFam, 'Bobby Linkable', fEmail('bobby-list'), false, '');
    flPerson_('katie', hFam, 'Katie Linkable', fEmail('katie'), false, '');
    flPerson_('tim', hFam, 'Tim Linkable', fEmail('tim'), true, '7');
    flPerson_('teen', hFam, 'Teen Linkable', fEmail('teen'), false, '16');
    flPerson_('remy', hFam, 'Remy Removed', fEmail('remy'), false, '', true);
    flPerson_('nomail', flHousehold('nomail', 'person', ga), 'Nia Nomail', '', false, '');
    var hShare = flHousehold('share', 'family', ga);
    flPerson_('sharA', hShare, 'Shar One', fEmail('shared'), false, '');
    flPerson_('sharB', hShare, 'Shar Two', fEmail('shared'), false, '');
    flPerson_('exist', flHousehold('exist', 'person', ga), 'Exie Existing', fEmail('ex'), false, '');
    flPerson_('off', flHousehold('off', 'person', ga), 'Olly Off', fEmail('off'), false, '');
    flPerson_('elder', flHousehold('elder', 'person', ga), 'Elda Elder', cgEmail('e3'), false, '');
    flPerson_('self', flHousehold('self', 'person', ga), 'Self Leader', fEmail('a'), false, '');
    flPerson_('lead', flHousehold('lead', 'person', ga), 'Lead Other', fEmail('ld'), false, '');
    flPerson_('dup', flHousehold('dup', 'person', ga), 'Dana Duplicate', fEmail('dup-new'), false, '');
    flPerson_('lee', flHousehold('lee', 'person', ga), 'Lee Newcomer', fEmail('lee'), false, '');
    flPerson_('gone', flHousehold('gone', 'person', ga, true), 'Gina Gone', fEmail('gone'), false, '');
    flPerson_('out', flHousehold('out', 'person', ''), 'Otto Out', fEmail('out'), false, '');
    var rateKeys = [];
    for (var ri = 0; ri < 11; ri++) {
      rateKeys.push('rate' + ri);
      flPerson_('rate' + ri, flHousehold('rate' + ri, 'person', gr), 'Rate Person ' + ri, fEmail('rate' + ri), false, '');
    }
    // Rows for the one-time linker below (not placed in any group).
    var hBulk = flHousehold('bulk', 'family', '');
    flPerson_('bulkMatch', hBulk, 'Bulk Match', fEmail('bulk-match'), false, '');
    flPerson_('bulkShA', hBulk, 'Bulk Shared A', fEmail('bulk-shared'), false, '');
    flPerson_('bulkShB', hBulk, 'Bulk Shared B', fEmail('bulk-shared'), false, '');
    flPerson_('bulkNone', hBulk, 'Bulk No Account', fEmail('bulk-none'), false, '');
    flPerson_('bulkKid', hBulk, 'Bulk Kid', fEmail('bulk-kid'), true, '9');
    appendRows_('CgHouseholds', flHhRows);
    appendRows_('CgHouseholdPeople', flHpRows);
    appendRows_('CgPlacements', flPlRows);
    var hpOf = function (key) { return flHpIds[key]; };
    var flHp = function (key) { return findById_(readTable_('CgHouseholdPeople').rows, flHpIds[key]); };
    var flPeopleCount = function () { return readTable_('People').rows.length; };
    var flMembers = function (gid, pid) {
      return readTable_('CgMembers').rows.filter(function (m) { return m.groupId === gid && m.personId === pid && !m.removedAt; });
    };
    var setRole = function (tok, gid, key, role) {
      return cgSetFamilyRole_({ token: tok, groupId: gid, householdPersonId: flHpIds[key], teamRole: role });
    };
    var flFind = function (res, name) {
      var out = null;
      (res.placements || []).forEach(function (pl) {
        pl.household.people.forEach(function (x) { if (x.name === TEST_PREFIX + name) out = x; });
      });
      return out;
    };
    var accountByEmail = function (em) {
      return readTable_('People').rows.filter(function (r) { return normEmail_(r.email) === em; })[0] || null;
    };
    check('cg link: fixtures in place', GA.ok && GR.ok && mA.ok && flHp('bobby') && flHp('katie') && !flHp('bobby').personId, [GA, GR]);
    check('cg link: personId is a trailing column of CgHouseholdPeople and starts blank',
      TABS.CgHouseholdPeople[TABS.CgHouseholdPeople.length - 1] === 'personId' && readTable_('CgHouseholdPeople').rows.every(function (r) {
        return !testCreated_('CgHouseholdPeople', r.id) || r.personId === '';
      }));
    check('cg link: both actions are in the allowlist',
      typeof ACTIONS.cgLinkHouseholdPerson === 'function' && typeof ACTIONS.cgSetFamilyRole === 'function');

    // --- Stop point 1: elder ---
    var people0 = flPeopleCount();
    var lkBob = cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('bobby'), personId: cBob });
    var bobAcct = findById_(readTable_('People').rows, cBob);
    check('cg link: elder links a church-list person to an existing account by hand (a pointer only: no email, role or membership change)',
      lkBob.ok && lkBob.linked === true && flHp('bobby').personId === cBob && bobAcct.email === fEmail('bobby-acct') &&
      bobAcct.roles === '' && flMembers(ga, cBob).length === 0 && cgMemberRowsFor(cBob) === 0 && flPeopleCount() === people0, lkBob);
    check('cg link: linking is elder-only; children, inactive and unknown accounts, unknown people refused',
      cgLinkHouseholdPerson_({ token: tkA, householdPersonId: hpOf('katie'), personId: cBob }).error === 'forbidden' &&
      cgLinkHouseholdPerson_({ token: tkNo, householdPersonId: hpOf('katie'), personId: cBob }).error === 'forbidden' &&
      cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('tim'), personId: cBob }).error === 'validation-error' &&
      cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('teen'), personId: cBob }).error === 'validation-error' &&
      cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('katie'), personId: cExOff }).error === 'validation-error' &&
      cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('katie'), personId: TEST_PREFIX + 'nobody' }).error === 'not-found' &&
      cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('remy'), personId: cBob }).error === 'not-found' &&
      cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('gone'), personId: cBob }).error === 'not-found' &&
      cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: TEST_PREFIX + 'nohp', personId: cBob }).error === 'not-found' &&
      !flHp('katie').personId && !flHp('tim').personId && !flHp('teen').personId);
    var unBob = cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('bobby'), personId: '' });
    var reBob = cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('bobby'), personId: cBob });
    check('cg link: elder unlinks and relinks', unBob.ok && unBob.linked === false && reBob.ok && flHp('bobby').personId === cBob);

    var peopleBeforeRoles = flPeopleCount();
    var rKidE = setRole(tkE1, ga, 'tim', 'support');
    var rTeenE = setRole(tkE1, ga, 'teen', 'support');
    check('cg role: a child (isChild, or an age under 18) is refused, even for elders; nothing is created',
      rKidE.error === 'validation-error' && rTeenE.error === 'validation-error' && flPeopleCount() === peopleBeforeRoles &&
      !flHp('tim').personId && !flHp('teen').personId);
    check('cg role: removed person, removed household and a family not placed in this group are refused',
      setRole(tkE1, ga, 'remy', 'support').error === 'validation-error' &&
      setRole(tkE1, ga, 'gone', 'support').error === 'validation-error' &&
      setRole(tkE1, ga, 'out', 'support').error === 'validation-error' &&
      setRole(tkE1, gr, 'katie', 'support').error === 'validation-error' &&
      flPeopleCount() === peopleBeforeRoles);
    check('cg role: validation (unknown role, ids, group)',
      cgSetFamilyRole_({ token: tkE1, groupId: ga, householdPersonId: hpOf('katie'), teamRole: 'boss' }).error === 'validation-error' &&
      cgSetFamilyRole_({ token: tkE1, groupId: ga, householdPersonId: hpOf('katie') }).error === 'validation-error' &&
      cgSetFamilyRole_({ token: tkE1, groupId: ga, householdPersonId: 5, teamRole: 'support' }).error === 'validation-error' &&
      cgSetFamilyRole_({ token: tkE1, groupId: TEST_PREFIX + 'nogroup', householdPersonId: hpOf('katie'), teamRole: 'support' }).error === 'not-found' &&
      cgSetFamilyRole_({ token: 'nope', groupId: ga, householdPersonId: hpOf('katie'), teamRole: 'support' }).error === 'signed-out' &&
      cgSetFamilyRole_({ token: tkNo, groupId: ga, householdPersonId: hpOf('katie'), teamRole: 'support' }).error === 'forbidden');
    var rNoMail = setRole(tkE1, ga, 'nomail', 'support');
    var rShareA = setRole(tkE1, ga, 'sharA', 'support');
    var rShareB = setRole(tkE1, ga, 'sharB', 'support');
    check('cg role: no email, or an email shared by two people on the list, is refused (no account created)',
      rNoMail.error === 'validation-error' && rShareA.error === 'validation-error' && rShareB.error === 'validation-error' &&
      flPeopleCount() === peopleBeforeRoles && !accountByEmail(fEmail('shared')) && !flHp('sharA').personId, [rNoMail, rShareA]);
    var rOffE = setRole(tkE1, ga, 'off', 'support');
    check('cg role: an inactive account is refused, even for elders', rOffE.error === 'forbidden' &&
      flMembers(ga, cExOff).length === 0 && !flHp('off').personId && !bool_(findById_(readTable_('People').rows, cExOff).active));
    var rDupE = setRole(tkE1, ga, 'dup', 'support');
    check('cg role: a name that already has an unlinked hub account gets the link picker instead (elder), nothing created',
      rDupE.error === 'validation-error' && rDupE.duplicateName === true && flPeopleCount() === peopleBeforeRoles &&
      !accountByEmail(fEmail('dup-new')) && !flHp('dup').personId, rDupE);

    var rEx = setRole(tkE1, ga, 'exist', 'support');
    var exAcct = findById_(readTable_('People').rows, cEx);
    check('cg role: an existing email links to that account instead of creating one; its roles are kept and group_leader is added',
      rEx.ok && rEx.account === 'existing' && rEx.grantedAreaRole === true && flPeopleCount() === peopleBeforeRoles &&
      flHp('exist').personId === cEx && parseRoles_(exAcct.roles).join(',') === 'group_leader,design' &&
      flMembers(ga, cEx).length === 1 && flMembers(ga, cEx)[0].teamRole === 'support' &&
      flFind(rEx, 'Exie Existing').teamRole === 'support', rEx);
    var rBobS = setRole(tkE1, ga, 'bobby', 'support');
    check('cg role: a linked person uses the linked account (the email on the list is not used), and gets group_leader only',
      rBobS.ok && rBobS.account === 'linked' && flMembers(ga, cBob).length === 1 && flPeopleCount() === peopleBeforeRoles &&
      findById_(readTable_('People').rows, cBob).roles === 'group_leader' && !accountByEmail(fEmail('bobby-list')), rBobS);

    var rKatie = setRole(tkE1, ga, 'katie', 'support');
    var katieAcct = accountByEmail(fEmail('katie'));
    check('cg role: no account yet → one is created from the church list (name + email from the server), with ONLY group_leader',
      rKatie.ok && rKatie.account === 'created' && rKatie.grantedAreaRole === true && katieAcct &&
      katieAcct.name === TEST_PREFIX + 'Katie Linkable' && katieAcct.roles === 'group_leader' && bool_(katieAcct.active) &&
      flPeopleCount() === peopleBeforeRoles + 1 && flHp('katie').personId === katieAcct.id &&
      flMembers(ga, katieAcct.id).length === 1 && flMembers(ga, katieAcct.id)[0].teamRole === 'support', rKatie);
    var katieId = katieAcct ? katieAcct.id : '';
    var rKatie2 = setRole(tkE1, ga, 'katie', 'connector');
    var katieRows = readTable_('CgMembers').rows.filter(function (m) { return m.groupId === ga && m.personId === katieId; });
    check('cg role: saving again updates the same CgMembers row (no duplicate) and creates no second account',
      rKatie2.ok && rKatie2.account === 'linked' && rKatie2.grantedAreaRole === false && katieRows.length === 1 &&
      katieRows[0].teamRole === 'connector' && flPeopleCount() === peopleBeforeRoles + 1, rKatie2);
    var rKatieDup = setRole(tkE1, ga, 'katie', 'connector');
    check('cg role: re-saving the same role changes nothing',
      rKatieDup.ok && readTable_('CgMembers').rows.filter(function (m) { return m.personId === katieId; }).length === 1);
    var rKatieLeader = setRole(tkE1, ga, 'katie', 'leader');
    check('cg role: elders may make someone a leader', rKatieLeader.ok && flMembers(ga, katieId)[0].teamRole === 'leader');
    setRole(tkE1, ga, 'katie', 'support');
    // The area role is only ever added to: an elder-role account keeps exactly its roles.
    var rElderE = setRole(tkE1, ga, 'elder', 'member');
    check('cg role: an account that is already an elder keeps its roles untouched',
      rElderE.ok && parseRoles_(findById_(readTable_('People').rows, cE3).roles).join(',') === 'elder' && rElderE.grantedAreaRole === false, rElderE);
    var rElderBack = setRole(tkE1, ga, 'elder', 'none');
    check('cg role: "none" soft-removes the membership, keeps the account, the roles and the link',
      rElderBack.ok && flMembers(ga, cE3).length === 0 &&
      readTable_('CgMembers').rows.filter(function (m) { return m.groupId === ga && m.personId === cE3 && m.removedAt; }).length === 1 &&
      bool_(findById_(readTable_('People').rows, cE3).active) && flHp('elder').personId === cE3, rElderBack);
    var rNoneNobody = setRole(tkE1, ga, 'lee', 'none');
    check('cg role: "none" for someone with no account creates nothing',
      rNoneNobody.ok && rNoneNobody.account === 'none' && !accountByEmail(fEmail('lee')));

    check('cg role: a link on its own never creates a membership or a badge',
      cgMemberRowsFor(cBob) === 1 /* from the role above only */ && (function () {
        var linkedOnly = cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('self'), personId: cS });
        var back = cgLinkHouseholdPerson_({ token: tkE1, householdPersonId: hpOf('self'), personId: '' });
        return linkedOnly.ok && back.ok && flMembers(ga, cS).length === 1;   // cS is a member through its own explicit row only
      })());
    var vBadge = cgGetGroup_({ token: tkE1, groupId: ga });
    check('cg role: badges come from link + live membership + active account (Katie support, Bobby support, unlinked people none)',
      vBadge.ok && flFind(vBadge, 'Katie Linkable').teamRole === 'support' && flFind(vBadge, 'Bobby Linkable').teamRole === 'support' &&
      flFind(vBadge, 'Tim Linkable').teamRole === '' && flFind(vBadge, 'Lee Newcomer').teamRole === '' &&
      flFind(vBadge, 'Katie Linkable').linked === true && !!flFind(vBadge, 'Katie Linkable').id &&
      flFind(vBadge, 'Lee Newcomer').linked === false && vBadge.group.canAssignRoles === true, vBadge);
    // A switched-off account shows no badge, and assigning is refused.
    savePerson_({ token: tkE1, id: cEx, name: TEST_PREFIX + 'FL Existing', email: fEmail('ex'), roles: ['group_leader', 'design'], active: false });
    var vOffBadge = cgGetGroup_({ token: tkE1, groupId: ga });
    check('cg role: a deactivated account shows no badge and cannot be assigned from the family',
      flFind(vOffBadge, 'Exie Existing').teamRole === '' && setRole(tkE1, ga, 'exist', 'connector').error === 'forbidden' &&
      flMembers(ga, cEx).length === 1);
    savePerson_({ token: tkE1, id: cEx, name: TEST_PREFIX + 'FL Existing', email: fEmail('ex'), roles: ['group_leader', 'design'], active: true });

    // --- Plain member and non-managers ---
    var vMemFl = cgGetGroup_({ token: tkB, groupId: ga });
    var vMemFlTxt = JSON.stringify(vMemFl);
    var memKatie = vMemFl.ok ? flFind(vMemFl, 'Katie Linkable') : null;
    check('cg role: a plain member sees the team badge but no id, link flag, phone or email',
      vMemFl.ok && vMemFl.canManage === false && vMemFl.group.canAssignRoles === false && memKatie && memKatie.teamRole === 'support' &&
      !('id' in memKatie) && !('linked' in memKatie) && !('phone' in memKatie) && !('email' in memKatie) &&
      vMemFlTxt.indexOf('@') === -1, memKatie);
    check('cg role: a plain member cannot assign or link',
      setRole(tkB, ga, 'lee', 'member').error === 'forbidden' &&
      cgLinkHouseholdPerson_({ token: tkB, householdPersonId: hpOf('lee'), personId: cBob }).error === 'forbidden');
    var vLeadFl = cgGetGroup_({ token: tkA, groupId: ga });
    var leadKatie = vLeadFl.ok ? flFind(vLeadFl, 'Katie Linkable') : null;
    check('cg role: the group\'s leader sees ids and link flags (canAssignRoles true); support and member do not get canAssignRoles',
      vLeadFl.ok && vLeadFl.group.canAssignRoles === true && leadKatie && !!leadKatie.id && leadKatie.linked === true &&
      leadKatie.teamRole === 'support' && cgGetGroup_({ token: tkS, groupId: ga }).group.canAssignRoles === false &&
      (cgOverview_({ token: tkA }).myGroups.filter(function (g) { return g.id === ga; })[0] || {}).canAssignRoles === true, vLeadFl.ok ? vLeadFl.group : vLeadFl);

    // --- Stop point 2: leader delegation ---
    var peopleBeforeLead = flPeopleCount();
    var lLeader = setRole(tkA, ga, 'lee', 'leader');
    check('cg role (leader): cannot assign the leader role; nothing is created',
      lLeader.error === 'forbidden' && flPeopleCount() === peopleBeforeLead && !accountByEmail(fEmail('lee')));
    check('cg role (leader): support and connector cannot assign roles (even to a plain member)',
      setRole(tkS, ga, 'lee', 'member').error === 'forbidden' && setRole(tkS, ga, 'lee', 'none').error === 'forbidden' &&
      flPeopleCount() === peopleBeforeLead);
    cgSaveMember_({ token: tkE1, groupId: ga, personId: cB, teamRole: 'connector' });
    check('cg role (leader): a connector cannot assign roles either',
      setRole(tkB, ga, 'lee', 'member').error === 'forbidden' && flPeopleCount() === peopleBeforeLead);
    check('cg role (leader): cannot touch a leader\'s row, their own row or an elder\'s row',
      setRole(tkA, ga, 'lead', 'support').error === 'forbidden' && setRole(tkA, ga, 'lead', 'none').error === 'forbidden' &&
      setRole(tkA, ga, 'self', 'none').error === 'forbidden' && setRole(tkA, ga, 'self', 'member').error === 'forbidden' &&
      setRole(tkA, ga, 'elder', 'member').error === 'forbidden' && setRole(tkA, ga, 'elder', 'none').error === 'forbidden' &&
      flMembers(ga, cLd)[0].teamRole === 'leader' && flMembers(ga, cA)[0].teamRole === 'leader' && !flHp('lead').personId &&
      !flHp('self').personId && flHp('elder').personId === cE3);
    check('cg role (leader): cannot link to or reactivate an inactive account; cannot link by hand',
      setRole(tkA, ga, 'off', 'member').error === 'forbidden' && flMembers(ga, cExOff).length === 0 &&
      !bool_(findById_(readTable_('People').rows, cExOff).active) &&
      cgLinkHouseholdPerson_({ token: tkA, householdPersonId: hpOf('lee'), personId: cBob }).error === 'forbidden');
    var rDupL = setRole(tkA, ga, 'dup', 'member');
    check('cg role (leader): a name that already has an unlinked hub account is refused (ask an elder), nothing created',
      rDupL.error === 'forbidden' && rDupL.message === CG_DUPLICATE_NAME && flPeopleCount() === peopleBeforeLead &&
      !accountByEmail(fEmail('dup-new')), rDupL);
    check('cg role (leader): cannot assign in a group they do not lead, or to someone not placed in their group',
      cgSetFamilyRole_({ token: tkA, groupId: g2, householdPersonId: hpOf('lee'), teamRole: 'member' }).error === 'forbidden' &&
      cgSetFamilyRole_({ token: tkA, groupId: gr, householdPersonId: hpOf('rate0'), teamRole: 'member' }).error === 'forbidden' &&
      setRole(tkA, ga, 'out', 'member').error === 'validation-error' && setRole(tkA, ga, 'tim', 'member').error === 'validation-error' &&
      setRole(tkA, ga, 'nomail', 'member').error === 'validation-error' && setRole(tkA, ga, 'sharA', 'member').error === 'validation-error' &&
      flPeopleCount() === peopleBeforeLead);
    var rLee = setRole(tkA, ga, 'lee', 'member');
    var leeAcct = accountByEmail(fEmail('lee'));
    check('cg role (leader): can add a plain member from the family (account created with only group_leader, no email field in the request)',
      rLee.ok && rLee.account === 'created' && leeAcct && leeAcct.roles === 'group_leader' && flMembers(ga, leeAcct.id).length === 1 &&
      flMembers(ga, leeAcct.id)[0].createdBy === cA && flPeopleCount() === peopleBeforeLead + 1 && !('email' in rLee), rLee);
    var rLee2 = setRole(tkA, ga, 'lee', 'connector');
    var rLee3 = setRole(tkA, ga, 'lee', 'support');
    check('cg role (leader): can set support / connector / member and change them again',
      rLee2.ok && rLee3.ok && flMembers(ga, leeAcct.id).length === 1 && flMembers(ga, leeAcct.id)[0].teamRole === 'support');
    var rLeeNone = setRole(tkA, ga, 'lee', 'none');
    check('cg role (leader): can remove a non-leader (soft; the account and roles stay)',
      rLeeNone.ok && flMembers(ga, leeAcct.id).length === 0 && bool_(findById_(readTable_('People').rows, leeAcct.id).active) &&
      findById_(readTable_('People').rows, leeAcct.id).roles === 'group_leader');
    check('cg role: leaders can only add to roles; an elder\'s later change to roles is never undone by a re-assign',
      (function () {
        savePerson_({ token: tkE1, id: leeAcct.id, name: TEST_PREFIX + 'Lee Newcomer', email: fEmail('lee'), roles: ['group_leader', 'calendar'] });
        var again = setRole(tkA, ga, 'lee', 'member');
        return again.ok && parseRoles_(findById_(readTable_('People').rows, leeAcct.id).roles).join(',') === 'group_leader,calendar';
      })());

    // Rate limit (non-elders): CG_MEMBER_MAX_PER_HOUR new CgMembers rows an hour; removed rows still count.
    var rateOk = 0, rateRes = [];
    for (var rj = 0; rj < 10; rj++) { var rr = setRole(tkR, gr, 'rate' + rj, 'member'); rateRes.push(rr); if (rr.ok) rateOk++; }
    var peopleBeforeRate = flPeopleCount();
    var rate11 = setRole(tkR, gr, 'rate10', 'member');
    check('cg role (leader): the 11th new role in an hour is rate-limited (CG_MEMBER_MAX_PER_HOUR = 10), nothing is created',
      CG_MEMBER_MAX_PER_HOUR === 10 && rateOk === 10 && rate11.error === 'rate-limited' && rate11.retryAfterSec >= 60 &&
      flPeopleCount() === peopleBeforeRate && !accountByEmail(fEmail('rate10')), [rateOk, rate11]);
    var rateRemove = setRole(tkR, gr, 'rate0', 'none');
    check('cg role (leader): removing someone does not give the hourly allowance back; changing an existing role is not limited',
      rateRemove.ok && setRole(tkR, gr, 'rate10', 'member').error === 'rate-limited' && setRole(tkR, gr, 'rate1', 'support').ok);
    var rateElder = setRole(tkE1, gr, 'rate10', 'member');
    check('cg role: elders are not rate-limited', rateElder.ok && !!accountByEmail(fEmail('rate10')), rateElder);
    advance(CODE_HOUR_MS + 60 * 1000);
    check('cg role (leader): the limit clears after an hour', setRole(tkR, gr, 'rate0', 'member').ok);

    // One-time linker (editor function): dry run writes nothing; the real run links only unambiguous adults.
    var bulkDry = linkCgPeopleByEmail();
    check('cg link: linkCgPeopleByEmail() with no argument is a dry run (nothing written; counts only)',
      /dryRun=true/.test(bulkDry) && /linked=0/.test(bulkDry) && !flHp('bulkMatch').personId && bulkDry.indexOf('@') === -1 &&
      bulkDry.indexOf(TEST_PREFIX) === -1, bulkDry);
    var bulkReal = linkCgPeopleByEmailApply();
    check('cg link: the real run links only a unique adult match; shared email, no account, children and inactive accounts are left alone',
      /dryRun=false/.test(bulkReal) && flHp('bulkMatch').personId === cBulk && !flHp('bulkShA').personId && !flHp('bulkShB').personId &&
      !flHp('bulkNone').personId && !flHp('bulkKid').personId && !flHp('off').personId && bulkReal.indexOf('@') === -1, bulkReal);
    var bulkAgain = linkCgPeopleByEmail(false);
    check('cg link: the real run is repeatable (nothing more to link), and People are untouched',
      /linked=0/.test(bulkAgain) && flMembers(ga, cBulk).length === 0 && findById_(readTable_('People').rows, cBulk).roles === '');

    // Logs: ids and roles only.
    var flActors = [cE1, cA, cR];
    var flLogs = readTable_('Log').rows.filter(function (r) {
      return flActors.indexOf(r.actorId) !== -1 && (r.targetType === 'cg' || r.action === 'person.add' || r.action === 'person.update') &&
        /^(cg\.(link|unlink|member\.(add|update|remove))|person\.(add|update))$/.test(r.action);
    });
    var flNames = ['Bobby', 'Katie', 'Linkable', 'Newcomer', 'Duplicate', 'Existing', 'Rate Person', 'Exie', 'example.test'];
    var addLog = flLogs.filter(function (r) { return r.action === 'person.add' && r.actorId === cA; })[0];
    check('cg role: Log rows carry ids and roles only (no names, no emails); person.add says roles=group_leader; via=cg',
      flLogs.length >= 20 && flLogs.every(function (r) {
        var det = String(r.detail).replace(/(householdId|householdPersonId)=[0-9a-f-]{36}/gi, '$1=');
        return det.indexOf('@') === -1 && flNames.every(function (n) { return det.indexOf(n) === -1; });
      }) && addLog && addLog.detail === 'roles=group_leader; via=cg' && addLog.affectedPersonId === addLog.targetId &&
      flLogs.some(function (r) { return r.action === 'cg.link' && r.detail === 'via=family'; }) &&
      flLogs.some(function (r) { return r.action === 'cg.link' && r.detail === 'via=elder'; }) &&
      flLogs.some(function (r) { return r.action === 'cg.unlink'; }) &&
      flLogs.some(function (r) { return r.action === 'cg.member.add' && /householdPersonId=[0-9a-f-]{36}$/.test(r.detail); }) &&
      flLogs.some(function (r) { return r.action === 'cg.member.update'; }) && flLogs.some(function (r) { return r.action === 'cg.member.remove'; }),
      flLogs.length);
    var bulkLog = readTable_('Log').rows.filter(function (r) { return r.action === 'cg.link.bulk' && testCreated_('Log', r.id); })[0];
    check('cg link: the bulk linker logs a count only', bulkLog && /^linked=\d+; via=email$/.test(bulkLog.detail), bulkLog);

    // Guests (new-guest handoff).
    check('cg: guest validation', cgSaveGuest_({ token: tkL1, groupId: g1, name: '' }).error === 'validation-error' &&
      cgSaveGuest_({ token: tkL1, groupId: g1, name: TEST_PREFIX + 'G', sunday: '2026-13-40' }).error === 'validation-error' &&
      cgSaveGuest_({ token: tkL1, groupId: g1, name: TEST_PREFIX + 'G', status: 'vip' }).error === 'validation-error' &&
      cgSaveGuest_({ token: tkL1, groupId: g2, name: TEST_PREFIX + 'G' }).error === 'forbidden');
    var gu1 = cgSaveGuest_({ token: tkL1, groupId: g1, name: TEST_PREFIX + 'Guest One', contact: 'call', sunday: '2026-12-06',
      usher: 'Kim', note: 'Has kids' });
    var guId = gu1.ok ? gu1.guest.id : '';
    check('cg: leader logs a new guest for their group', gu1.ok && gu1.guest.status === 'new' && gu1.group.counts.newGuests === 1 &&
      gu1.guests.some(function (x) { return x.id === guId; }), gu1);
    var gu2 = cgSaveGuest_({ token: tkL1, id: guId, groupId: g1, name: TEST_PREFIX + 'Guest One', contact: 'call', sunday: '2026-12-06',
      usher: 'Kim', note: 'Has kids', status: 'reached' });
    check('cg: leader updates the guest; moving a guest to another group is elders only',
      gu2.ok && gu2.guest.status === 'reached' &&
      cgSaveGuest_({ token: tkL1, id: guId, groupId: g2, name: TEST_PREFIX + 'Guest One' }).error === 'forbidden');
    var vMg = cgGetGroup_({ token: tkM, groupId: g1 });
    var vMgGuest = vMg.ok ? findById_(vMg.guests, guId) : null;
    check('cg: a plain member sees guest names but not their contact or notes',
      vMgGuest && vMgGuest.name === TEST_PREFIX + 'Guest One' && vMgGuest.contact === '' && vMgGuest.note === '' &&
      JSON.stringify(vMg).indexOf('Has kids') === -1, vMgGuest);
    check('cg: a plain member cannot log, edit or delete guests',
      cgSaveGuest_({ token: tkM, groupId: g1, name: TEST_PREFIX + 'Member Guest' }).error === 'forbidden' &&
      cgSaveGuest_({ token: tkM, id: guId, groupId: g1, name: TEST_PREFIX + 'Guest One', status: 'new' }).error === 'forbidden' &&
      cgDeleteGuest_({ token: tkM, id: guId }).error === 'forbidden' &&
      !findById_(readTable_('CgGuests').rows, guId).deletedAt);
    var gu3 = cgSaveGuest_({ token: tkE1, id: guId, groupId: g2, name: TEST_PREFIX + 'Guest One', status: 'new' });
    check('cg: elder hands a guest to another group', gu3.ok && gu3.guest.groupId === g2 &&
      cgOverview_({ token: tkE2 }).myGroups[0].counts.newGuests === 1, gu3);
    check('cg: guests listed in the elder admin with their group',
      cgAdmin_({ token: tkE1 }).guests.some(function (x) { return x.id === guId && x.groupName === TEST_PREFIX + 'South'; }));
    var guDel = cgDeleteGuest_({ token: tkE2, id: guId });
    var guRow = findById_(readTable_('CgGuests').rows, guId);
    check('cg: deleting a guest is soft', guDel.ok && guRow && !!guRow.deletedAt &&
      !guDel.guests.some(function (x) { return x.id === guId; }) && cgDeleteGuest_({ token: tkE2, id: guId }).error === 'not-found');

    // Guide library + materials.
    check('cg: guide writes are elder-only',
      cgSaveGuide_({ token: tkL1, kind: 'page', title: TEST_PREFIX + 'x', body: 'x' }).error === 'forbidden' &&
      cgDeleteGuide_({ token: tkL1, id: 'x' }).error === 'forbidden');
    check('cg: guide validation (kind, body, https only)',
      cgSaveGuide_({ token: tkE1, kind: 'lesson', title: TEST_PREFIX + 'x', body: 'x' }).error === 'validation-error' &&
      cgSaveGuide_({ token: tkE1, kind: 'page', title: TEST_PREFIX + 'x', body: ' ' }).error === 'validation-error' &&
      cgSaveGuide_({ token: tkE1, kind: 'link', title: TEST_PREFIX + 'x', url: 'http://example.test' }).error === 'validation-error' &&
      cgSaveGuide_({ token: tkE1, kind: 'link', title: TEST_PREFIX + 'x', url: 'javascript:alert(1)' }).error === 'validation-error');
    var gp = cgSaveGuide_({ token: tkE1, kind: 'page', title: TEST_PREFIX + 'Hosting well', subtitle: '=1+1',
      body: '## Welcome\n- Name tags\n' + new Array(3000).join('x') });
    var gl = cgSaveGuide_({ token: tkE1, kind: 'link', title: TEST_PREFIX + 'Sign-up sheet', url: 'https://example.test/s', featured: true });
    var gpRow = gp.ok ? findById_(readTable_('CgGuide').rows, gp.item.id) : null;
    check('cg: elder adds a guide page (long text kept, formulas stored as text) and a link',
      gp.ok && gl.ok && gpRow && gpRow.body.length > 2500 && cgNoFormula('CgGuide', gpRow, 'subtitle') &&
      gpRow.subtitle.replace(/^'/, '') === '=1+1' && gp.item.subtitle === '=1+1' &&
      gl.item.url === 'https://example.test/s' && gl.item.featured === true, gp);
    var lgL1 = cgListGuide_({ token: tkL1 });
    var lgE1 = cgListGuide_({ token: tkE1 });
    check('cg: leaders read the guide (no edit); links needing a Drive link shown to elders only',
      lgL1.ok && !lgL1.canEdit && lgL1.pages.some(function (x) { return x.id === gp.item.id && x.body.indexOf('Welcome') !== -1; }) &&
      !lgL1.links.some(function (x) { return x.needsLink; }) && lgE1.canEdit &&
      lgE1.links.some(function (x) { return x.needsLink && x.title === TEST_PREFIX + 'Uploaded slides'; }), lgL1);
    var gpEd = cgSaveGuide_({ token: tkE1, id: gp.item.id, title: TEST_PREFIX + 'Hosting well', body: 'Short now.', order: 3 });
    check('cg: elder edits a guide page; kind cannot change', gpEd.ok && gpEd.item.body === 'Short now.' && gpEd.item.order === 3 &&
      cgSaveGuide_({ token: tkE1, id: gp.item.id, kind: 'link', title: 'x', url: 'https://x.test' }).error === 'validation-error');
    var gdDel = cgDeleteGuide_({ token: tkE1, id: gl.item.id });
    check('cg: guide delete is soft', gdDel.ok && !!findById_(readTable_('CgGuide').rows, gl.item.id).deletedAt &&
      !cgListGuide_({ token: tkE1 }).links.some(function (x) { return x.id === gl.item.id; }));

    // Weekly discussion questions.
    var qOk = { token: tkE1, sunday: '2031-01-05', passage: 'Luke 15:11-32', title: TEST_PREFIX + 'Coming Home', preacher: 'Sample', body: '1. What?\\n2. =Why?' };
    var qWith = function (o) { var c = {}; Object.keys(qOk).forEach(function (k) { c[k] = qOk[k]; }); Object.keys(o).forEach(function (k) { c[k] = o[k]; }); return c; };
    check('cg questions: writes are elder-only', cgSaveQuestions_(qWith({ token: tkL1 })).error === 'forbidden' &&
      cgDeleteQuestions_({ token: tkL1, id: 'x' }).error === 'forbidden' && cgSaveQuestions_(qWith({ token: tkNo })).error === 'forbidden');
    check('cg questions: validation', ['sunday', 'passage', 'title', 'body'].every(function (k) {
      var o = {}; o[k] = ''; return cgSaveQuestions_(qWith(o)).field === k; }) && cgSaveQuestions_(qWith({ sunday: '2031-02-30' })).field === 'sunday' &&
      cgSaveQuestions_(qWith({ email: 'yes' })).field === 'email');
    var qMails = sentEmails.length;
    var q1 = cgSaveQuestions_(qWith({ email: true }));
    var qTo = sentEmails.slice(qMails).map(function (m) { return m.to; });
    check('cg questions: a post emails leaders and support leaders once each, never members, the poster or turned-off accounts',
      q1.ok && q1.emailed === qTo.length && qTo.length > 0 && qTo.indexOf(cgEmail('l1')) !== -1 && qTo.indexOf(cgEmail('m1')) === -1 &&
      qTo.indexOf(cgEmail('off')) === -1 && qTo.indexOf(cgEmail('e1')) === -1 &&
      qTo.every(function (x, i) { return qTo.indexOf(x) === i && x.indexOf(TEST_PREFIX) === 0; }), { q: q1, to: qTo.length });
    check('cg questions: one set per date; an edit never emails', cgSaveQuestions_(qOk).field === 'sunday' &&
      cgSaveQuestions_(qWith({ id: q1.item.id, title: TEST_PREFIX + 'Home', email: true })).item.title === TEST_PREFIX + 'Home' &&
      sentEmails.length === qMails + qTo.length);
    var qL = cgListGuide_({ token: tkL1 });
    check('cg questions: leaders read them (no email list); Home and the overview carry the latest without its text',
      qL.questions.length === 1 && qL.questions[0].body === '1. What?\\n2. =Why?' && qL.questionsEmail === undefined &&
      cgListGuide_({ token: tkE1 }).questionsEmail.count >= 1 && cgOverview_({ token: tkL1 }).questions.id === q1.item.id &&
      cgOverview_({ token: tkL1 }).questions.body === undefined && getHome_({ token: tkL1 }).questions.id === q1.item.id &&
      getHome_({ token: tkNo }).questions === null, qL.questions);
    check('cg questions: delete is soft and frees the date', cgDeleteQuestions_({ token: tkE1, id: q1.item.id }).ok &&
      !cgListGuide_({ token: tkL1 }).questions.length && cgDeleteQuestions_({ token: tkE1, id: q1.item.id }).error === 'not-found' &&
      cgSaveQuestions_(qOk).ok);

    // Remove a team member (soft; person and roles untouched).
    var rmL2 = cgRemoveMember_({ token: tkE1, id: mL2.member.id });
    check('cg: removing an assignment is elder-only and soft; the person keeps their roles',
      cgRemoveMember_({ token: tkL1, id: mL1.member.id }).error === 'forbidden' && rmL2.ok &&
      cgOverview_({ token: tkL2 }).myGroups.length === 0 &&
      parseRoles_(findById_(readTable_('People').rows, cL2).roles).indexOf('group_leader') !== -1 &&
      !!readTable_('CgMembers').rows.filter(function (m) { return m.id === mL2.member.id; })[0].removedAt);

    // Archive (soft remove) and restore.
    check('cg: archiving is elder-only (leaders cannot remove their group)',
      cgArchiveGroup_({ token: tkL1, id: g1, archived: true }).error === 'forbidden' &&
      cgArchiveGroup_({ token: tkE1, id: g1, archived: 'yes' }).error === 'validation-error');
    var peopleBeforeArch = readTable_('People').rows.length;
    var hhBeforeArch = readTable_('CgHouseholds').rows.filter(function (r) { return !r.removedAt; }).length;
    var arG1 = cgArchiveGroup_({ token: tkE1, id: g1, archived: true });
    var ovL1b = cgOverview_({ token: tkL1 });
    check('cg: archived group leaves every list; its leader has no My Group and cannot open it',
      arG1.ok && arG1.group.archived && ovL1b.ok && ovL1b.myGroups.length === 0 &&
      cgGetGroup_({ token: tkL1, groupId: g1 }).error === 'not-found' &&
      !cgOverview_({ token: tkE1 }).groups.some(function (x) { return x.id === g1; }) &&
      cgAdmin_({ token: tkE1 }).groups.some(function (x) { return x.id === g1 && x.archived; }), arG1);
    check('cg: archiving deletes no people, families or rows',
      readTable_('People').rows.length === peopleBeforeArch &&
      readTable_('CgHouseholds').rows.filter(function (r) { return !r.removedAt; }).length === hhBeforeArch &&
      bool_(findById_(readTable_('People').rows, cL1).active) &&
      !readTable_('CgMembers').rows.filter(function (m) { return m.id === mL1.member.id; })[0].removedAt &&
      !findById_(readTable_('CgPlacements').rows, plId).removedAt);
    var freePick = cgListHouseholds_({ token: tkE1, groupId: g2 });
    check('cg: families of an archived group are free to place elsewhere',
      freePick.ok && !findById_(freePick.households, hhPark).placement);
    var plElsewhere = cgPlace_({ token: tkE1, groupId: g2, householdId: hhPark });
    var reG1 = cgArchiveGroup_({ token: tkE1, id: g1, archived: false });
    check('cg: restoring a group brings back its team; families placed elsewhere meanwhile stay there',
      plElsewhere.ok && reG1.ok && !reG1.group.archived && reG1.released === 1 &&
      cgOverview_({ token: tkL1 }).myGroups.length === 1 &&
      !!findById_(readTable_('CgPlacements').rows, plId).removedAt, reG1);

    // Logging: CG rows never carry congregant names or contact details; getUpdates ignores them.
    var cgActors = [cE1, cE2, cE3, cL1, cL2];
    var cgLogs = readTable_('Log').rows.filter(function (r) { return r.targetType === 'cg' && cgActors.indexOf(r.actorId) !== -1; });
    check('cg: changes logged (targetType cg) without family / guest names or contact details',
      cgLogs.length >= 10 && cgLogs.every(function (r) {
        var det = String(r.detail).replace(/(householdId|householdPersonId)=[0-9a-f-]{36}/gi, '$1=');   // a UUID may contain "555"
        return det.indexOf('Guest One') === -1 && det.indexOf('Rivera') === -1 && det.indexOf('Park') === -1 &&
          det.indexOf('555') === -1 && det.indexOf('@') === -1;
      }), cgLogs.length);
    var uCg = getUpdates_({ token: tkE1 });
    check('cg: Updates feed never shows Community Groups rows',
      uCg.ok && uCg.updates.every(function (u) { return u.kind === 'project' || u.kind === 'task'; }), uCg);

    /* ---------------- Journey Class ---------------- */
    // Live Jc* rows (demo or real) may exist: every check below is relative to the __test__ rows this run creates.
    var jE1 = TEST_PREFIX + 'jcE1', jE2 = TEST_PREFIX + 'jcE2', jL = TEST_PREFIX + 'jcL', jNo = TEST_PREFIX + 'jcNo';
    var jcEmail = function (n) { return TEST_PREFIX + 'jc.' + n + '@example.test'; };
    var nowJc = isoNow_();
    [
      { id: jE1, name: TEST_PREFIX + 'JC Elder One', email: jcEmail('e1'), roles: 'elder' },
      { id: jE2, name: TEST_PREFIX + 'JC Elder Two', email: jcEmail('e2'), roles: 'elder' },
      { id: jL, name: TEST_PREFIX + 'JC Group Leader', email: jcEmail('l'), roles: 'group_leader' },
      { id: jNo, name: TEST_PREFIX + 'JC No Role', email: jcEmail('none'), roles: '' }
    ].forEach(function (p) {
      p.active = true; p.assignmentEmails = true; p.createdAt = nowJc; p.updatedAt = nowJc;
      appendRow_('People', p);
    });
    var tjE1 = signIn(jcEmail('e1')).verify.token;
    var tjE2 = signIn(jcEmail('e2')).verify.token;
    var tjL = signIn(jcEmail('l')).verify.token;
    var tjNo = signIn(jcEmail('none')).verify.token;
    check('jc: test people signed in', !!(tjE1 && tjE2 && tjL && tjNo));
    var todayJ = todayIn_(hubTimezone_());
    var pv = function (res, id) { return res && Array.isArray(res.prospects) ? findById_(res.prospects, id) : null; };
    var sv = function (res, id) { return res && Array.isArray(res.students) ? findById_(res.students, id) : null; };
    var isInvalid = function (r, field) { return !!r && r.error === 'validation-error' && (field === undefined || r.field === field); };

    // Access: elders only, on every action; the tile is live.
    check('jc: signed out → signed-out', journeyGet_({ token: 'nope' }).error === 'signed-out' &&
      jcSaveTerm_({ token: 'nope', name: 'x', startDate: '2027-01-14' }).error === 'signed-out');
    var jcWrites = [
      function (t) { return jcSaveTerm_({ token: t, name: TEST_PREFIX + 'T', startDate: '2027-01-14' }); },
      function (t) { return jcSaveWeek_({ token: t, id: 'x', milestone: 'm' }); },
      function (t) { return jcSaveProspect_({ token: t, name: TEST_PREFIX + 'P' }); },
      function (t) { return jcClaimProspect_({ token: t, id: 'x', op: 'claim' }); },
      function (t) { return jcSetProspectStatus_({ token: t, id: 'x', status: 'reached_out' }); },
      function (t) { return jcSaveStudent_({ token: t, termId: 'x', name: TEST_PREFIX + 'S' }); },
      function (t) { return jcSaveInterview_({ token: t, id: 'x', joining: 'yes' }); },
      function (t) { return jcSaveChild_({ token: t, studentId: 'x', name: TEST_PREFIX + 'C' }); },
      function (t) { return jcSaveVolunteer_({ token: t, name: TEST_PREFIX + 'V' }); },
      function (t) { return jcDelete_({ token: t, kind: 'prospect', id: 'x' }); },
      function (t) { return jcSetAttendance_({ token: t, termId: 'x', week: 1, personType: 'student', personId: 'x', present: true }); },
      function (t) { return jcSetAttendance_({ token: t, termId: 'x', week: 1, personType: 'child', personId: 'x', present: true }); },
      function (t) { return jcSaveChildcare_({ token: t, termId: 'x', week: 1, room: 'r' }); }
    ];
    var jcTermsBefore = readTable_('JcTerms').rows.length;
    var jcProspectsBefore = readTable_('JcProspects').rows.length;
    check('jc: not an elder (group leader, no role) → forbidden on every Journey action, nothing written',
      [tjL, tjNo].every(function (t) {
        return journeyGet_({ token: t }).error === 'forbidden' && jcWrites.every(function (f) { return f(t).error === 'forbidden'; });
      }) && readTable_('JcTerms').rows.length === jcTermsBefore && readTable_('JcProspects').rows.length === jcProspectsBefore);
    var jcArea = (me_({ token: tjE1 }).areas || []).filter(function (a) { return a.key === 'journey_class'; })[0];
    check('jc: Journey Class tile is live for elders and absent for everyone else',
      !!jcArea && jcArea.state === 'built' && keysOf(me_({ token: tjL }).areas).indexOf('journey_class') === -1 &&
      keysOf(me_({ token: tjNo }).areas).indexOf('journey_class') === -1);
    check('jc: every Journey action is in the allowlist',
      ['journeyGet', 'jcSaveTerm', 'jcSaveWeek', 'jcSaveProspect', 'jcClaimProspect', 'jcSetProspectStatus', 'jcSaveStudent',
        'jcSaveInterview', 'jcSaveChild', 'jcSaveVolunteer', 'jcDelete', 'jcSetAttendance', 'jcSaveChildcare']
        .every(function (k) { return typeof ACTIONS[k] === 'function'; }));

    // Terms: a first-class record with the curriculum and milestones.
    check('jc: term validation (name, date, weeks, sessions ≤ weeks, status)',
      isInvalid(jcSaveTerm_({ token: tjE1, name: ' ', startDate: '2027-01-14' }), 'name') &&
      isInvalid(jcSaveTerm_({ token: tjE1, name: TEST_PREFIX + 'Bad', startDate: '2027-02-30' }), 'startDate') &&
      isInvalid(jcSaveTerm_({ token: tjE1, name: TEST_PREFIX + 'Bad', startDate: '2027-01-14', weeks: 0 }), 'weeks') &&
      isInvalid(jcSaveTerm_({ token: tjE1, name: TEST_PREFIX + 'Bad', startDate: '2027-01-14', weeks: 4, sessionsRequired: 5 }), 'sessionsRequired') &&
      isInvalid(jcSaveTerm_({ token: tjE1, name: TEST_PREFIX + 'Bad', startDate: '2027-01-14', status: 'gone' }), 'status'));
    var startJ = addDaysYmd_(todayJ, -14);   // weeks 1-2 held, week 3 is today
    var T1 = jcSaveTerm_({ token: tjE1, name: TEST_PREFIX + 'Spring', startDate: startJ, classRoom: 'Room 3', childcareRoom: 'Room 2' });
    var t1 = T1.ok && T1.term ? T1.term.id : '';
    check('jc: elder adds a term with the defaults (8 weeks, 5 sessions, questionnaire due week 7)',
      T1.ok && T1.term.weeks === 8 && T1.term.sessionsRequired === 5 && T1.term.questionnaireDueWeek === 7 &&
      T1.term.status === 'active' && !T1.term.demo && T1.term.childcareRoom === 'Room 2', T1);
    check('jc: a new term gets one week row each with the curriculum (Ch. 1 Chosen by God, Ch. 3 & 4, Ch. 9 untitled)',
      T1.ok && T1.weeks.length === 8 && T1.weeks[0].chapter === '1' && T1.weeks[0].chapterTitle === 'Chosen by God' &&
      T1.weeks[2].chapter === '3 & 4' && T1.weeks[2].chapterTitle === 'The Church & Membership' &&
      T1.weeks[7].chapter === '9' && T1.weeks[7].chapterTitle === '' &&
      readTable_('JcWeeks').rows.filter(function (w) { return w.termId === t1; }).length === 8, T1.weeks);
    check('jc: milestones seeded (questionnaires due in week 7, core) and dates a week apart',
      T1.ok && /questionnaire/i.test(T1.weeks[6].milestone) && T1.weeks[6].milestoneCore && T1.weeks[6].questionnaireDue &&
      T1.weeks[0].milestone !== '' && T1.weeks[1].date === addDaysYmd_(startJ, 7));
    check('jc: week status comes from the date (done / this week / upcoming); attendance opens on this week',
      T1.ok && T1.weeks[0].status === 'done' && T1.weeks[1].status === 'done' && T1.weeks[2].status === 'this_week' &&
      T1.weeks[3].status === 'upcoming' && T1.currentWeek === 3 && T1.dashboard.weeksDone === 3 && T1.dashboard.weeksTotal === 8,
      T1.ok ? T1.weeks.map(function (w) { return w.date + ' ' + w.status; }) : T1);

    // Schedule.
    var W1 = jcSaveWeek_({ token: tjE1, id: T1.weeks[0].id, teacherId: jE2, chapterTitle: '=HYPERLINK("x")',
      announcements: 'Bring a Bible.', milestoneCore: false, termId: t1 });
    var w1row = findById_(readTable_('JcWeeks').rows, T1.weeks[0].id);
    check('jc: schedule: teacher picked from the elders, chapter title stored as text, announcements kept',
      W1.ok && W1.weeks[0].teacherName === TEST_PREFIX + 'JC Elder Two' && W1.weeks[0].chapterTitle === '=HYPERLINK("x")' &&
      cgNoFormula('JcWeeks', w1row, 'chapterTitle') && W1.weeks[0].announcements === 'Bring a Bible.' && !W1.weeks[0].milestoneCore, W1);
    check('jc: schedule: the teacher must be an active elder; bad date refused',
      isInvalid(jcSaveWeek_({ token: tjE1, id: T1.weeks[0].id, teacherId: jL }), 'teacherId') &&
      isInvalid(jcSaveWeek_({ token: tjE1, id: T1.weeks[0].id, date: '2027-13-01' }), 'date') &&
      jcSaveWeek_({ token: tjE1, id: 'nope', milestone: 'x' }).error === 'not-found');

    // Invite: prospects, manual add.
    var P1 = jcSaveProspect_({ token: tjE1, name: TEST_PREFIX + 'Prospect One', phone: '555-0101',
      email: TEST_PREFIX + 'P1@Example.test', household: TEST_PREFIX + 'House', notes: 'Met at the door',
      firstSeen: addDaysYmd_(todayJ, -250), termId: t1 });
    var p1 = P1.ok ? P1.prospectId : '';
    var P1v = pv(P1, p1);
    check('jc: elder adds a prospect by hand (contact, household, months at church, no marker yet, unclaimed)',
      P1.ok && !!P1v && P1v.phone === '555-0101' && P1v.email === TEST_PREFIX + 'p1@example.test' &&
      P1v.household === TEST_PREFIX + 'House' && P1v.monthsAt >= 7 && P1v.status === '' && !P1v.claimedBy &&
      P1v.source === 'manual' && !P1v.demo, P1v || P1);
    check('jc: prospect validation (name, email, future first-seen date, same name twice)',
      isInvalid(jcSaveProspect_({ token: tjE1, name: '' }), 'name') &&
      isInvalid(jcSaveProspect_({ token: tjE1, name: TEST_PREFIX + 'X', email: 'not-an-email' }), 'email') &&
      isInvalid(jcSaveProspect_({ token: tjE1, name: TEST_PREFIX + 'X', firstSeen: addDaysYmd_(todayJ, 3) }), 'firstSeen') &&
      isInvalid(jcSaveProspect_({ token: tjE1, name: TEST_PREFIX + 'prospect ONE' }), 'name'));
    var P2 = jcSaveProspect_({ token: tjE1, name: TEST_PREFIX + 'Prospect Two' });
    var p2 = P2.ok ? P2.prospectId : '';

    // Claims: no doubling up; claimer or elder can release / hand on.
    var c1 = jcClaimProspect_({ token: tjE1, id: p1, op: 'claim' });
    check('jc: claiming shows who claimed', c1.ok && pv(c1, p1).claimedBy === jE1 &&
      pv(c1, p1).claimedByName === TEST_PREFIX + 'JC Elder One' && pv(c1, p1).mine, pv(c1, p1));
    var c2 = jcClaimProspect_({ token: tjE2, id: p1, op: 'claim' });
    check('jc: someone already claimed can’t be claimed by a second elder (no doubling up)',
      isInvalid(c2) && String(c2.message).indexOf('JC Elder One') !== -1 &&
      findById_(readTable_('JcProspects').rows, p1).claimedBy === jE1, c2);
    var c3 = jcClaimProspect_({ token: tjE2, id: p1, op: 'assign', personId: jE2 });
    check('jc: an elder can reassign a claim', c3.ok && pv(c3, p1).claimedBy === jE2 && pv(c3, p1).claimedByName === TEST_PREFIX + 'JC Elder Two');
    check('jc: assign needs an active person who may invite (a group leader is refused); bad op refused',
      isInvalid(jcClaimProspect_({ token: tjE1, id: p1, op: 'assign', personId: jL }), 'personId') &&
      isInvalid(jcClaimProspect_({ token: tjE1, id: p1, op: 'steal' }), 'op'));
    var c5 = jcClaimProspect_({ token: tjE2, id: p1, op: 'unclaim' });
    check('jc: the claimer releases the claim', c5.ok && !pv(c5, p1).claimedBy && !pv(c5, p1).claimedByName);

    // Widening later is one array: give group leaders the area + invite (not contact, students or claimsAdmin).
    var widened = JSON.parse(JSON.stringify(savedJcCaps));
    widened.invite = ['elder', 'group_leader'];
    JC_AREA_ROLES = ['elder', 'group_leader'];
    JC_CAPS = widened;
    var glGet = journeyGet_({ token: tjL });
    var glP1 = pv(glGet, p1);
    jcClaimProspect_({ token: tjE1, id: p1, op: 'claim' });
    var glClaim = jcClaimProspect_({ token: tjL, id: p2, op: 'claim' });
    var glUn = jcClaimProspect_({ token: tjL, id: p1, op: 'unclaim' });
    var glContact = jcSaveProspect_({ token: tjL, id: p2, phone: '555-0199' });
    var glStudent = jcSaveStudent_({ token: tjL, termId: t1, name: TEST_PREFIX + 'Nope' });
    var glCommit = jcSetProspectStatus_({ token: tjL, id: p2, status: 'committed', termId: t1 });
    JC_AREA_ROLES = savedJcArea;
    JC_CAPS = savedJcCaps;
    check('jc: widened later: invite without contact sees prospects without phone, email or household',
      glGet.ok && !!glP1 && glP1.phone === undefined && glP1.email === undefined && glP1.household === '' &&
      glGet.can.invite && !glGet.can.contact && !glGet.can.students, glP1 || glGet);
    check('jc: widened later: can claim, but not release an elder’s claim, send contact details, add students or commit',
      glClaim.ok && pv(glClaim, p2).claimedBy === jL && glUn.error === 'forbidden' && glContact.error === 'forbidden' &&
      glStudent.error === 'forbidden' && glCommit.error === 'forbidden', [glClaim.error, glUn, glContact, glStudent, glCommit]);
    check('jc: back to elder-only, the group leader is forbidden again', journeyGet_({ token: tjL }).error === 'forbidden');
    jcClaimProspect_({ token: tjE1, id: p2, op: 'unclaim' });   // an elder may release anyone's claim

    // Status markers; committed rolls into the term's students; not_now parks.
    var s1 = jcSetProspectStatus_({ token: tjE1, id: p1, status: 'going_to_reach_out', termId: t1 });
    check('jc: status marker records who changed it and when', s1.ok && pv(s1, p1).status === 'going_to_reach_out' &&
      pv(s1, p1).statusByName === TEST_PREFIX + 'JC Elder One' && !!pv(s1, p1).statusAt, pv(s1, p1));
    check('jc: unknown status refused', isInvalid(jcSetProspectStatus_({ token: tjE1, id: p1, status: 'maybe' }), 'status'));
    var s2 = jcSetProspectStatus_({ token: tjE1, id: p1, status: 'committed', termId: t1 });
    var stP1 = s2.ok ? sv(s2, s2.studentId) : null;
    check('jc: committed puts the person on the term’s students (linked, contact copied)',
      s2.ok && !!stP1 && stP1.name === TEST_PREFIX + 'Prospect One' && stP1.phone === '555-0101' && stP1.source === 'prospect' &&
      stP1.prospectId === p1 && pv(s2, p1).studentId === stP1.id && s2.term.id === t1, s2.ok ? stP1 : s2);
    jcSetProspectStatus_({ token: tjE1, id: p1, status: 'committed', termId: t1 });
    check('jc: committing again adds no second student',
      readTable_('JcStudents').rows.filter(function (r) { return r.prospectId === p1 && !r.deletedAt; }).length === 1);
    var s3 = jcSetProspectStatus_({ token: tjE1, id: p1, status: 'not_now', termId: t1 });
    check('jc: moving off committed before anything was recorded takes the student off (soft) and parks the person',
      s3.ok && s3.studentRemoved === true && !!stP1 && !sv(s3, stP1.id) && pv(s3, p1).status === 'not_now' &&
      !!findById_(readTable_('JcStudents').rows, stP1.id).deletedAt, s3.ok ? pv(s3, p1) : s3);
    var s4 = jcSetProspectStatus_({ token: tjE1, id: p1, status: '', termId: t1 });
    check('jc: a parked person is reset by hand', s4.ok && pv(s4, p1).status === '');

    // Students and children.
    var S1 = jcSaveStudent_({ token: tjE1, termId: t1, name: TEST_PREFIX + 'Student One', phone: '555-0111',
      email: TEST_PREFIX + 's1@example.test', household: TEST_PREFIX + 'House One' });
    var sid1 = S1.ok ? S1.studentId : '';
    var S2 = jcSaveStudent_({ token: tjE1, termId: t1, name: TEST_PREFIX + 'Student Two' });
    var sid2 = S2.ok ? S2.studentId : '';
    check('jc: elder adds students; completeness flags a missing phone / email',
      S1.ok && S2.ok && sv(S2, sid1).complete && !sv(S2, sid2).complete && sv(S2, sid2).missing.join(',') === 'phone,email' &&
      S2.dashboard.enrolled === 2 && S2.dashboard.incompleteContact === 1, S2.ok ? sv(S2, sid2) : S2);
    check('jc: same student name twice in a term refused; unknown term → not-found',
      isInvalid(jcSaveStudent_({ token: tjE1, termId: t1, name: TEST_PREFIX + 'student one' }), 'name') &&
      jcSaveStudent_({ token: tjE1, termId: 'nope', name: TEST_PREFIX + 'Z' }).error === 'not-found');
    var C1 = jcSaveChild_({ token: tjE1, studentId: sid1, name: TEST_PREFIX + 'Child One', age: '4' });
    var cid1 = C1.ok ? C1.childId : '';
    check('jc: a child is linked to the student (and household) for childcare',
      C1.ok && sv(C1, sid1).children.length === 1 && sv(C1, sid1).children[0].age === '4' &&
      findById_(C1.children, cid1).household === TEST_PREFIX + 'House One', C1.ok ? C1.children : C1);

    // Attendance: server-confirmed taps, counts, rate, eligibility and pace.
    var a1 = jcSetAttendance_({ token: tjE1, termId: t1, week: 1, personType: 'student', personId: sid1, present: true });
    jcSetAttendance_({ token: tjE1, termId: t1, week: 2, personType: 'student', personId: sid1, present: true });
    var a3 = jcSetAttendance_({ token: tjE1, termId: t1, week: 1, personType: 'student', personId: sid2, present: true });
    var a4 = jcSetAttendance_({ token: tjE1, termId: t1, week: 1, personType: 'student', personId: sid2, present: false });
    check('jc: an attendance tap is confirmed with the week’s present count',
      a1.ok && a1.present === true && a1.presentCount === 1 && a3.presentCount === 2 && a4.ok && a4.present === false &&
      a4.presentCount === 1 && a4.total === 2, [a1, a3, a4]);
    check('jc: one attendance row per person per week (the second tap updates it)',
      readTable_('JcAttendance').rows.filter(function (r) { return r.termId === t1 && r.personId === sid2 && toInt_(r.week) === 1; }).length === 1);
    check('jc: attendance validation (week range, present flag, person type, person not in the term)',
      isInvalid(jcSetAttendance_({ token: tjE1, termId: t1, week: 9, personType: 'student', personId: sid1, present: true }), 'week') &&
      isInvalid(jcSetAttendance_({ token: tjE1, termId: t1, week: 0, personType: 'student', personId: sid1, present: true }), 'week') &&
      isInvalid(jcSetAttendance_({ token: tjE1, termId: t1, week: 1, personType: 'student', personId: sid1, present: 'yes' }), 'present') &&
      isInvalid(jcSetAttendance_({ token: tjE1, termId: t1, week: 1, personType: 'guest', personId: sid1, present: true }), 'personType') &&
      jcSetAttendance_({ token: tjE1, termId: t1, week: 1, personType: 'student', personId: stP1 ? stP1.id : 'x', present: true }).error === 'not-found' &&
      jcSetAttendance_({ token: tjE1, termId: t1, week: 1, personType: 'student', personId: cid1, present: true }).error === 'not-found');
    var g1 = journeyGet_({ token: tjE1, termId: t1 });
    check('jc: attended, rate and pace per student (2 of 3 held → on track; 0 of 3 with 5 left of 5 needed → at risk)',
      g1.ok && sv(g1, sid1).attended === 2 && sv(g1, sid1).rate === 67 && sv(g1, sid1).pace === 'on_track' &&
      !sv(g1, sid1).eligible && sv(g1, sid2).attended === 0 && sv(g1, sid2).pace === 'at_risk', g1.ok ? g1.students : g1);
    check('jc: week present count + %, and average attendance over the weeks held',
      g1.ok && g1.weeks[0].presentCount === 1 && g1.weeks[0].attendancePct === 50 && g1.weeks[3].attendancePct === null &&
      g1.dashboard.avgAttendance === 33 && g1.attendance.student['1'].indexOf(sid1) !== -1, g1.ok ? g1.dashboard : g1);
    var gReq2 = jcSaveTerm_({ token: tjE1, id: t1, sessionsRequired: 2 });
    var gReq8 = jcSaveTerm_({ token: tjE1, id: t1, sessionsRequired: 8 });
    check('jc: eligibility follows the term’s sessions required (2 → met; 8 → below pace for both)',
      gReq2.ok && sv(gReq2, sid1).eligible && sv(gReq2, sid1).pace === 'met' && gReq2.dashboard.metRequirement === 1 &&
      gReq8.ok && sv(gReq8, sid1).pace === 'below' && gReq8.dashboard.belowPace === 2, [gReq2.dashboard, gReq8.dashboard]);
    jcSaveTerm_({ token: tjE1, id: t1, sessionsRequired: 5 });

    // Interviews: the membership pipeline status.
    var i0 = sv(journeyGet_({ token: tjE1, termId: t1 }), sid1);
    var i1 = jcSaveInterview_({ token: tjE1, id: sid1, questionnaireReceived: true });
    var i2 = jcSaveInterview_({ token: tjE1, id: sid1, interviewDate: addDaysYmd_(todayJ, 5), interviewTime: '18:30',
      interviewElderId: jE2, interviewLocation: 'Church office', bgStatus: 'not_required' });
    var i3 = jcSaveInterview_({ token: tjE1, id: sid1, interviewDate: addDaysYmd_(todayJ, -1), joining: 'yes' });
    check('jc: interview status: needs questionnaire → needs interview date → scheduled (days out) → needs sessions',
      i0.interviewStatus === 'needs_questionnaire' && i1.ok && sv(i1, sid1).interviewStatus === 'needs_interview_date' &&
      sv(i1, sid1).questionnaireDate === todayJ && i2.ok && sv(i2, sid1).interviewStatus === 'scheduled' &&
      sv(i2, sid1).daysOut === 5 && sv(i2, sid1).interviewElderName === TEST_PREFIX + 'JC Elder Two' &&
      sv(i2, sid1).interviewTime === '18:30' && i3.ok && sv(i3, sid1).interviewStatus === 'needs_sessions',
      [i0.interviewStatus, i1.ok && sv(i1, sid1), i2.ok && sv(i2, sid1), i3.ok && sv(i3, sid1)]);
    var i4 = jcSaveTerm_({ token: tjE1, id: t1, sessionsRequired: 2 });
    check('jc: interview held + joining yes + attendance met → Ready (dashboard counts it)',
      i4.ok && sv(i4, sid1).interviewStatus === 'ready' && i4.dashboard.ready === 1 && i4.dashboard.questionnairesIn === 1 &&
      i4.dashboard.questionnairesOut === 1 && i4.dashboard.interviewsScheduled === 1 && i4.dashboard.joining.yes === 1, i4.dashboard);
    var i5 = jcSaveInterview_({ token: tjE1, id: sid1, joining: 'no' });
    check('jc: joining no → Not joining', i5.ok && sv(i5, sid1).interviewStatus === 'not_joining' && i5.dashboard.joining.no === 1);
    jcSaveTerm_({ token: tjE1, id: t1, sessionsRequired: 5 });
    check('jc: interview validation (background check, elder, time, joining)',
      isInvalid(jcSaveInterview_({ token: tjE1, id: sid1, bgStatus: 'ok' }), 'bgStatus') &&
      isInvalid(jcSaveInterview_({ token: tjE1, id: sid1, interviewElderId: jL }), 'interviewElderId') &&
      isInvalid(jcSaveInterview_({ token: tjE1, id: sid1, interviewTime: '25:00' }), 'interviewTime') &&
      isInvalid(jcSaveInterview_({ token: tjE1, id: sid1, joining: 'maybe' }), 'joining'));
    var longNote = new Array(400).join('n');
    var i6 = jcSaveInterview_({ token: tjE1, id: sid1, notes: longNote });
    check('jc: interview notes stay light (capped at 300 characters)', i6.ok && sv(i6, sid1).notes.length === 300);

    // Childcare: volunteers, background-check lookup, warnings, child attendance.
    var V1 = jcSaveVolunteer_({ token: tjE1, name: TEST_PREFIX + 'Vol Cleared', bgStatus: 'cleared', bgDate: addDaysYmd_(todayJ, -30), termId: t1 });
    var V2 = jcSaveVolunteer_({ token: tjE1, name: TEST_PREFIX + 'Vol Pending', bgStatus: 'pending', termId: t1 });
    check('jc: childcare volunteers saved; a second volunteer with the same name and a bad status are refused',
      V1.ok && V2.ok && findById_(V2.volunteers, V1.volunteerId).cleared && !findById_(V2.volunteers, V2.volunteerId).cleared &&
      isInvalid(jcSaveVolunteer_({ token: tjE1, name: TEST_PREFIX + 'vol cleared' }), 'name') &&
      isInvalid(jcSaveVolunteer_({ token: tjE1, name: TEST_PREFIX + 'Vol X', bgStatus: 'done' }), 'bgStatus'));
    var CC = jcSaveChildcare_({ token: tjE1, termId: t1, week: 4,
      volunteers: [TEST_PREFIX + 'vol cleared', TEST_PREFIX + 'Vol Pending', TEST_PREFIX + 'Nobody'], confirmed: false, notes: 'Snack time' });
    var cc4 = CC.ok ? CC.childcare[3] : null;
    check('jc: childcare volunteers matched by name: cleared / not cleared / unmatched; room from the term',
      CC.ok && cc4.volunteers.map(function (v) { return v.match; }).join(',') === 'cleared,not_cleared,unmatched' &&
      cc4.room === 'Room 2' && cc4.notes === 'Snack time' && cc4.warnings.indexOf('unmatched') !== -1, cc4 || CC);
    check('jc: dashboard childcare warnings: unstaffed weeks ahead, volunteers not cleared, not confirmed (past weeks ignored)',
      CC.ok && CC.dashboard.childcare.unstaffed.indexOf(5) !== -1 && CC.dashboard.childcare.unstaffed.indexOf(4) === -1 &&
      CC.dashboard.childcare.unstaffed.indexOf(1) === -1 && CC.dashboard.childcare.notCleared.length === 2 &&
      CC.dashboard.childcare.unconfirmed.indexOf(4) !== -1, CC.ok ? CC.dashboard.childcare : CC);
    check('jc: at most 3 volunteers a week; week outside the term refused',
      isInvalid(jcSaveChildcare_({ token: tjE1, termId: t1, week: 4, volunteers: ['a', 'b', 'c', 'd'] }), 'volunteers') &&
      isInvalid(jcSaveChildcare_({ token: tjE1, termId: t1, week: 9, room: 'x' }), 'week'));
    var ca = jcSetAttendance_({ token: tjE1, termId: t1, week: 3, personType: 'child', personId: cid1, present: true });
    var gC = journeyGet_({ token: tjE1, termId: t1 });
    check('jc: child attendance → kids in for that week (children are never students)',
      ca.ok && ca.presentCount === 1 && gC.ok && gC.childcare[2].kidsIn === 1 && gC.attendance.child['3'].indexOf(cid1) !== -1 &&
      sv(gC, sid1).attended === 2, ca);

    // Soft delete.
    var dP = jcDelete_({ token: tjE1, kind: 'prospect', id: p2, termId: t1 });
    check('jc: delete is soft (row kept with deletedAt, gone from the list)',
      dP.ok && !pv(dP, p2) && !!findById_(readTable_('JcProspects').rows, p2).deletedAt && dP.term.id === t1);
    check('jc: deleting again → not-found; unknown kind → validation-error',
      jcDelete_({ token: tjE1, kind: 'prospect', id: p2 }).error === 'not-found' &&
      isInvalid(jcDelete_({ token: tjE1, kind: 'people', id: p2 }), 'kind'));

    // Archived terms stay readable as history and are frozen.
    var arc = jcSaveTerm_({ token: tjE1, id: t1, status: 'archived' });
    var arcGet = journeyGet_({ token: tjE1, termId: t1 });
    check('jc: an archived term stays readable as history', arc.ok && arc.term.status === 'archived' && arcGet.ok &&
      arcGet.students.length === 2 && !arcGet.terms.filter(function (t) { return t.id === t1; })[0].current);
    check('jc: an archived term is frozen (schedule, attendance, students, interviews, childcare, commit)',
      isInvalid(jcSaveWeek_({ token: tjE1, id: T1.weeks[1].id, milestone: 'x' })) &&
      isInvalid(jcSetAttendance_({ token: tjE1, termId: t1, week: 1, personType: 'student', personId: sid2, present: true })) &&
      isInvalid(jcSaveStudent_({ token: tjE1, termId: t1, name: TEST_PREFIX + 'Late' })) &&
      isInvalid(jcSaveInterview_({ token: tjE1, id: sid1, joining: 'yes' })) &&
      isInvalid(jcSaveChildcare_({ token: tjE1, termId: t1, week: 5, room: 'x' })) &&
      isInvalid(jcSetProspectStatus_({ token: tjE1, id: p1, status: 'committed', termId: t1 }), 'termId'));
    var rst = jcSaveTerm_({ token: tjE1, id: t1, status: 'active' });
    check('jc: restoring the term opens it again', rst.ok && rst.term.status === 'active');

    // Planning Center: built but OFF unless switched on (fetch seam: fixture pages + fake credentials, no network).
    TEST_PC_FETCHES = [];
    TEST_PC_CREDS = { appId: 'fake-app-id', secret: 'fake-secret' };
    TEST_JC_PC = null;
    var pcOff = syncJourneyPlanningCenter_();
    check('jc pc: off by default → skipped, no Planning Center call, nothing written',
      pcOff.ok && /disabled/.test(String(pcOff.skipped)) && TEST_PC_FETCHES.length === 0, pcOff);
    check('jc pc: the app reports the sync as off', journeyGet_({ token: tjE1 }).pcSync === false);
    TEST_JC_PC = { enabled: true };
    TEST_PC_CREDS = null;
    var pcNoCreds = syncJourneyPlanningCenter_();
    check('jc pc: on but no credentials → skipped, no call', pcNoCreds.ok && !!pcNoCreds.skipped && TEST_PC_FETCHES.length === 0);
    TEST_PC_CREDS = { appId: 'fake-app-id', secret: 'fake-secret' };
    var oldCreated = addDaysYmd_(todayJ, -400) + 'T15:00:00Z';
    TEST_PC_PAGES = [{
      data: [
        { type: 'Person', id: TEST_PREFIX + 'pc1', attributes: { name: TEST_PREFIX + 'PC Person One', membership: 'Regular Attender',
          created_at: oldCreated }, relationships: { emails: { data: [{ type: 'Email', id: 'e1' }] },
          phone_numbers: { data: [{ type: 'PhoneNumber', id: 'ph1' }] } } },
        { type: 'Person', id: TEST_PREFIX + 'pc2', attributes: { name: TEST_PREFIX + 'PC Member', membership: 'Member', created_at: oldCreated } },
        { type: 'Person', id: TEST_PREFIX + 'pc3', attributes: { name: TEST_PREFIX + 'PC Child', child: true, created_at: oldCreated } },
        { type: 'Person', id: TEST_PREFIX + 'pc4', attributes: { name: TEST_PREFIX + 'PC Newcomer', created_at: todayJ + 'T12:00:00Z' } }
      ],
      included: [{ type: 'Email', id: 'e1', attributes: { address: TEST_PREFIX + 'pc1@example.test', primary: true } },
        { type: 'PhoneNumber', id: 'ph1', attributes: { number: '555-0177', primary: true } }],
      links: {}
    }];
    var pcRows = function () {
      return readTable_('JcProspects').rows.filter(function (r) { return String(r.externalId).indexOf(TEST_PREFIX) === 0 && !r.deletedAt; });
    };
    var pcRun1 = syncJourneyPlanningCenter_();
    var pcFirst = pcRows()[0] || {};
    check('jc pc: switched on: People → prospects (6+ months, not members, not children) with email and phone',
      pcRun1.ok && pcRun1.prospects.inserted === 1 && pcRows().length === 1 && pcFirst.name === TEST_PREFIX + 'PC Person One' &&
      pcFirst.email === TEST_PREFIX + 'pc1@example.test' && pcFirst.phone === '555-0177' && pcFirst.source === 'planningcenter' &&
      TEST_PC_FETCHES[0].indexOf('https://api.planningcenteronline.com/people/v2/people?') === 0 &&
      TEST_PC_FETCHES[0].indexOf(encodeURIComponent('where[created_at][lte]')) !== -1, [pcRun1, pcRows()]);
    var pcId = pcFirst.id;
    jcClaimProspect_({ token: tjE1, id: pcId, op: 'claim' });
    jcSetProspectStatus_({ token: tjE1, id: pcId, status: 'reached_out' });
    TEST_PC_PAGES[0].data[0].attributes.name = TEST_PREFIX + 'PC Person Renamed';
    var pcRun2 = syncJourneyPlanningCenter_();
    var pcRow = findById_(readTable_('JcProspects').rows, pcId) || {};
    check('jc pc: the next sync updates the name and keeps the claim and marker (no duplicate)',
      pcRun2.ok && pcRun2.prospects.updated === 1 && pcRun2.prospects.inserted === 0 && pcRow.name === TEST_PREFIX + 'PC Person Renamed' &&
      pcRow.claimedBy === jE1 && pcRow.status === 'reached_out' && pcRows().length === 1, [pcRun2, pcRow]);
    TEST_PC_PAGES = [{ data: [{ type: 'Person', id: TEST_PREFIX + 'pc5', attributes: { name: TEST_PREFIX + 'PC Five', created_at: oldCreated } }], links: {} }];
    syncJourneyPlanningCenter_();
    TEST_PC_PAGES = [{ data: [], links: {} }];
    var pcRun4 = syncJourneyPlanningCenter_();
    check('jc pc: someone no longer returned is removed only while nobody has claimed or marked them',
      pcRun4.ok && pcRun4.prospects.removed === 1 && pcRows().length === 1 && pcRows()[0].id === pcId, [pcRun4, pcRows()]);
    TEST_JC_PC = { enabled: true, registrationId: 'signup-1', termId: t1 };
    TEST_PC_PAGES = [{ data: [
      { type: 'Attendee', id: TEST_PREFIX + 'att1', attributes: { first_name: TEST_PREFIX + 'Signup', last_name: 'One',
        email_address: TEST_PREFIX + 'att1@example.test', phone_number: '555-0188' } },
      { type: 'Attendee', id: TEST_PREFIX + 'att2', attributes: { name: TEST_PREFIX + 'Canceled Signup', canceled: true } }
    ], links: {} }];
    var pcReg = syncJourneyPlanningCenter_();
    var regRows = function () {
      return readTable_('JcStudents').rows.filter(function (r) { return r.termId === t1 && String(r.externalId).indexOf(TEST_PREFIX) === 0 && !r.deletedAt; });
    };
    check('jc pc: signups → students of the term (Planning Center profile set), canceled skipped',
      pcReg.ok && pcReg.students && pcReg.students.inserted === 1 && regRows().length === 1 &&
      regRows()[0].name === TEST_PREFIX + 'Signup One' && bool_(regRows()[0].pcProfile) &&
      TEST_PC_FETCHES.some(function (u) { return u.indexOf('/registrations/v2/signups/signup-1/attendees?') !== -1; }), [pcReg, regRows()]);
    var pcReg2 = syncJourneyPlanningCenter_();
    check('jc pc: signups upsert by Planning Center id (no duplicate on the next run)',
      pcReg2.ok && pcReg2.students.inserted === 0 && regRows().length === 1);
    TEST_JC_PC = null;
    TEST_PC_PAGES = [];
    TEST_PC_CREDS = null;

    // Logging.
    var jcLogs = readTable_('Log').rows.filter(function (r) { return r.targetType === 'journey' && [jE1, jE2, jL].indexOf(r.actorId) !== -1; });
    var uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
    check('jc: changes logged (targetType journey) with ids only: no names, phones, emails or notes',
      jcLogs.length >= 15 && jcLogs.every(function (r) {
        var det = String(r.detail).replace(uuidRe, '');
        return det.indexOf(TEST_PREFIX) === -1 && det.indexOf('555') === -1 && det.indexOf('@') === -1 &&
          det.indexOf('Met at the door') === -1 && det.indexOf('Snack') === -1;
      }), jcLogs.length);
    check('jc: attendance taps write no Log rows (each attendance row keeps markedBy + updatedAt)',
      !readTable_('Log').rows.some(function (r) { return /^jc\.attendance/.test(r.action) && [jE1, jE2].indexOf(r.actorId) !== -1; }) &&
      readTable_('JcAttendance').rows.some(function (r) { return r.termId === t1 && r.markedBy === jE1 && !!r.updatedAt; }));
    var uJc = getUpdates_({ token: tjE1 });
    check('jc: Updates feed never shows Journey rows',
      uJc.ok && uJc.updates.every(function (u) { return u.kind === 'project' || u.kind === 'task'; }));

    // Demo seed + purge (in runTests they only see this run's own rows).
    var seedBlocked = seedJourneyDemo_();
    check('jc demo: seeding refuses while a real (non-demo) term is active', !seedBlocked.ok && /real Journey term/.test(String(seedBlocked.message)), seedBlocked);
    jcSaveTerm_({ token: tjE1, id: t1, status: 'archived' });
    var seeded = seedJourneyDemo_();
    var demoGet = seeded.ok ? journeyGet_({ token: tjE1, termId: seeded.termId }) : {};
    check('jc demo: seed adds one demo term with made-up people, every row flagged demo, banner on',
      seeded.ok && seeded.prospects === 8 && seeded.students === 7 && demoGet.ok && demoGet.demo === true && demoGet.term.demo &&
      demoGet.students.length === 7 && demoGet.students.every(function (s) { return s.demo && /^Demo /.test(s.name); }) &&
      demoGet.prospects.filter(function (x) { return x.demo && /^Demo Prospect /.test(x.name); }).length >= 8 &&
      demoGet.volunteers.filter(function (v) { return v.demo; }).length >= 3, seeded);
    check('jc demo: the demo term has a story to show (weeks held, ready students, childcare warnings, claims)',
      demoGet.ok && demoGet.dashboard.weeksDone >= 6 && demoGet.dashboard.ready >= 1 &&
      demoGet.dashboard.childcare.unstaffed.indexOf(8) !== -1 && demoGet.dashboard.childcare.notCleared.length >= 1 &&
      demoGet.prospects.some(function (x) { return x.demo && x.claimedByName === 'Demo Elder One'; }), demoGet.dashboard);
    check('jc demo: seeding twice is refused', !seedJourneyDemo_().ok);
    var purged = seeded.ok ? purgeJourneyDemo_() : { ok: false };
    var expectRemoved = 1 + 8 + 7 + 8 + 3 + (seeded.attendance || 0) + 3 + 7;
    check('jc demo: purge removes exactly the demo rows and keeps everything else',
      purged.ok && purged.removed === expectRemoved && !findById_(readTable_('JcTerms').rows, seeded.termId) &&
      !!findById_(readTable_('JcProspects').rows, p1) && !!findById_(readTable_('JcTerms').rows, t1) &&
      !!findById_(readTable_('JcStudents').rows, sid1), [purged, expectRemoved]);

    // ===================== Shepherding (Dec 18, 2026): elder-only, demo data only =====================
    // In runTests the Shepherding code sees only this run's own rows (shIn_), so live families are never read or changed.
    TEST_MAIL_QUOTA = 1500;
    var shE1 = TEST_PREFIX + 'shE1', shE2 = TEST_PREFIX + 'shE2', shE3 = TEST_PREFIX + 'shE3', shE4 = TEST_PREFIX + 'shE4';
    var shL = TEST_PREFIX + 'shL', shNo = TEST_PREFIX + 'shNo';
    var shMail = function (n) { return TEST_PREFIX + 'sh.' + n + '@example.test'; };
    var nowSh = isoNow_();
    [
      { id: shE1, name: TEST_PREFIX + 'ShOne Elder', email: shMail('e1'), roles: 'elder' },
      { id: shE2, name: TEST_PREFIX + 'ShTwo Elder', email: shMail('e2'), roles: 'elder' },
      { id: shE3, name: TEST_PREFIX + 'ShOne Zed', email: shMail('e3'), roles: 'elder' },
      { id: shE4, name: TEST_PREFIX + 'ShLife Elder', email: shMail('e4'), roles: 'elder' },
      { id: shL, name: TEST_PREFIX + 'Sh Group Leader', email: shMail('l'), roles: 'group_leader' },
      { id: shNo, name: TEST_PREFIX + 'Sh No Role', email: shMail('none'), roles: '' }
    ].forEach(function (p) {
      p.active = true; p.assignmentEmails = true; p.createdAt = nowSh; p.updatedAt = nowSh;
      appendRow_('People', p);
    });
    var shTk1 = signIn(shMail('e1')).verify.token;
    var shTk2 = signIn(shMail('e2')).verify.token;
    var shTk3 = signIn(shMail('e3')).verify.token;
    var shTk4 = signIn(shMail('e4')).verify.token;
    var shTkL = signIn(shMail('l')).verify.token;
    var shTkNo = signIn(shMail('none')).verify.token;
    check('sh: test people signed in', !!(shTk1 && shTk2 && shTk3 && shTk4 && shTkL && shTkNo));
    var shNotice = noticesTo(shMail('e1'));
    check('sh: an elder signing in on a new device gets the "New sign-in" email (device + time, no code, no token)',
      shNotice.length === 1 && /Device: /.test(shNotice[0].body) && /When: /.test(shNotice[0].body) &&
      !/\b\d{6}\b/.test(shNotice[0].body) && shNotice[0].body.indexOf(shTk1) === -1, shNotice);

    var shToday = todayIn_(hubTimezone_());
    var shSun = shSunday_(shToday);
    var shPrev = addDaysYmd_(shSun, -7);
    var shDow = new Date(shToday + 'T00:00:00Z').getUTCDay();
    TEST_SH_CONFIG = { anchor: shSun, groups: 3, perWeek: 4 };
    var shSame = function (a, b) { return JSON.stringify(a) === JSON.stringify(b); };
    var shFamOf = function (res, id) { return res && Array.isArray(res.families) ? findById_(res.families, id) : null; };
    var shFamIds = [];
    var shMkFam = function (key, group, order) {
      var id = TEST_PREFIX + 'shFam' + key;
      var t0 = isoNow_();
      appendRow_('ShFamilies', { id: id, name: TEST_PREFIX + 'Family ' + key, group: group, order: order, primaryPersonId: id + 'A',
        source: '', externalId: '', demo: false, createdAt: t0, updatedAt: t0, deletedAt: '' });
      appendRow_('ShPeople', { id: id + 'A', familyId: id, name: TEST_PREFIX + 'Adult ' + key, isChild: false, phone: '555-0101',
        email: TEST_PREFIX + 'adult' + key + '@example.test', order: 0, source: '', externalId: '', demo: false, createdAt: t0,
        updatedAt: t0, deletedAt: '' });
      appendRow_('ShPeople', { id: id + 'K', familyId: id, name: TEST_PREFIX + 'Kid ' + key, isChild: true, phone: '', email: '',
        order: 1, source: '', externalId: '', demo: false, createdAt: t0, updatedAt: t0, deletedAt: '' });
      shFamIds.push(id);
      return id;
    };
    var shF = [shMkFam('0', 0, 0), shMkFam('1', 0, 1), shMkFam('2', 1, 2), shMkFam('3', 1, 3), shMkFam('4', 2, 4), shMkFam('5', 2, 5)];
    // Last week's list was f0..f3: f0 claimed by elder 1, f1 reached by elder 2, f2 / f3 nobody. So f2, f3 carry over.
    appendRow_('ShWeeks', { id: TEST_PREFIX + 'shWeekPrev', weekKey: shPrev, familyIds: shF.slice(0, 4).join(','), carriedIds: '',
      demo: false, createdAt: nowSh });
    appendRow_('ShCare', { id: TEST_PREFIX + 'shCare0', familyId: shF[0], cycleKey: shPrev, status: 'claimed', elderId: shE1,
      demo: false, createdAt: nowSh, updatedAt: nowSh });
    appendRow_('ShCare', { id: TEST_PREFIX + 'shCare1', familyId: shF[1], cycleKey: shPrev, status: 'reached', elderId: shE2,
      lastReached: addDaysYmd_(shPrev, 2), lastReachedById: shE2, demo: false, createdAt: nowSh, updatedAt: nowSh });
    var shCands = [TEST_PREFIX + 'shCand1', TEST_PREFIX + 'shCand2'];
    shCands.forEach(function (id, i) {
      appendRow_('ShCandidates', { id: id, name: TEST_PREFIX + 'Attender ' + (i + 1), since: addDaysYmd_(shToday, -(300 + i * 100)),
        household: i ? '' : TEST_PREFIX + 'Household', phone: '555-0102', email: TEST_PREFIX + 'att' + i + '@example.test',
        externalId: '', source: '', demo: false, createdAt: nowSh, updatedAt: nowSh, deletedAt: '' });
    });
    var shCare = function (t, fam, op, extra) {
      var o = { token: t, familyId: fam, op: op };
      if (extra) Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
      return shSetCare_(o);
    };

    // Access: elders only, on every action, server-side.
    check('sh: signed out → signed-out on every Shepherding action',
      [shepherdingGet_({ token: 'nope' }), shSetCare_({ token: 'nope', familyId: 'x', op: 'claim' }),
        shSaveNote_({ token: 'nope', familyId: 'x', text: 'x' }), shSavePrayer_({ token: 'nope', familyId: 'x', text: 'x' }),
        shSetInvite_({ token: 'nope', candidateId: 'x', status: 'invited' })].every(function (r) { return r.error === 'signed-out'; }));
    var shWrites = [
      function (t) { return shSetCare_({ token: t, familyId: shF[2], op: 'claim' }); },
      function (t) { return shSaveNote_({ token: t, familyId: shF[2], text: 'x' }); },
      function (t) { return shSavePrayer_({ token: t, familyId: shF[2], text: 'x' }); },
      function (t) { return shSetInvite_({ token: t, candidateId: shCands[0], status: 'invited' }); },
      function (t) { return shSetCare_({ token: t, familyId: 'x', op: 'nonsense' }); }
    ];
    var shAuditBefore = readTable_('ShAudit').rows.length, shCareBefore = readTable_('ShCare').rows.length;
    var shNotesBefore = readTable_('ShNotes').rows.length, shWeeksBefore = readTable_('ShWeeks').rows.length;
    check('sh: not an elder (group leader, no role) → forbidden on every Shepherding action; nothing written, nothing audited',
      [shTkL, shTkNo].every(function (t) {
        return shepherdingGet_({ token: t }).error === 'forbidden' && shWrites.every(function (f) { return f(t).error === 'forbidden'; });
      }) && readTable_('ShAudit').rows.length === shAuditBefore && readTable_('ShCare').rows.length === shCareBefore &&
      readTable_('ShNotes').rows.length === shNotesBefore && readTable_('ShWeeks').rows.length === shWeeksBefore);
    var shArea = (me_({ token: shTk1 }).areas || []).filter(function (a) { return a.key === 'shepherding'; })[0];
    check('sh: the Shepherding tile is live for elders (no longer "soon") and absent for everyone else',
      !!shArea && shArea.state === 'built' && keysOf(me_({ token: shTkL }).areas).indexOf('shepherding') === -1 &&
      keysOf(me_({ token: shTkNo }).areas).indexOf('shepherding') === -1);
    check('sh: every Shepherding action is in the allowlist',
      ['shepherdingGet', 'shSetCare', 'shSaveNote', 'shSavePrayer', 'shSetInvite'].every(function (k) { return typeof ACTIONS[k] === 'function'; }));

    // Rotation: groups, anchor, families per week (from config), unclaimed carry over.
    var shDa = shLoad_(authenticate(shTk1));
    shDa.weeks = {};
    var shFirstList = shComputeWeek_(shDa, shSun);
    check('sh rotation: with no earlier list, the group whose turn it is comes up (anchor week = group 0)',
      shSame(shFirstList.families, [shF[0], shF[1]]) && shFirstList.carried.length === 0, shFirstList);
    var shDb = shLoad_(authenticate(shTk1));
    var shCarry = shComputeWeek_(shDb, shSun);
    check('sh rotation: unclaimed families carry over; claimed and reached ones drop off; freed spots go to the next families due',
      shSame(shCarry.carried, [shF[2], shF[3]]) && shSame(shCarry.families, [shF[2], shF[3], shF[4], shF[5]]), shCarry);
    TEST_SH_CONFIG = { anchor: shSun, groups: 3, perWeek: 1 };
    var shDc = shLoad_(authenticate(shTk1));
    var shSmall = shComputeWeek_(shDc, shSun);
    check('sh rotation: families per week comes from the config (the carry-over is capped too)',
      shSame(shSmall.families, [shF[2]]) && shSame(shSmall.carried, [shF[2]]), shSmall);
    TEST_SH_CONFIG = { anchor: addDaysYmd_(shSun, 7), groups: 3, perWeek: 4 };
    var shDw = shLoad_(authenticate(shTk1));
    check('sh rotation: weeks before the anchor wrap around (group index, and each group\'s last turn)',
      shWeekIdx_(shDw) === 2 && shTurnSun_(shDw, shDw.famById[shF[0]]) === addDaysYmd_(shSun, -14) &&
      shTurnSun_(shDw, shDw.famById[shF[4]]) === shSun, shWeekIdx_(shDw));
    TEST_SH_CONFIG = { anchor: shSun, groups: 3, perWeek: 4, startWeek: addDaysYmd_(shSun, 14) };
    check('sh rotation: a start week in the future holds the first list until that week',
      shCurKey_(shLoad_(authenticate(shTk1))) === addDaysYmd_(shSun, 14));
    TEST_SH_CONFIG = { anchor: shSun, groups: 3, perWeek: 4 };
    var shDd = shLoad_(authenticate(shTk1));
    check('sh rotation: a family\'s next turn is its last listed week plus one full cycle (never listed: anchor + its group)',
      shDue_(shDd, shDd.famById[shF[0]]) === addDaysYmd_(shPrev, 21) && shDue_(shDd, shDd.famById[shF[4]]) === addDaysYmd_(shSun, 14));

    // The bundle: first open stores this week's list; a second open does not store another.
    var shAudBeforeGet = readTable_('ShAudit').rows.length;
    var shG1 = shepherdingGet_({ token: shTk1 });
    var shAudAfterGet = readTable_('ShAudit').rows;
    check('sh: elder opens the area: all families, this week\'s list (carried + next due), carried flagged, this week\'s key',
      shG1.ok && shG1.families.length === 6 && shSame(shG1.week.families, [shF[2], shF[3], shF[4], shF[5]]) &&
      shSame(shG1.week.carried, [shF[2], shF[3]]) && shG1.week.key === shSun && shG1.week.end === addDaysYmd_(shSun, 6) &&
      shFamOf(shG1, shF[2]).carried === true && shFamOf(shG1, shF[4]).carried === false && shFamOf(shG1, shF[0]).inWeek === false &&
      shG1.config.groups === 3 && shG1.config.perWeek === 4 && shG1.week.lateWeek === (shDow >= 4), shG1.week);
    var shGetAudit = shAudAfterGet[shAudAfterGet.length - 1];
    check('sh audit: opening the area is recorded once (kind read, the elder\'s id, a timestamp)',
      shAudAfterGet.length === shAudBeforeGet + 1 && shGetAudit.kind === 'read' && shGetAudit.actorId === shE1 &&
      !isNaN(Date.parse(shGetAudit.at)), shGetAudit);
    shepherdingGet_({ token: shTk2 });
    check('sh: this week\'s list is stored once, however often (and whoever) opens the area',
      readTable_('ShWeeks').rows.filter(function (r) { return r.weekKey === shSun && testCreated_('ShWeeks', r.id); }).length === 1);
    var shEldersOut = shG1.elders.filter(function (e) { return [shE1, shE2, shE3].indexOf(e.id) !== -1; });
    check('sh: the signed-in elder is the actor; elders sharing a first name get a last initial',
      shG1.me.id === shE1 && shG1.me.name === TEST_PREFIX + 'ShOne E.' && shEldersOut.length === 3 &&
      shEldersOut.filter(function (e) { return e.id === shE3; })[0].name === TEST_PREFIX + 'ShOne Z.' &&
      shEldersOut.filter(function (e) { return e.id === shE2; })[0].name === TEST_PREFIX + 'ShTwo', shEldersOut);
    var shB0 = shFamOf(shG1, shF[0]), shB1 = shFamOf(shG1, shF[1]);
    check('sh: care markers from last round still show (claimed by me / reached by someone else, last reached date and by whom)',
      shB0.status === 'claimed' && shB0.mine === true && shB0.elder === TEST_PREFIX + 'ShOne E.' && shB1.status === 'reached' &&
      shB1.mine === false && shB1.lastReached === addDaysYmd_(shPrev, 2) && shB1.lastReachedBy === TEST_PREFIX + 'ShTwo', [shB0, shB1]);
    check('sh: elders get phones and emails; the family\'s people come with the child flag',
      shFamOf(shG1, shF[2]).people.length === 2 && shFamOf(shG1, shF[2]).people[0].phone === '555-0101' &&
      shFamOf(shG1, shF[2]).people[1].child === true && shG1.can.contact === true &&
      shG1.candidates.length === 2 && shG1.candidates[0].phone === '555-0102');
    // Widening later is a config change; a role without "contact" never receives phones or emails.
    var shSavedArea = SH_AREA_ROLES, shSavedCaps = SH_CAPS;
    SH_AREA_ROLES = ['elder', 'group_leader'];
    SH_CAPS = { view: ['elder', 'group_leader'], care: ['elder', 'group_leader'], notes: ['elder', 'group_leader'],
      prayer: ['elder', 'group_leader'], invites: ['elder', 'group_leader'], contact: ['elder'] };
    var shGl = shepherdingGet_({ token: shTkL });
    SH_AREA_ROLES = shSavedArea;
    SH_CAPS = shSavedCaps;
    check('sh: widened later: a role without "contact" sees families but no phones or emails (server-side)',
      shGl.ok && shGl.families.length === 6 && shGl.can.contact === false &&
      shGl.families.every(function (f) { return f.people.every(function (x) { return x.phone === undefined && x.email === undefined; }); }) &&
      shGl.candidates.every(function (c) { return c.phone === undefined && c.email === undefined; }), shGl.can);
    check('sh: the widening was only for that check (group leader forbidden again)', shepherdingGet_({ token: shTkL }).error === 'forbidden');

    // Care: claim / reached / undo / release, with the reference page's rules and wording.
    var shA0 = readTable_('ShAudit').rows.length;
    var shR1 = shCare(shTk1, shF[2], 'claim');
    var shRowC2 = readTable_('ShCare').rows.filter(function (r) { return r.familyId === shF[2]; })[0];
    check('sh care: "I\'ll reach out" claims the family for this round (stamped with this week\'s key) and audits the write',
      shR1.ok && shFamOf(shR1, shF[2]).status === 'claimed' && shFamOf(shR1, shF[2]).mine === true && shRowC2.cycleKey === shSun &&
      shRowC2.elderId === shE1 && readTable_('ShAudit').rows.length === shA0 + 1, shFamOf(shR1, shF[2]));
    var shV2 = shepherdingGet_({ token: shTk2 });
    check('sh care: another elder sees who has it',
      shFamOf(shV2, shF[2]).status === 'claimed' && shFamOf(shV2, shF[2]).mine === false && shFamOf(shV2, shF[2]).elder === TEST_PREFIX + 'ShOne E.');
    var shClaimTwice = shCare(shTk2, shF[2], 'claim');
    check('sh care: a second elder can\'t take a family someone already has',
      shClaimTwice.error === 'validation-error' && /Already claimed by /.test(String(shClaimTwice.message)), shClaimTwice);
    check('sh care: only the claiming elder can release or mark reached',
      shCare(shTk2, shF[2], 'release').error === 'forbidden' && shCare(shTk2, shF[2], 'reached').error === 'forbidden');
    check('sh care: Mark reached before claiming is refused', shCare(shTk1, shF[3], 'reached').error === 'validation-error');
    var shA1 = readTable_('ShAudit').rows.length;
    var shR2 = shCare(shTk1, shF[2], 'reached');
    check('sh care: Mark reached stamps today and who',
      shR2.ok && shFamOf(shR2, shF[2]).status === 'reached' && shFamOf(shR2, shF[2]).lastReached === shToday &&
      shFamOf(shR2, shF[2]).lastReachedBy === TEST_PREFIX + 'ShOne E.' && readTable_('ShAudit').rows.length === shA1 + 1, shFamOf(shR2, shF[2]));
    check('sh care: Mark reached again changes nothing and is not audited again',
      shCare(shTk1, shF[2], 'reached').ok && readTable_('ShAudit').rows.length === shA1 + 1);
    check('sh care: nobody can claim a family that was already reached this round', shCare(shTk2, shF[2], 'claim').error === 'validation-error');
    var shR3 = shCare(shTk2, shF[2], 'undo');
    check('sh care: Undo reached (any elder) goes back to claimed, with the last reached date as it was',
      shR3.ok && shFamOf(shR3, shF[2]).status === 'claimed' && shFamOf(shR3, shF[2]).lastReached === '' &&
      shFamOf(shR3, shF[2]).elder === TEST_PREFIX + 'ShOne E.', shFamOf(shR3, shF[2]));
    var shR4 = shCare(shTk1, shF[2], 'release');
    check('sh care: Release gives the family back', shR4.ok && shFamOf(shR4, shF[2]).status === '' && shFamOf(shR4, shF[2]).elder === '');
    shCare(shTk1, shF[4], 'claim');
    var shTC4 = readTable_('ShCare');
    updateRow_(shTC4, shTC4.rows.filter(function (r) { return r.familyId === shF[4]; })[0], { lastReached: '2020-05-05' });   // an earlier round's date
    var shRe = shCare(shTk1, shF[4], 'reached');
    var shUn = shCare(shTk1, shF[4], 'undo');
    check('sh care: Undo reached puts the last reached date back to what it was before the mark',
      shRe.ok && shFamOf(shRe, shF[4]).lastReached === shToday && shUn.ok && shFamOf(shUn, shF[4]).status === 'claimed' &&
      shFamOf(shUn, shF[4]).lastReached === '2020-05-05', [shFamOf(shRe, shF[4]), shFamOf(shUn, shF[4])]);
    shCare(shTk1, shF[4], 'release');
    check('sh care: bad family / bad op / bad payload are refused with canonical errors',
      shCare(shTk1, 'no-such-family', 'claim').error === 'not-found' && shCare(shTk1, shF[2], 'dance').error === 'validation-error' &&
      shCare(shTk1, 42, 'claim').error === 'validation-error' && shCare(shTk1, shF[2], 'flag', { note: 7 }).error === 'validation-error');

    // Follow-ups: flag (note ≤ 140 chars, queued for Elder Notes), done.
    var shFup = 'FOLLOW-UP-9042 ' + new Array(200).join('x');
    var shNotesNow = readTable_('ShNotes').rows.length;
    var shR5 = shCare(shTk1, shF[3], 'flag', { note: shFup, personId: shF[3] + 'A' });
    var shFlagNotes = readTable_('ShNotes').rows.filter(function (r) { return r.familyId === shF[3]; });
    check('sh care: Flag for follow-up keeps 140 characters, names who, and queues a "Follow-up:" note for Elder Notes',
      shR5.ok && shFamOf(shR5, shF[3]).followup === true && shFamOf(shR5, shF[3]).followupNote.length === 140 &&
      shFamOf(shR5, shF[3]).followupBy === TEST_PREFIX + 'ShOne E.' && shFlagNotes.length === 1 &&
      shFlagNotes[0].kind === 'followup' && shFlagNotes[0].toPC === 'TRUE' && shFlagNotes[0].status === 'queued' &&
      shFlagNotes[0].personId === shF[3] + 'A' && /^Follow-up: FOLLOW-UP-9042/.test(shFlagNotes[0].text) &&
      readTable_('ShNotes').rows.length === shNotesNow + 1, shFamOf(shR5, shF[3]));
    check('sh care: flagging an already flagged family changes nothing (no second note)',
      shCare(shTk2, shF[3], 'flag', { note: 'again' }).ok && readTable_('ShNotes').rows.filter(function (r) { return r.familyId === shF[3]; }).length === 1);
    var shR6 = shCare(shTk2, shF[3], 'resolve');
    var shRowC3 = readTable_('ShCare').rows.filter(function (r) { return r.familyId === shF[3]; })[0];
    check('sh care: Follow-up done clears the flag and the note, and records who',
      shR6.ok && shFamOf(shR6, shF[3]).followup === false && shFamOf(shR6, shF[3]).followupNote === '' && shRowC3.resolvedById === shE2);
    var shR7 = shCare(shTk1, shF[4], 'flag', { note: '' });
    check('sh care: a follow-up with no note adds no note row',
      shR7.ok && shFamOf(shR7, shF[4]).followup === true && readTable_('ShNotes').rows.filter(function (r) { return r.familyId === shF[4]; }).length === 0);
    shCare(shTk1, shF[4], 'resolve');
    // Fix (the reference page revived last round's claim when a new round's first write was a follow-up flag).
    appendRow_('ShCare', { id: TEST_PREFIX + 'shCare5', familyId: shF[5], cycleKey: '2000-01-02', status: 'reached', elderId: shE2,
      lastReached: '2000-01-03', lastReachedById: shE2, demo: false, createdAt: nowSh, updatedAt: nowSh });
    var shOldRound = shFamOf(shepherdingGet_({ token: shTk1 }), shF[5]);
    var shR8 = shCare(shTk1, shF[5], 'flag', { note: '' });
    var shRowC5 = readTable_('ShCare').rows.filter(function (r) { return r.familyId === shF[5]; })[0];
    check('sh care: a marker from an old round does not count, and a new round\'s first write never revives it',
      shOldRound.status === '' && shR8.ok && shFamOf(shR8, shF[5]).status === '' && shFamOf(shR8, shF[5]).followup === true &&
      shRowC5.status === '' && shRowC5.elderId === '' && shRowC5.cycleKey === shSun && shFamOf(shR8, shF[5]).lastReached === '2000-01-03', shRowC5);
    shCare(shTk1, shF[5], 'resolve');

    // Notes and prayer requests.
    var shMark = 'NOTE-BODY-7731';
    var shAn = readTable_('ShAudit').rows.length;
    var shN1 = shSaveNote_({ token: shTk1, familyId: shF[2], personId: shF[2] + 'A', text: '=1+1 ' + shMark, toPC: false });
    var shNoteRow = readTable_('ShNotes').rows.filter(function (r) { return r.familyId === shF[2] && r.text.indexOf(shMark) !== -1; })[0];
    check('sh note: saved on the dashboard only; a formula-looking note is escaped in the Sheet and shown as typed',
      shN1.ok && !!shNoteRow && /^'?=/.test(shNoteRow.text) && shNoteRow.status === 'dashboard' && bool_(shNoteRow.toPC) === false &&
      shFamOf(shN1, shF[2]).notes[0].text === '=1+1 ' + shMark && shFamOf(shN1, shF[2]).notes[0].status === 'dashboard' &&
      shFamOf(shN1, shF[2]).notes[0].by === TEST_PREFIX + 'ShOne E.' && shFamOf(shN1, shF[2]).notes[0].about === TEST_PREFIX + 'Adult' &&
      readTable_('ShAudit').rows.length === shAn + 1, shFamOf(shN1, shF[2]).notes[0]);
    var shN2 = shSaveNote_({ token: shTk2, familyId: shF[2], text: 'Second note', toPC: true });
    check('sh note: "Save to Elder Notes" queues it ("Going to Elder Notes"); newest first; the count is for every note',
      shN2.ok && shFamOf(shN2, shF[2]).notes[0].toPC === true && shFamOf(shN2, shF[2]).notes[0].status === 'queued' &&
      shFamOf(shN2, shF[2]).noteCount === 2 && shFamOf(shN2, shF[2]).notes.length === 2);
    var shLong = shSaveNote_({ token: shTk1, familyId: shF[0], text: new Array(1600).join('y') });
    check('sh note: 1000 characters at most; an empty note is refused ("Write the note first."); bad toPC refused',
      shLong.ok && readTable_('ShNotes').rows.filter(function (r) { return r.familyId === shF[0]; })[0].text.length === 1000 &&
      shSaveNote_({ token: shTk1, familyId: shF[2], text: '   ' }).message === 'Write the note first.' &&
      shSaveNote_({ token: shTk1, familyId: shF[2], text: 'x', toPC: 'yes' }).error === 'validation-error');
    var shN3 = shSaveNote_({ token: shTk1, familyId: shF[2], personId: shF[1] + 'A', text: 'About a stranger' });
    check('sh note: a person from another family is never accepted (falls back to the family\'s primary person)',
      shN3.ok && readTable_('ShNotes').rows.filter(function (r) { return r.text === 'About a stranger'; })[0].personId === shF[2] + 'A');
    check('sh note: unknown family → not-found',
      shSaveNote_({ token: shTk1, familyId: 'nope', text: 'x' }).error === 'not-found');
    var shP1 = shSavePrayer_({ token: shTk1, familyId: shF[2], personId: shF[2] + 'A', text: 'Pray for ' + shMark });
    check('sh prayer: saved for the prayer team (queued, "Waiting to send"), newest first, by whom and about whom',
      shP1.ok && shP1.prayer[0].status === 'queued' && shP1.prayer[0].text === 'Pray for ' + shMark &&
      shP1.prayer[0].by === TEST_PREFIX + 'ShOne E.' && shP1.prayer[0].personName === TEST_PREFIX + 'Adult 2', shP1.prayer[0]);
    check('sh prayer: an empty request is refused ("Write the request first."); unknown family → not-found',
      shSavePrayer_({ token: shTk1, familyId: shF[2], text: '' }).message === 'Write the request first.' &&
      shSavePrayer_({ token: shTk1, familyId: 'nope', text: 'x' }).error === 'not-found');
    check('sh prayer: recent Planning Center prayer requests on a family card are listed only inside 30 days',
      (function () {
        var t0 = isoNow_();
        [[3, 'Recent request'], [45, 'Old request']].forEach(function (x, i) {
          appendRow_('ShRecentPrayer', { id: TEST_PREFIX + 'shRp' + i, familyId: shF[4], name: TEST_PREFIX + 'Adult 4', date: addDaysYmd_(shToday, -x[0]),
            text: x[1], externalId: '', demo: false, createdAt: t0, deletedAt: '' });
        });
        var f = shFamOf(shepherdingGet_({ token: shTk1 }), shF[4]);
        return f.recentPrayer.length === 1 && f.recentPrayer[0].text === 'Recent request';
      })());

    // Shepherding's own Journey Class tab (separate from the Hub's Journey area).
    var shI1 = shSetInvite_({ token: shTk1, candidateId: shCands[0], status: 'invited' });
    var shI2 = shSetInvite_({ token: shTk2, candidateId: shCands[0], status: 'coming' });
    var shI3 = shSetInvite_({ token: shTk2, candidateId: shCands[0], status: '' });
    var shCand1 = function (res) { return findById_(res.candidates, shCands[0]); };
    check('sh class: Not invited → Invited → Coming → Not invited, with who and when; one row per person',
      shI1.ok && shCand1(shI1).status === 'invited' && shCand1(shI1).by === TEST_PREFIX + 'ShOne E.' && shCand1(shI1).updatedAt &&
      shCand1(shI2).status === 'coming' && shCand1(shI2).by === TEST_PREFIX + 'ShTwo' && shCand1(shI3).status === '' && shCand1(shI3).by === '' &&
      readTable_('ShInvites').rows.filter(function (r) { return r.candidateId === shCands[0]; }).length === 1);
    check('sh class: bad status / unknown person refused; the same status twice is not audited',
      shSetInvite_({ token: shTk1, candidateId: shCands[0], status: 'maybe' }).field === 'status' &&
      shSetInvite_({ token: shTk1, candidateId: 'nope', status: 'invited' }).error === 'not-found' &&
      (function () { var n = readTable_('ShAudit').rows.length; shSetInvite_({ token: shTk1, candidateId: shCands[0], status: '' }); return readTable_('ShAudit').rows.length === n; })());
    check('sh class: sorted by the date they were added (oldest first), with household shown',
      shSame(shI1.candidates.map(function (c) { return c.id; }), [shCands[1], shCands[0]]) && shI1.candidates[1].household === TEST_PREFIX + 'Household');

    // Audit trail: every read and write, actor + time + ids, never the note text.
    var shAudRows = readTable_('ShAudit').rows.filter(function (r) { return [shE1, shE2, shE3].indexOf(r.actorId) !== -1; });
    var shAudText = JSON.stringify(shAudRows);
    check('sh audit: reads and writes are both recorded, each with the elder\'s id and an ISO time',
      shAudRows.some(function (r) { return r.kind === 'read' && r.action === 'shepherding.get'; }) &&
      ['shepherding.care.claim', 'shepherding.care.reached', 'shepherding.care.flag', 'shepherding.note.add', 'shepherding.prayer.add',
        'shepherding.invite'].every(function (a) { return shAudRows.some(function (r) { return r.kind === 'write' && r.action === a; }); }) &&
      shAudRows.every(function (r) { return !!r.actorId && /^\d{4}-\d{2}-\d{2}T/.test(r.at); }), shAudRows.length);
    check('sh audit: no note, prayer or follow-up text, phone or email ever reaches the audit trail',
      shAudText.indexOf(shMark) === -1 && shAudText.indexOf('FOLLOW-UP-9042') === -1 && shAudText.indexOf('Second note') === -1 &&
      shAudText.indexOf('555-01') === -1 && shAudText.indexOf('@example') === -1, shAudRows.length);
    check('sh audit: no action returns the audit trail', Object.keys(shG1).indexOf('audit') === -1 && shAudText.length > 0);

    // Soft deletes: removed rows never come back.
    var shTP = readTable_('ShPeople'), shTN = readTable_('ShNotes');
    updateRow_(shTP, findById_(shTP.rows, shF[2] + 'K'), { deletedAt: isoNow_() });
    updateRow_(shTN, shTN.rows.filter(function (r) { return r.text === 'Second note'; })[0], { deletedAt: isoNow_() });
    var t1s = isoNow_();
    appendRow_('ShFamilies', { id: TEST_PREFIX + 'shFamGone', name: TEST_PREFIX + 'Removed Family', group: 0, order: 99, primaryPersonId: '',
      source: '', externalId: '', demo: false, createdAt: t1s, updatedAt: t1s, deletedAt: t1s });
    var shSoft = shepherdingGet_({ token: shTk1 });
    check('sh: soft-deleted people, notes and families never come back',
      shFamOf(shSoft, shF[2]).people.length === 1 && shFamOf(shSoft, shF[2]).noteCount === 2 &&
      !shFamOf(shSoft, TEST_PREFIX + 'shFamGone') && shSoft.families.length === 6, shSoft.families.length);

    // Planning Center: built but OFF (no live call; fixtures and fake credentials only).
    TEST_PC_FETCHES = [];
    TEST_PC_POSTS = [];
    TEST_PC_CREDS = { appId: 'fake-app-id', secret: 'fake-secret' };
    TEST_SH_PC = null;
    var shPcOff = syncShepherdingPlanningCenter_();
    var shPushOff = pushShepherdingToPlanningCenter_();
    check('sh pc: off by default → roster sync and push-back both skipped, no Planning Center call, nothing written',
      shPcOff.ok && /disabled/.test(String(shPcOff.skipped)) && shPushOff.ok && /disabled/.test(String(shPushOff.skipped)) &&
      TEST_PC_FETCHES.length === 0 && TEST_PC_POSTS.length === 0 && shepherdingGet_({ token: shTk1 }).pc.sync === false);
    TEST_SH_PC = { sync: true, push: true };
    TEST_PC_CREDS = null;
    check('sh pc: switched on but no credentials → skipped, no call',
      !!syncShepherdingPlanningCenter_().skipped && !!pushShepherdingToPlanningCenter_().skipped && TEST_PC_FETCHES.length === 0 && TEST_PC_POSTS.length === 0);
    TEST_PC_CREDS = { appId: 'fake-app-id', secret: 'fake-secret' };
    var shPcPerson = function (id, name, o, hid, mail, phone) {
      return { type: 'Person', id: id, attributes: { name: name, child: !!o.child, membership: o.membership || '', status: 'active',
        created_at: o.created || '2020-01-01T00:00:00Z' }, relationships: { households: { data: hid ? [{ type: 'Household', id: hid }] : [] },
        emails: { data: mail ? [{ type: 'Email', id: id + 'e' }] : [] }, phone_numbers: { data: phone ? [{ type: 'PhoneNumber', id: id + 'p' }] : [] } } };
    };
    var shPcIncl = function (list) {
      var out = [{ type: 'Household', id: TEST_PREFIX + 'hh1', attributes: { name: 'Test Household One', primary_contact_id: TEST_PREFIX + 'pp1' } },
        { type: 'Household', id: TEST_PREFIX + 'hh2', attributes: { name: 'Test Household Two' } }];
      list.forEach(function (x) {
        if (x.mail) out.push({ type: 'Email', id: x.id + 'e', attributes: { address: x.mail, primary: true } });
        if (x.phone) out.push({ type: 'PhoneNumber', id: x.id + 'p', attributes: { number: x.phone, primary: true } });
      });
      return out;
    };
    var shPcRows = function (opts) {
      var yesterday = addDaysYmd_(shToday, -1) + 'T10:00:00Z';
      var list = [
        { id: TEST_PREFIX + 'pp1', name: 'Test Adult One', o: { membership: 'Member' }, hid: TEST_PREFIX + 'hh1', mail: 'pc.one@example.org', phone: opts.phone || '555-0111' },
        { id: TEST_PREFIX + 'pp2', name: 'Test Adult Two', o: {}, hid: TEST_PREFIX + 'hh1', mail: '', phone: '' },
        { id: TEST_PREFIX + 'pp3', name: 'Test Adult Three', o: {}, hid: TEST_PREFIX + 'hh2', mail: 'pc.three@example.org', phone: '' },
        { id: TEST_PREFIX + 'pp4', name: 'Test Adult Four', o: { created: yesterday }, hid: TEST_PREFIX + 'hh2', mail: '', phone: '' },
        { id: TEST_PREFIX + 'pp5', name: 'Test Member NoHousehold', o: { membership: 'Member' }, hid: '', mail: '', phone: '' }
      ];
      if (!opts.noKid) list.splice(2, 0, { id: TEST_PREFIX + 'pp6', name: 'Test Child One', o: { child: true }, hid: TEST_PREFIX + 'hh1', mail: '', phone: '' });
      if (opts.onlyNonMembers) list = list.filter(function (x) { return !x.o.membership; });
      TEST_PC_PAGES = [{ data: list.map(function (x) { return shPcPerson(x.id, x.name, x.o, x.hid, x.mail, x.phone); }),
        included: shPcIncl(list), links: {} }];
    };
    shPcRows({});
    var shPcA = syncShepherdingPlanningCenter_();
    var shFamPc = readTable_('ShFamilies').rows.filter(function (r) { return r.externalId === TEST_PREFIX + 'hh1'; })[0];
    var shPplPc = readTable_('ShPeople').rows.filter(function (r) { return shFamPc && r.familyId === shFamPc.id; });
    var shCandPc = readTable_('ShCandidates').rows.filter(function (r) { return r.source === PC_SOURCE && testCreated_('ShCandidates', r.id); });
    var shNotesAfterSync = readTable_('ShNotes').rows.length;
    check('sh pc: sync copies the member household (adults first, child flagged, primary = the household\'s primary contact), skips households with no member',
      shPcA.ok && shPcA.families.inserted === 1 && shPcA.people.inserted === 3 && !!shFamPc && shFamPc.source === PC_SOURCE &&
      shPplPc.length === 3 && shPplPc.filter(function (r) { return r.isChild === 'TRUE'; }).length === 1 &&
      shPplPc.filter(function (r) { return r.id === shFamPc.primaryPersonId; })[0].externalId === TEST_PREFIX + 'pp1' &&
      shPplPc.filter(function (r) { return r.externalId === TEST_PREFIX + 'pp1'; })[0].phone === '555-0111' &&
      shPplPc.filter(function (r) { return r.externalId === TEST_PREFIX + 'pp1'; })[0].email === 'pc.one@example.org', [shPcA, shPplPc.length]);
    check('sh pc: Journey Class tab people = adults 6+ months in Planning Center who are not members (not the newcomer, not children, not members)',
      shPcA.candidates.inserted === 2 &&
      shSame(shCandPc.map(function (r) { return r.name; }).sort(), ['Test Adult Three', 'Test Adult Two']), shCandPc.map(function (r) { return r.name; }));
    check('sh pc: every Planning Center call stayed on api.planningcenteronline.com (the test seam, no network)',
      TEST_PC_FETCHES.length === 1 && TEST_PC_FETCHES[0].indexOf('https://api.planningcenteronline.com/people/v2/people?') === 0 &&
      TEST_PC_FETCHES[0].indexOf('where%5Bstatus%5D=active') !== -1 && readTable_('ShNotes').rows.length === shNotesAfterSync);
    var shPcB = syncShepherdingPlanningCenter_();
    check('sh pc: running the sync again changes nothing (upsert by Planning Center id)',
      shPcB.ok && shPcB.families.inserted + shPcB.families.updated + shPcB.families.removed === 0 &&
      shPcB.people.inserted + shPcB.people.updated + shPcB.people.removed === 0 &&
      shPcB.candidates.inserted + shPcB.candidates.updated + shPcB.candidates.removed === 0, shPcB);
    shPcRows({ phone: '555-0122', noKid: true });
    var shPcC = syncShepherdingPlanningCenter_();
    check('sh pc: a changed phone is updated; someone who left the household is soft-deleted (row kept)',
      shPcC.people.updated === 1 && shPcC.people.removed === 1 &&
      readTable_('ShPeople').rows.filter(function (r) { return r.externalId === TEST_PREFIX + 'pp6'; })[0].deletedAt !== '' &&
      readTable_('ShPeople').rows.filter(function (r) { return r.externalId === TEST_PREFIX + 'pp1'; })[0].phone === '555-0122', shPcC);
    shPcRows({ onlyNonMembers: true });
    var shPcD = syncShepherdingPlanningCenter_();
    check('sh pc: a reply with no member households removes nobody (mass-delete guard)',
      shPcD.ok && /not removing anyone/.test(String(shPcD.skipped)) &&
      readTable_('ShFamilies').rows.filter(function (r) { return r.externalId === TEST_PREFIX + 'hh1'; })[0].deletedAt === '', shPcD);
    shPcRows({ phone: '555-0122', noKid: true });
    syncShepherdingPlanningCenter_();

    // Push-back (Elder Notes / Prayer Request): queued rows only, never demo, never without a Planning Center id.
    var shPcPersonRow = readTable_('ShPeople').rows.filter(function (r) { return r.externalId === TEST_PREFIX + 'pp1'; })[0];
    var shPcFam = shPcPersonRow.familyId;
    shSaveNote_({ token: shTk1, familyId: shPcFam, personId: shPcPersonRow.id, text: 'Synced person note', toPC: true });
    shSaveNote_({ token: shTk1, familyId: shPcFam, personId: shPcPersonRow.id, text: 'Dashboard only note', toPC: false });
    shSavePrayer_({ token: shTk1, familyId: shPcFam, personId: shPcPersonRow.id, text: 'Synced person prayer' });
    TEST_SH_PC = { push: false };
    var shPush0 = pushShepherdingToPlanningCenter_();
    TEST_SH_PC = { push: true };
    var shPush1 = pushShepherdingToPlanningCenter_();
    check('sh pc push: switch off → skipped; on but no category ids → nothing sent, rows stay queued',
      /disabled/.test(String(shPush0.skipped)) && shPush1.ok && shPush1.notes.sent === 0 && shPush1.prayers.sent === 0 && TEST_PC_POSTS.length === 0, shPush1);
    TEST_SH_PC = { push: true, noteCategoryId: '123', prayerCategoryId: '456' };
    var shPush2 = pushShepherdingToPlanningCenter_();
    var shSentNote = readTable_('ShNotes').rows.filter(function (r) { return r.text === 'Synced person note'; })[0];
    var shSentPrayer = readTable_('ShPrayer').rows.filter(function (r) { return r.text === 'Synced person prayer'; })[0];
    check('sh pc push: queued Elder Note and prayer request go to the person\'s Planning Center record, in their categories; rows become "sent"',
      shPush2.ok && shPush2.notes.sent === 1 && shPush2.prayers.sent === 1 && TEST_PC_POSTS.length === 2 &&
      TEST_PC_POSTS[0].url === SH_PC_PEOPLE_BASE + '/people/' + TEST_PREFIX + 'pp1/notes' &&
      TEST_PC_POSTS[0].body.data.type === 'Note' && TEST_PC_POSTS[0].body.data.attributes.note === 'Synced person note' &&
      TEST_PC_POSTS[0].body.data.attributes.note_category_id === 123 &&
      TEST_PC_POSTS[1].body.data.attributes.note === 'Prayer request: Synced person prayer' &&
      TEST_PC_POSTS[1].body.data.attributes.note_category_id === 456 &&
      shSentNote.status === 'sent' && shSentNote.externalId !== '' && shSentPrayer.status === 'sent', [shPush2, TEST_PC_POSTS.length]);
    check('sh pc push: dashboard-only notes, people without a Planning Center id (hand-made rows) and earlier notes stay queued; a second run sends nothing',
      readTable_('ShNotes').rows.filter(function (r) { return r.text === 'Dashboard only note'; })[0].status === 'dashboard' &&
      readTable_('ShNotes').rows.filter(function (r) { return r.familyId === shF[3] && r.kind === 'followup'; })[0].status === 'queued' &&
      pushShepherdingToPlanningCenter_().notes.sent === 0 && TEST_PC_POSTS.length === 2);
    shSaveNote_({ token: shTk1, familyId: shPcFam, personId: shPcPersonRow.id, text: 'Retry me', toPC: true });
    TEST_PC_POST_FAIL = true;
    var shPushFail = pushShepherdingToPlanningCenter_();
    TEST_PC_POST_FAIL = false;
    check('sh pc push: a Planning Center error stops the run and leaves the row queued (message is the HTTP status only)',
      /HTTP 500/.test(String(shPushFail.stopped)) && readTable_('ShNotes').rows.filter(function (r) { return r.text === 'Retry me'; })[0].status === 'queued', shPushFail);
    shSaveNote_({ token: shTk1, familyId: shPcFam, personId: shPcPersonRow.id, text: 'Second retry', toPC: true });
    var shSavedBatch = SH_PUSH_BATCH;
    SH_PUSH_BATCH = 1;
    var shPushCap = pushShepherdingToPlanningCenter_();
    SH_PUSH_BATCH = shSavedBatch;
    check('sh pc push: at most SH_PUSH_BATCH rows per run (the rest wait for the next run)',
      shPushCap.notes.sent === 1 && readTable_('ShNotes').rows.filter(function (r) { return /^(Retry me|Second retry)$/.test(r.text) && r.status === 'queued'; }).length === 1, shPushCap);
    check('sh pc push: Planning Center credentials never leave the test seam (host guard)',
      (function () { try { postJson_('https://example.org/x', { appId: 'a', secret: 'b' }, {}); return false; } catch (e) { return /refusing/.test(String(e)); } })());

    // Demo data: made-up rows only; seed refuses to mix with real families; purge deletes exactly the demo rows.
    var shTF = readTable_('ShFamilies');
    var shBlocked = seedShepherdingDemo_();      // the six hand-made families and the synced one are still live here
    shTF.rows.forEach(function (r) {
      if (r.id && !r.deletedAt && !bool_(r.demo) && testCreated_('ShFamilies', r.id)) updateRow_(shTF, r, { deletedAt: isoNow_() });
    });
    check('sh demo: seeding refuses while real families exist', !shBlocked.ok && /real families/.test(String(shBlocked.message)), shBlocked);
    deleteWhere_('ShWeeks', function (r) { return !bool_(r.demo) && testCreated_('ShWeeks', r.id); });
    TEST_SH_CONFIG = null;
    var shSeed = seedShepherdingDemo_();
    var shDemoG = shSeed.ok ? shepherdingGet_({ token: shTk1 }) : {};
    var shDemoFam = shDemoG.ok ? shDemoG.families : [];
    var shDemoByName = function (n) { return shDemoFam.filter(function (f) { return f.name === n; })[0]; };
    check('sh demo: seed adds 27 clearly fake families (Demo Family NN, 555-01xx numbers, example.org emails) and 6 Journey Class people, banner on',
      shSeed.ok && shSeed.families === 27 && shSeed.candidates === 6 && shDemoG.ok && shDemoG.demo === true && shDemoFam.length === 27 &&
      shDemoFam.every(function (f) { return /^Demo Family \d\d$/.test(f.name) && f.people.every(function (x) {
        return /^Demo (Adult|Child) \d\d[A-D]$/.test(x.name) && (!x.phone || /^555-01\d\d$/.test(x.phone)) && (!x.email || /@example\.org$/.test(x.email)); }); }) &&
      shDemoG.candidates.filter(function (c) { return /^Demo Attender /.test(c.name); }).length === 6, { seed: shSeed, famLen: shDemoFam.length, candLen: shDemoG.candidates ? shDemoG.candidates.length : -1, demo: shDemoG.demo, firstFam: shDemoFam[0] });
    var shDWeek = shDemoG.ok ? shDemoG.week : {};
    check('sh demo: the demo has a story (last week reached / claimed / flagged, a carried-over list, recent prayer requests, notes, invitations)',
      shDemoG.ok && shDWeek.families.length === 10 && shDWeek.carried.length === 6 &&
      shDemoByName('Demo Family 01').status === 'reached' && shDemoByName('Demo Family 01').elder === 'Demo Elder One' &&
      shDemoByName('Demo Family 03').status === 'claimed' && shDemoByName('Demo Family 03').mine === false &&
      shDemoByName('Demo Family 04').followup === true && shDemoByName('Demo Family 06').recentPrayer.length === 1 &&
      shDemoByName('Demo Family 13').recentPrayer.length === 2 && shDemoByName('Demo Family 09').recentPrayer.length === 0 &&
      shDemoByName('Demo Family 05').noteCount === 2 && shDemoG.prayer.length === 2 &&
      shDemoG.candidates.filter(function (c) { return /^Demo Attender /.test(c.name) && c.status; }).length === 2, shDWeek);
    check('sh demo: seeding twice is refused', !seedShepherdingDemo_().ok);
    var shDemoAtt = shDemoG.ok && shDemoG.attention ? shDemoG.attention : { items: [] };
    var shDemoAttBy = function (n) { return shDemoAtt.items.filter(function (x) { return x.name === n; })[0]; };
    check('sh demo: the seed flags at least two (made-up) families and two Journey candidates in "Needs attention"',
      shDemoAtt.items.filter(function (x) { return x.kind === 'family' && /^Demo Family \d\d$/.test(x.name); }).length >= 2 &&
      shDemoAtt.items.filter(function (x) { return x.kind === 'candidate' && /^Demo Attender /.test(x.name); }).length >= 2 &&
      !!shDemoAttBy('Demo Family 03') && shDemoAttBy('Demo Family 03').reasonCode === 'quiet' && shDemoAttBy('Demo Family 03').also.length === 1 &&
      !!shDemoAttBy('Demo Family 04') && shDemoAttBy('Demo Family 04').reasonCode === 'followup' &&
      !!shDemoAttBy('Demo Family 11') && !!shDemoAttBy('Demo Family 17') && !shDemoAttBy('Demo Family 01') && !shDemoAttBy('Demo Family 15') &&
      !!shDemoAttBy('Demo Attender One') && !!shDemoAttBy('Demo Attender Two') && !shDemoAttBy('Demo Attender Five'), shDemoAtt);
    check('sh demo: sync refuses while demo rows exist, before any Planning Center call',
      (function () { TEST_SH_PC = { sync: true, push: true, noteCategoryId: '123', prayerCategoryId: '456' }; var n = TEST_PC_FETCHES.length; var r = syncShepherdingPlanningCenter_(); return /demo rows exist/.test(String(r.skipped)) && TEST_PC_FETCHES.length === n; })());
    // Rows an elder adds about demo families are demo rows too (so purge removes them), and demo rows are never pushed.
    shCare(shTk1, shDemoByName('Demo Family 11').id, 'claim');
    var shDemoNote = shSaveNote_({ token: shTk1, familyId: shDemoByName('Demo Family 11').id, text: 'Typed while trying the demo', toPC: true });
    shSetInvite_({ token: shTk1, candidateId: shDemoG.candidates[0].id, status: 'invited' });
    var shDNoteRow = readTable_('ShNotes').rows.filter(function (r) { return r.text === 'Typed while trying the demo'; })[0];
    var shTPeople = readTable_('ShPeople');
    updateRow_(shTPeople, findById_(shTPeople.rows, shDNoteRow.personId), { externalId: TEST_PREFIX + 'demo-ext' });
    var shPostsBefore = TEST_PC_POSTS.length;
    TEST_SH_PC = { push: true, noteCategoryId: '123', prayerCategoryId: '456' };
    pushShepherdingToPlanningCenter_();
    check('sh demo: rows added about demo families are demo rows; demo rows are never sent to Planning Center, even with an id',
      shDemoNote.ok && shDNoteRow.demo === 'TRUE' && shDNoteRow.status === 'queued' &&
      TEST_PC_POSTS.slice(shPostsBefore).every(function (x) { return x.url.indexOf('demo-ext') === -1; }), shDNoteRow);
    var shDemoCount = function () {
      var n = 0;
      SH_DATA_TABS.forEach(function (name) { readTable_(name).rows.forEach(function (r) { if (r.id && bool_(r.demo) && testCreated_(name, r.id)) n++; }); });
      return n;
    };
    var shRealCount = function () {
      var n = 0;
      SH_DATA_TABS.forEach(function (name) { readTable_(name).rows.forEach(function (r) { if (r.id && !bool_(r.demo) && testCreated_(name, r.id)) n++; }); });
      return n;
    };
    var shDemoBefore = shDemoCount(), shRealBefore = shRealCount(), shAuditBeforePurge = readTable_('ShAudit').rows.length;
    var shPurged = purgeShepherdingDemo_();
    check('sh demo: purge deletes exactly the demo rows (and nothing else), and never touches the audit trail',
      shPurged.ok && shPurged.removed === shDemoBefore && shDemoBefore >= 60 && shDemoCount() === 0 && shRealCount() === shRealBefore &&
      readTable_('ShAudit').rows.length === shAuditBeforePurge, [shPurged, shDemoBefore, shRealBefore]);
    TEST_SH_PC = null;
    var shEmpty = shepherdingGet_({ token: shTk1 });
    check('sh demo: after the purge there is no banner and no demo family, and the area opens empty ("roster not loaded yet")',
      shEmpty.ok && shEmpty.demo === false && shEmpty.families.length === 0 && shEmpty.week.families.length === 0);
    TEST_SH_CONFIG = { anchor: shSun, groups: 1, perWeek: 4 };
    var shReal = shMkFam('9', 0, 0);
    check('sh demo: after the purge a real roster starts a fresh list (no stale demo week blocks it)',
      shSame(shepherdingGet_({ token: shTk1 }).week.families, [shReal]));

    // ---- "Needs attention": each reason, grace window, dedupe / most urgent, sort, cap, elder-only, audit ----
    var attAgo = function (n) { return new Date(nowMs_() - n * DAY_MS).toISOString(); };
    var attYmd = function (n) { return addDaysYmd_(shToday, -n); };
    var attN = 0;
    var attFam = function (ageDays) {
      var id = TEST_PREFIX + 'attFam' + (++attN), t = attAgo(ageDays);
      appendRow_('ShFamilies', { id: id, name: TEST_PREFIX + 'Att Family ' + attN, group: 0, order: 100 + attN, primaryPersonId: id + 'A',
        source: '', externalId: '', demo: false, createdAt: t, updatedAt: t, deletedAt: '' });
      appendRow_('ShPeople', { id: id + 'A', familyId: id, name: TEST_PREFIX + 'Att Adult ' + attN, isChild: false, phone: '', email: '',
        order: 0, source: '', externalId: '', demo: false, createdAt: t, updatedAt: t, deletedAt: '' });
      return id;
    };
    var attCareRow = function (fam) { return readTable_('ShCare').rows.filter(function (r) { return r.familyId === fam; })[0]; };
    var attPatchCare = function (fam, patch) { var t = readTable_('ShCare'); updateRow_(t, t.rows.filter(function (r) { return r.familyId === fam; })[0], patch); };
    var attNote = function (fam, ago, text) {
      appendRow_('ShNotes', { id: Utilities.getUuid(), familyId: fam, personId: fam + 'A', text: text || 'plain', kind: 'note', byId: shE2, byName: '',
        toPC: false, status: 'dashboard', externalId: '', demo: false, createdAt: attAgo(ago), updatedAt: attAgo(ago), deletedAt: '' });
    };
    var attPrayer = function (fam, ago) {
      appendRow_('ShPrayer', { id: Utilities.getUuid(), familyId: fam, personId: fam + 'A', text: 'ATT-PRAYER-5519', byId: shE2, byName: '',
        status: 'queued', externalId: '', demo: false, createdAt: attAgo(ago), updatedAt: attAgo(ago), deletedAt: '' });
    };
    var attReached = function (fam, ago) {
      appendRow_('ShCare', { id: Utilities.getUuid(), familyId: fam, cycleKey: 'old', status: '', lastReached: attYmd(ago), lastReachedById: shE1,
        demo: false, createdAt: nowSh, updatedAt: nowSh });
    };
    var attGet = function () { return shepherdingGet_({ token: shTk1 }); };
    var attItems = function (res) { return res && res.attention ? res.attention.items : []; };
    var attBy = function (res, id) { return attItems(res).filter(function (x) { return x.id === id; })[0]; };

    // Grace window: never touched, measured from createdAt.
    var aNew = attFam(10), aGrace = attFam(40), aOver = attFam(50);
    var aRes = attGet();
    check('sh attention: a never-touched family is flagged only after 6 weeks from createdAt (grace window), "never contacted"',
      aRes.ok && !attBy(aRes, aNew) && !attBy(aRes, aGrace) && !!attBy(aRes, aOver) && attBy(aRes, aOver).reasonCode === 'quiet' &&
      /Never contacted/.test(attBy(aRes, aOver).reason) && attBy(aRes, aOver).lastBy === '' && attBy(aRes, aOver).lastAt === '' &&
      attBy(aRes, aOver).kind === 'family', attBy(aRes, aOver));

    // Touches: reached mark, care note, prayer note each count; the newest one wins.
    var tReached = attFam(120), tNote = attFam(120), tPrayer = attFam(120), tNewest = attFam(120), tOld = attFam(120), tPrayOld = attFam(120);
    attReached(tReached, 10); attNote(tNote, 10); attPrayer(tPrayer, 10);
    attReached(tNewest, 60); attNote(tNewest, 20);
    attReached(tOld, 50); attNote(tOld, 55);
    attPrayer(tPrayOld, 50);
    var tRes = attGet();
    var elderName = tRes.me.name;
    check('sh attention: a recent reached mark, care note or prayer note each count as a touch (the newest wins)',
      [tReached, tNote, tPrayer, tNewest].every(function (id) { return !attBy(tRes, id); }), attItems(tRes).length);
    check('sh attention: no touch in 6 weeks → "No contact in N days", with who last touched them and when',
      !!attBy(tRes, tOld) && attBy(tRes, tOld).reasonCode === 'quiet' && /^No contact in 50 days/.test(attBy(tRes, tOld).reason) &&
      attBy(tRes, tOld).lastBy === elderName && attBy(tRes, tOld).lastAt === attYmd(50) &&
      !!attBy(tRes, tPrayOld) && attBy(tRes, tPrayOld).lastBy === shFirst_(TEST_PREFIX + 'ShTwo Elder') && /^\d{4}-\d{2}-\d{2}T/.test(attBy(tRes, tPrayOld).lastAt),
      [attBy(tRes, tOld), attBy(tRes, tPrayOld)]);

    // Claimed but not reached after 2 weeks.
    var cOld = attFam(5), cNew = attFam(5), cDone = attFam(5);
    shCare(shTk1, cOld, 'claim'); shCare(shTk1, cNew, 'claim'); shCare(shTk1, cDone, 'claim');
    attPatchCare(cOld, { claimedAt: attAgo(20) }); attPatchCare(cNew, { claimedAt: attAgo(10) }); attPatchCare(cDone, { claimedAt: attAgo(20) });
    shCare(shTk1, cDone, 'reached');
    var cRes = attGet();
    check('sh attention: claimed but not marked reached after 2 weeks is flagged (10 days is not; reaching clears it)',
      !!attBy(cRes, cOld) && attBy(cRes, cOld).reasonCode === 'claimed' && /claimed them 20 days ago/.test(attBy(cRes, cOld).reason) &&
      !attBy(cRes, cNew) && !attBy(cRes, cDone), attBy(cRes, cOld));

    // Follow-up flag open longer than 2 weeks.
    var fOld = attFam(5), fNew = attFam(5), fDone = attFam(5);
    shCare(shTk1, fOld, 'flag', { note: 'ATT-FLAG-3320' }); shCare(shTk1, fNew, 'flag'); shCare(shTk1, fDone, 'flag');
    attPatchCare(fOld, { followupAt: attAgo(20) }); attPatchCare(fNew, { followupAt: attAgo(10) }); attPatchCare(fDone, { followupAt: attAgo(20) });
    shCare(shTk1, fDone, 'resolve');
    var fRes = attGet();
    check('sh attention: a follow-up flag open longer than 2 weeks is flagged (10 days is not; resolving clears it)',
      !!attBy(fRes, fOld) && attBy(fRes, fOld).reasonCode === 'followup' && /Follow-up flagged 20 days ago/.test(attBy(fRes, fOld).reason) &&
      !attBy(fRes, fNew) && !attBy(fRes, fDone), attBy(fRes, fOld));

    // Journey candidates: stage entry = the invitation row's updatedAt, or createdAt when never invited ("not now" never stalls).
    var attCand = function (key, createdAgo) {
      var id = TEST_PREFIX + 'attCand' + key;
      appendRow_('ShCandidates', { id: id, name: TEST_PREFIX + 'Att Attender ' + key, since: attYmd(400), household: '', phone: '', email: '',
        externalId: '', source: '', demo: false, createdAt: attAgo(createdAgo), updatedAt: attAgo(createdAgo), deletedAt: '' });
      return id;
    };
    var jOpenNew = attCand('a', 10), jOpenOld = attCand('b', 40), jInv = attCand('c', 100), jInvNew = attCand('d', 100), jComing = attCand('e', 100),
      jNotNow = attCand('f', 100);
    [[jInv, 'invited', 35], [jInvNew, 'invited', 20], [jComing, 'coming', 31], [jNotNow, 'notnow', 90]].forEach(function (x) {
      shSetInvite_({ token: shTk1, candidateId: x[0], status: x[1] });
      var t = readTable_('ShInvites');
      updateRow_(t, t.rows.filter(function (r) { return r.candidateId === x[0]; })[0], { updatedAt: attAgo(x[2]) });
    });
    var jRes = attGet();
    check('sh attention: a Journey candidate stalled 30+ days in one stage is flagged (never invited: from createdAt; "not now" never)',
      !attBy(jRes, jOpenNew) && !!attBy(jRes, jOpenOld) && /Not invited/.test(attBy(jRes, jOpenOld).reason) && attBy(jRes, jOpenOld).kind === 'candidate' &&
      !!attBy(jRes, jInv) && /Invited/.test(attBy(jRes, jInv).reason) && attBy(jRes, jInv).lastBy === elderName &&
      !attBy(jRes, jInvNew) && !!attBy(jRes, jComing) && /Coming/.test(attBy(jRes, jComing).reason) && !attBy(jRes, jNotNow), attItems(jRes).length);

    // One row per family: the most overdue reason leads, the others are mentioned briefly.
    var mQuiet = attFam(100), mFollow = attFam(100);
    shCare(shTk1, mQuiet, 'claim'); attPatchCare(mQuiet, { claimedAt: attAgo(18) });                  // quiet: 58 over; claimed: 4 over
    attReached(mFollow, 45);
    shCare(shTk1, mFollow, 'flag'); attPatchCare(mFollow, { followupAt: attAgo(30) });                // follow-up: 16 over; quiet: 3 over
    var mRes = attGet();
    var mQ = attBy(mRes, mQuiet), mF = attBy(mRes, mFollow);
    check('sh attention: several reasons give one row, the most overdue reason first, the rest mentioned briefly',
      attItems(mRes).filter(function (x) { return x.id === mQuiet; }).length === 1 && !!mQ && mQ.reasonCode === 'quiet' && mQ.also.length === 1 &&
      /claimed 18 days/.test(mQ.also[0]) && !!mF && mF.reasonCode === 'followup' && mF.also.length === 1 && /quiet 45 days/.test(mF.also[0]) &&
      mQ.overdueDays === 58 && mF.overdueDays === 16, [mQ, mF]);
    var sorted = attItems(mRes).every(function (x, i, a) { return i === 0 || a[i - 1].overdueDays >= x.overdueDays; });
    var idxOf = function (res, id) { return attItems(res).map(function (x) { return x.id; }).indexOf(id); };
    check('sh attention: most overdue first (and ties are stable by name)',
      sorted && idxOf(mRes, mQuiet) < idxOf(mRes, mFollow) && idxOf(mRes, mFollow) < idxOf(mRes, tOld) &&
      idxOf(mRes, mQuiet) < idxOf(mRes, cOld), attItems(mRes).map(function (x) { return x.overdueDays; }));

    // Audit: ids and counts only. The list never carries note, prayer or follow-up text.
    var attJson = JSON.stringify(mRes.attention);
    var attAud = readTable_('ShAudit').rows.filter(function (r) { return r.actorId === shE1 && r.action === 'shepherding.get'; });
    var attAudLast = attAud[attAud.length - 1];
    check('sh attention: the audit row for the read records the count only; the list carries no note, prayer or follow-up text',
      !!attAudLast && /attention=\d+/.test(attAudLast.detail) && attAudLast.detail.indexOf(TEST_PREFIX) === -1 &&
      attJson.indexOf('ATT-PRAYER-5519') === -1 && attJson.indexOf('ATT-FLAG-3320') === -1 && attJson.indexOf('555-0') === -1, attAudLast);

    // Cap: only the first 25 rows travel, the true count with them.
    for (var attI = 0; attI < 27; attI++) attFam(200 + attI);
    var capRes = attGet();
    check('sh attention: capped at 25 rows with the true total, still sorted most overdue first',
      capRes.attention.items.length === 25 && capRes.attention.cap === 25 && capRes.attention.total >= 27 + 8 &&
      capRes.attention.items.every(function (x, i, a) { return i === 0 || a[i - 1].overdueDays >= x.overdueDays; }) &&
      capRes.attention.items[0].overdueDays === 200 + 26 - 42, [capRes.attention.total, capRes.attention.items.length]);

    // Elder-only: same gate as the rest of Shepherding. Nothing leaks to anyone else.
    var attAuditBefore = readTable_('ShAudit').rows.length;
    var attNo = [shepherdingGet_({ token: shTkL }), shepherdingGet_({ token: shTkNo }), shepherdingGet_({ token: 'nope' })];
    check('sh attention: group leader, no-role and signed-out callers get no attention list and nothing is audited',
      attNo[0].error === 'forbidden' && attNo[1].error === 'forbidden' && attNo[2].error === 'signed-out' &&
      attNo.every(function (r) { return !r.attention && JSON.stringify(r).indexOf('Att Family') === -1; }) &&
      readTable_('ShAudit').rows.length === attAuditBefore);

    // Elder sessions: 30 days sliding / 90 days absolute (documented in docs/shepherding-handoff.md).
    var shLife = tokenLifetimes_(['elder']), shLifeOther = tokenLifetimes_([]);
    check('sh sessions: elder devices last 30 days sliding / 90 days absolute; everyone else 90 / 180',
      shLife.sliding === 30 * DAY_MS && shLife.absolute === 90 * DAY_MS && shLifeOther.sliding === 90 * DAY_MS && shLifeOther.absolute === 180 * DAY_MS);
    var shClock = TEST_CLOCK_OFFSET_MS;
    advance(29 * DAY_MS);
    var shS1 = shepherdingGet_({ token: shTk4 }).ok;
    advance(29 * DAY_MS);
    var shS2 = shepherdingGet_({ token: shTk4 }).ok;
    advance(29 * DAY_MS);
    var shS3 = shepherdingGet_({ token: shTk4 }).ok;
    advance(4 * DAY_MS);
    var shS4 = shepherdingGet_({ token: shTk4 });
    TEST_CLOCK_OFFSET_MS = shClock;
    advance(31 * DAY_MS);
    var shIdle = shepherdingGet_({ token: shTk3 });
    TEST_CLOCK_OFFSET_MS = shClock;
    check('sh sessions: an elder who keeps using the area stays signed in up to 90 days, then must sign in again; 31 idle days also signs out',
      shS1 && shS2 && shS3 && shS4.error === 'signed-out' && shIdle.error === 'signed-out', [shS1, shS2, shS3, shS4.error, shIdle.error]);
    TEST_SH_CONFIG = null;
    TEST_SH_PC = null;
    TEST_PC_PAGES = [];
    TEST_PC_CREDS = null;

    // ---- Preaching Calendar (Dec 19, 2026). Fixture rows only: made-up names and passages; no spreadsheet is ever opened. ----
    var prTz = 'UTC';
    var prDash = function (r) { return [r.date, r.passage, r.series, r.preacher, r.notes].join(' | '); };
    check('preaching dates: Date cells (read in the source timezone), ISO, M/D/YYYY, M/D (tab year), month names, weekday prefix',
      parsePreachingDate_(new Date(Date.UTC(2031, 11, 20)), 2031, prTz) === '2031-12-20' &&
      parsePreachingDate_(new Date('2031-12-20T00:00:00-06:00'), 2031, 'America/Chicago') === '2031-12-20' &&
      parsePreachingDate_('2031-12-27', 2031, prTz) === '2031-12-27' && parsePreachingDate_('12/20/2031', 0, prTz) === '2031-12-20' &&
      parsePreachingDate_('12/20/31', 0, prTz) === '2031-12-20' && parsePreachingDate_('1/3', 2032, prTz) === '2032-01-03' &&
      parsePreachingDate_('Dec 27', 2031, prTz) === '2031-12-27' && parsePreachingDate_('December 20th, 2031', 0, prTz) === '2031-12-20' &&
      parsePreachingDate_('Sun, Jan 10, 2032', 0, prTz) === '2032-01-10',
      [parsePreachingDate_('1/3', 2032, prTz), parsePreachingDate_('Sun, Jan 10, 2032', 0, prTz)]);
    check('preaching dates: not a date → "" (Feb 30, month 13, "Date", "Total", blank, no year to use, a number)',
      ['2031-02-30', '13/1/2031', 'Date', 'Total', '', '   ', 'Dec 27', '3', 'Easter'].every(function (v) { return parsePreachingDate_(v, 0, prTz) === ''; }) &&
      parsePreachingDate_(new Date('nope'), 2031, prTz) === '' && parsePreachingDate_(46000, 2031, prTz) === '');
    var prAdv = normalizePreachingRow_(['2031-12-14', 'Vintage Christmas: Demo Hope', 'Demo Gospel 1:26-38', 'Demo Preacher C', ''], 2031, prTz);
    check('preaching: the Advent quirk swaps B and C ("Vintage Christmas: …" in B, the Scripture in C → series = B as written, passage = C)',
      prAdv && prAdv.series === 'Vintage Christmas: Demo Hope' && prAdv.passage === 'Demo Gospel 1:26-38' && prAdv.preacher === 'Demo Preacher C', prAdv);
    var prAdvLow = normalizePreachingRow_(['2031-12-21', 'VINTAGE CHRISTMAS:  Demo Peace', 'Demo Gospel 2:1-14', '', 'Demo note'], 2031, prTz);
    var prAdvBlank = normalizePreachingRow_(['2031-12-28', 'Vintage Christmas: Demo Light', '', 'Demo Preacher A', ''], 2031, prTz);
    var prNoColon = normalizePreachingRow_(['2031-12-07', 'Vintage Christmas', 'Demo Gospel 3:3', '', ''], 2031, prTz);
    check('preaching: Advent swap is case-insensitive, a blank Scripture stays blank (never inferred), and "Vintage Christmas" without a colon is not swapped',
      prAdvLow.series === 'VINTAGE CHRISTMAS: Demo Peace' && prAdvLow.passage === 'Demo Gospel 2:1-14' && prAdvLow.notes === 'Demo note' &&
      prAdvBlank.series === 'Vintage Christmas: Demo Light' && prAdvBlank.passage === '' &&
      prNoColon.passage === 'Vintage Christmas' && prNoColon.series === 'Demo Gospel 3:3', [prAdvLow, prAdvBlank, prNoColon]);
    var prPlain = normalizePreachingRow_(['2031-03-08', 'Demo Passage 1:1-10', 'Demo Series', 'Demo Preacher A', 'Demo sermon name'], 2031, prTz);
    var prBlank = normalizePreachingRow_(['2031-03-15', '', 'Demo Series', 'Demo Preacher B', ''], 2031, prTz);
    var prOpen = normalizePreachingRow_(['2031-03-22', '', '', '', ''], 2031, prTz);
    check('preaching: a normal row maps A–E as given; a blank passage / series / preacher / notes stays "" and a date-only row is kept',
      prDash(prPlain) === '2031-03-08 | Demo Passage 1:1-10 | Demo Series | Demo Preacher A | Demo sermon name' &&
      prBlank.passage === '' && prBlank.series === 'Demo Series' && prDash(prOpen) === '2031-03-22 |  |  |  | ' &&
      normalizePreachingRow_(['not a date', 'x', '', '', ''], 2031, prTz) === null, [prPlain, prBlank, prOpen]);
    var prTabTest = parsePreachingTab_([['Date', 'Passage', 'Series', 'Preacher', 'Notes'], ['', '', '', '', ''],
      ['3/1', 'Demo 1:1', '', 'Demo Preacher A'], ['Total', '', '', '', ''], [], ['', 'orphan passage', '', '', ''],
      [new Date(Date.UTC(2031, 2, 8)), '', '', '', '']], 2031, prTz);
    check('preaching tab parse: header and blank rows are ignored, a row with content but no date is counted (not guessed), short rows are fine',
      prTabTest.rows.length === 2 && prTabTest.skipped === 2 && prTabTest.rows[0].date === '2031-03-01' && prTabTest.rows[0].series === '' &&
      prTabTest.rows[1].date === '2031-03-08', prTabTest);

    // The sync, on fixture rows (TEST_PREACHING_SOURCE). The hub tab is read and written for real; the "sheet" is a fixture.
    var prToday = todayIn_(hubTimezone_());
    var prY = Number(prToday.slice(0, 4));
    var prInScope = function () {
      return readTable_('PreachingCalendar').rows.filter(function (r) { return preachingRowInScope_(r) && r.source === PREACHING_SOURCE; });
    };
    var prLive = function () { return prInScope().filter(function (r) { return !r.deletedAt; }); };
    var prFix = function (y) {
      return [['Date', 'Passage', 'Series', 'Preacher', 'Notes'],
        [new Date(Date.UTC(y, 2, 1)), 'Demo Passage 1:1-10', 'Demo Series', 'Demo Preacher A', ''],
        [y + '-03-08', '', 'Demo Series', 'Demo Preacher B', 'Demo sermon name'],
        ['3/15', 'Demo 2:1-8', '', '', ''],
        [y + '-12-20', 'Vintage Christmas: Demo Hope', 'Demo Gospel 1:26-38', 'Demo Preacher C', ''],
        [y + '-12-27', 'Vintage Christmas: Demo Light', '', 'Demo Preacher A', ''],
        ['Total', '', '', '', ''], ['', '', '', '', ''],
        [y + '-04-05', '=1+1', 'Demo Series', 'Demo Preacher A', ''],
        [y + '-03-08', 'Demo Second 3:3-4', '', 'Demo Preacher D', '']];
    };
    var prNextYear = [[(prY + 1) + '-01-03', 'Demo Next 4:4-9', 'Demo Series', 'Demo Preacher B', '']];
    var prManualId = TEST_PREFIX + 'prManual';
    appendRow_('PreachingCalendar', { id: prManualId, date: prY + '-05-03', passage: 'Demo Manual 9:9', series: '', preacher: 'Demo Nobody',
      notes: '', source: '', externalId: TEST_PREFIX + 'manual#0', createdAt: isoNow_(), updatedAt: isoNow_(), deletedAt: '' });
    TEST_PREACHING_ID = '';
    TEST_PREACHING_SOURCE = { tz: prTz, tabs: [{ name: String(prY), values: prFix(prY) }, { name: String(prY + 1), values: prNextYear }] };
    var prOff = syncPreachingCalendar();
    check('preaching sync: PREACHING_SHEET_ID unset → skipped cleanly (no error, nothing written)',
      prOff.ok === true && prOff.skipped === true && prOff.reason === 'not-configured' && prLive().length === 0, prOff);
    TEST_PREACHING_ID = 'too short';
    var prBadId = syncPreachingCalendar();
    check('preaching sync: an id that is not a sheet id → skipped (nothing written)',
      prBadId.ok === true && prBadId.skipped === true && prBadId.reason === 'invalid-id' && prLive().length === 0, prBadId);
    TEST_PREACHING_ID = 'testfixturesheetid0123456789';
    var prS1 = syncPreachingCalendar();
    var prRows1 = prLive();
    var prByExt = function (ext) { return prRows1.filter(function (r) { return r.externalId === TEST_PREFIX + ext; })[0]; };
    check('preaching sync: first run adds every readable row (8), counts the unreadable one, and marks them source "preaching_sheet"',
      prS1.ok === true && !prS1.skipped && prS1.fetched === 8 && prS1.inserted === 8 && prS1.skippedRows === 1 && prRows1.length === 8 &&
      prRows1.every(function (r) { return r.source === 'preaching_sheet'; }), [prS1, prRows1.length]);
    check('preaching sync: blank passage stays blank, Advent rows are swapped, the Date cell and the "3/15" row get their dates, a second row on one date is #1',
      prByExt(prY + '-03-08#0').passage === '' && prByExt(prY + '-03-08#0').notes === 'Demo sermon name' &&
      prByExt(prY + '-03-08#1').passage === 'Demo Second 3:3-4' && prByExt(prY + '-03-01#0').passage === 'Demo Passage 1:1-10' &&
      prByExt(prY + '-03-15#0').passage === 'Demo 2:1-8' &&
      prByExt(prY + '-12-20#0').series === 'Vintage Christmas: Demo Hope' && prByExt(prY + '-12-20#0').passage === 'Demo Gospel 1:26-38' &&
      prByExt(prY + '-12-27#0').passage === '' && prByExt(prY + '-12-27#0').series === 'Vintage Christmas: Demo Light' &&
      !!prByExt((prY + 1) + '-01-03#0'), prRows1.map(function (r) { return r.externalId; }));
    check('preaching sync: a formula-looking cell is stored safely (safeCell_) and reads back as typed',
      /^'?=/.test(prByExt(prY + '-04-05#0').passage) && publicPreaching_(prByExt(prY + '-04-05#0')).passage === '=1+1');
    var prS2 = syncPreachingCalendar();
    check('preaching sync: running it again changes nothing (idempotent)',
      prS2.inserted === 0 && prS2.updated === 0 && prS2.deleted === 0 && prS2.unchanged === 8 && prLive().length === 8, prS2);
    var prEdit = prFix(prY).filter(function (r) { return r[0] !== prY + '-12-27'; });
    prEdit[2][3] = 'Demo Preacher E';                                           // the 03-08 row gets a new preacher
    TEST_PREACHING_SOURCE.tabs[0].values = prEdit;
    var prS3 = syncPreachingCalendar();
    var prGone = prInScope().filter(function (r) { return r.externalId === TEST_PREFIX + prY + '-12-27#0'; })[0];
    check('preaching sync: an edited row is updated, a row removed from the sheet is soft-deleted, the rest are unchanged',
      prS3.updated === 1 && prS3.deleted === 1 && prS3.inserted === 0 && prS3.unchanged === 6 && !!prGone && !!prGone.deletedAt &&
      prLive().length === 7 && prLive().filter(function (r) { return r.externalId === TEST_PREFIX + prY + '-03-08#0'; })[0].preacher === 'Demo Preacher E', prS3);
    TEST_PREACHING_SOURCE.tabs[0].values = prFix(prY);
    var prS4 = syncPreachingCalendar();
    check('preaching sync: a row that comes back in the sheet is revived (not duplicated); the earlier edit reverts with it',
      prS4.updated === 2 && prS4.inserted === 0 && prLive().length === 8 && prInScope().length === 8, prS4);
    TEST_PREACHING_SOURCE.tabs = [{ name: String(prY), values: prFix(prY) }];
    var prS5 = syncPreachingCalendar();
    check('preaching sync: a year whose tab was not read is left alone (next year\'s rows are not deleted)',
      prS5.deleted === 0 && prLive().length === 8 && !!prLive().filter(function (r) { return r.date === (prY + 1) + '-01-03'; })[0], prS5);
    TEST_PREACHING_SOURCE.tabs = [];
    var prS6 = syncPreachingCalendar();
    TEST_PREACHING_SOURCE.tabs = [{ name: String(prY), values: [['Date', 'Passage', 'Series', 'Preacher', 'Notes'], ['Total', '', '', '', '']] }];
    var prS7 = syncPreachingCalendar();
    check('preaching sync: no year tab, or a tab with no readable dates → skipped; the calendar is never cleared',
      prS6.skipped === true && prS6.reason === 'no-year-tabs' && prS7.skipped === true && prS7.reason === 'no-rows' && prLive().length === 8, [prS6, prS7]);
    check('preaching sync: a manual / non-synced row is never read, changed or deleted by the sync',
      !!findById_(readTable_('PreachingCalendar').rows, prManualId) && findById_(readTable_('PreachingCalendar').rows, prManualId).deletedAt === '' &&
      findById_(readTable_('PreachingCalendar').rows, prManualId).passage === 'Demo Manual 9:9');

    // getPreaching: elders only, read-only.
    TEST_PREACHING_SOURCE.tabs = [{ name: String(prY), values: prFix(prY) }, { name: String(prY + 1), values: prNextYear }];
    syncPreachingCalendar();
    var prG = getPreaching_({ token: shTk1 });
    var prAll = prG.ok ? prG.earlier.concat(prG.upcoming) : [];
    check('getPreaching: an elder gets today, next, upcoming (from today, in date order) and earlier (before today); synced rows only, no manual rows',
      prG.ok && prG.today === prToday && prAll.length === prLive().filter(function (r) { return r.date >= prY + '-01-01'; }).length &&
      prG.upcoming.every(function (r, i) { return r.date >= prToday && (i === 0 || prG.upcoming[i - 1].date <= r.date); }) &&
      prG.earlier.every(function (r, i) { return r.date < prToday && (i === 0 || prG.earlier[i - 1].date >= r.date); }) &&
      (prG.upcoming.length ? prG.next && prG.next.id === prG.upcoming[0].id : prG.next === null) &&
      !prAll.some(function (r) { return r.id === prManualId || r.externalOrder !== undefined; }) && prG.configured === true &&
      prAll.every(function (r) { return r.source === 'preaching_sheet' && !('createdAt' in r); }), prG);
    var prSeen = Object.keys(prG.upcoming[0] || prG.earlier[0] || {}).sort().join(',');
    check('getPreaching: each row is exactly {id, date, passage, series, preacher, notes, source}',
      prSeen === 'date,id,notes,passage,preacher,series,source', prSeen);
    var prBefore = prInScope().length;
    check('getPreaching: signed out → signed-out; group leader and no-role person → forbidden; nothing is written; there is no write action',
      getPreaching_({ token: 'nope' }).error === 'signed-out' && getPreaching_({ token: shTkL }).error === 'forbidden' &&
      getPreaching_({ token: shTkNo }).error === 'forbidden' && prInScope().length === prBefore &&
      typeof ACTIONS.getPreaching === 'function' && !ACTIONS.savePreaching && !ACTIONS.deletePreaching);
    var prPreArea = (me_({ token: shTk1 }).areas || []).filter(function (a) { return a.key === 'preaching'; })[0];
    check('getPreaching: the Preaching tile is live for elders and absent for group leaders and people with no role',
      !!prPreArea && prPreArea.state === 'built' && keysOf(me_({ token: shTkL }).areas).indexOf('preaching') === -1 &&
      keysOf(me_({ token: shTkNo }).areas).indexOf('preaching') === -1);
    TEST_PREACHING_ID = '';
    check('getPreaching: reports configured = false while PREACHING_SHEET_ID is unset (the app can say "not connected yet")',
      getPreaching_({ token: shTk1 }).configured === false);
    var prV = [{ date: '2031-01-05', passage: 'A' }, { date: '2031-01-12', passage: 'B1', externalOrder: 0 },
      { date: '2031-01-12', passage: 'B2', externalOrder: 1 }, { date: '2031-02-02', passage: 'C' }];
    var prV1 = preachingView_(prV, '2031-01-12');
    var prV2 = preachingView_(prV, '2031-02-03');
    var prV3 = preachingView_(prV, '2030-12-29');
    var prV4 = preachingView_([], '2031-01-12');
    check('preaching view: a Sunday that is today is the next sermon; two rows on one date keep the sheet\'s order; earlier is most recent first',
      prV1.next.passage === 'B1' && prV1.upcoming.map(function (r) { return r.passage; }).join() === 'B1,B2,C' &&
      prV1.earlier.map(function (r) { return r.passage; }).join() === 'A', prV1);
    check('preaching view: nothing upcoming → next null (all earlier); nothing yet upcoming → everything is upcoming; empty → empty',
      prV2.next === null && prV2.upcoming.length === 0 && prV2.earlier.length === 4 && prV3.upcoming.length === 4 && prV3.earlier.length === 0 &&
      prV4.next === null && prV4.upcoming.length === 0 && prV4.earlier.length === 0);
    TEST_PREACHING_SOURCE = null;
    TEST_PREACHING_ID = '';

    // Security batch 1 (M4): outside runTests, __test__ names / emails / titles are refused everywhere they can be saved.
    TEST_ALLOW_RESERVED_ = false;
    var rsv = TEST_PREFIX + 'Reserved';
    var isReserved = function (r, field) { return r.error === 'validation-error' && r.field === field &&
      String(r.message).indexOf('reserved') !== -1; };
    var rsvResults = [
      isReserved(savePerson_({ token: tkE1, name: rsv, email: 'reserved.person@example.test', roles: [] }), 'name'),
      isReserved(savePerson_({ token: tkE1, name: 'Plain Name', email: TEST_PREFIX + 'x@example.test', roles: [] }), 'email'),
      isReserved(savePerson_({ token: tkE1, name: '  ' + rsv, email: 'reserved.person@example.test', roles: [] }), 'name'),
      isReserved(saveProject_({ token: tkE1, title: rsv }), 'title'),
      isReserved(saveTask_({ token: tkE1, projectId: 'p', title: rsv }), 'title'),
      isReserved(saveDesignRequest_({ token: tkE1, title: rsv }), 'title'),
      isReserved(saveEvent_({ token: tkE1, title: rsv, date: '2026-12-20' }), 'title'),
      isReserved(cgSaveGroup_({ token: tkE1, name: rsv }), 'name'),
      isReserved(cgSaveGuest_({ token: tkE1, groupId: g2, name: rsv }), 'name'),
      isReserved(cgSaveGuide_({ token: tkE1, kind: 'page', title: rsv, body: 'x' }), 'title'),
      isReserved(jcSaveTerm_({ token: tkE1, name: rsv, startDate: '2027-01-14' }), 'name'),
      isReserved(jcSaveProspect_({ token: tkE1, name: rsv }), 'name'),
      isReserved(jcSaveProspect_({ token: tkE1, name: 'Plain Name', email: TEST_PREFIX + 'x@example.test' }), 'email'),
      isReserved(jcSaveStudent_({ token: tkE1, termId: 'x', name: rsv }), 'name'),
      isReserved(jcSaveChild_({ token: tkE1, studentId: 'x', name: rsv }), 'name'),
      isReserved(jcSaveVolunteer_({ token: tkE1, name: rsv }), 'name')
    ];
    TEST_ALLOW_RESERVED_ = true;
    check('reserved: __test__ names, emails and titles are refused outside runTests (validation-error)',
      rsvResults.every(function (x) { return x === true; }) &&
      !readTable_('People').rows.some(function (r) { return normEmail_(r.email) === 'reserved.person@example.test'; }), rsvResults);

    // Security batch 1 (M4): cleanup deletes exactly the registered ids, never a row that only looks like test data.
    var decoyId = Utilities.getUuid(), regId = Utilities.getUuid();
    var savedCreated = TEST_CREATED_;
    TEST_CREATED_ = null;                                            // not registered: stands in for a real row
    appendRow_('Log', { id: decoyId, at: isoNow_(), actorId: TEST_PREFIX + 'decoy', action: TEST_PREFIX + 'decoy',
      targetType: 'test', targetId: TEST_PREFIX + 'decoy', projectId: '', affectedPersonId: '', detail: TEST_PREFIX + 'decoy' });
    TEST_CREATED_ = savedCreated;
    appendRow_('Log', { id: regId, at: isoNow_(), actorId: TEST_PREFIX + 'reg', action: TEST_PREFIX + 'reg',
      targetType: 'test', targetId: '', projectId: '', affectedPersonId: '', detail: '' });
    var oneReg = { Log: {} };
    oneReg.Log[regId] = true;
    cleanupTestData_(oneReg);
    var logAfterCleanup = readTable_('Log').rows;
    var decoyKept = !!findById_(logAfterCleanup, decoyId);
    var regGone = !findById_(logAfterCleanup, regId);
    deleteWhere_('Log', function (r) { return r.id === decoyId; });  // remove the decoy by its exact id
    check('cleanup: deletes registered ids only (an unregistered __test__-looking row is left alone)',
      decoyKept && regGone && !findById_(readTable_('Log').rows, decoyId), { decoyKept: decoyKept, regGone: regGone });

    // Safety: no real mail was sent.
    check('all emails captured in TEST_MODE', sentEmails.every(function (m) { return m.to.indexOf(TEST_PREFIX) === 0; }));
  } catch (err) {
    results.push({ name: 'test harness', pass: false, detail: String(err && err.stack ? err.stack : err) });
  } finally {
    try {
      saveTestRegistry_();
      cleanupTestData_(TEST_CREATED_);
      clearTestRegistry_();
    } finally {
      TEST_MODE = false;
      TEST_ALLOW_RESERVED_ = false;
      TEST_CREATED_ = null;
      TEST_CACHE_ = {};
      TEST_AUTH_BEFORE_TOUCH_ = null;
      TEST_CLOCK_OFFSET_MS = 0;
      sentEmails = [];
      TEST_PC_PAGES = [];
      TEST_PC_CREDS = null;
      TEST_PC_FETCHES = [];
      TEST_MAIL_QUOTA = 1500;
      CODE_GLOBAL_MAX = savedGlobalMax;            // two checks below lower these caps for a moment
      CG_PLACE_MAX_PER_HOUR = savedPlaceMax;
      JC_AREA_ROLES = savedJcArea;
      JC_CAPS = savedJcCaps;
      TEST_JC_PC = null;
      TEST_PREACHING_ID = '';
      TEST_PREACHING_SOURCE = null;
      SH_AREA_ROLES = savedShArea;
      SH_CAPS = savedShCaps;
      SH_PUSH_BATCH = savedShBatch;
      TEST_SH_CONFIG = null;
      TEST_SH_PC = null;
      TEST_PC_POSTS = [];
      TEST_PC_POST_FAIL = false;
      try { SpreadsheetApp.flush(); } finally { runLock.releaseLock(); }
    }
  }

  // Every line was already logged as it ran; repeat only the failures next to the summary.
  var passed = results.filter(function (r) { return r.pass; }).length;
  results.forEach(function (r) {
    if (!r.pass) Logger.log('FAIL  ' + r.name + '  ' + r.detail);
  });
  var summary = passed + '/' + results.length + ' tests passed';
  Logger.log(summary);
  return summary;
}

/**
 * Deletes exactly the rows a test run created: registry = {tab: {id: true}} (TEST_CREATED_, filled by appendRow_ /
 * appendRows_ while TEST_MODE is on). Matching is by the exact id only — never by a name, email or __test__ prefix, so
 * no real row can ever be swept up (security batch 1). Tabs without an id column (Settings, CgLegacyLeaders) are never
 * touched (tests don't add rows to them).
 */
function cleanupTestData_(registry) {
  if (!registry) return;
  var lock = scriptLock_(30000);   // no-op inside runTests (TEST_MODE), which already holds the script lock
  if (!lock) throw new Error('cleanupTestData_: busy');
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    Object.keys(registry).forEach(function (name) {
      var ids = registry[name];
      if (!ids || !TABS[name] || TABS[name].indexOf('id') === -1 || !ss.getSheetByName(name)) return;
      if (!Object.keys(ids).length) return;
      deleteWhere_(name, function (r) { return !!r.id && ids[r.id] === true; });
    });
  } finally {
    try { flush_(); } finally { lock.releaseLock(); }
  }
}

/** Saves this run's id registry to the cache (only when it changed). Never throws: a cache hiccup must not fail tests. */
function saveTestRegistry_() {
  if (!TEST_CREATED_ || !TEST_REGISTRY_DIRTY_) return;
  try {
    CacheService.getScriptCache().put(TEST_REGISTRY_KEY, JSON.stringify(TEST_CREATED_), RC_CACHE_TTL_S);
    TEST_REGISTRY_DIRTY_ = false;
  } catch (e) {
    console.error('saveTestRegistry_: ' + e);
  }
}

/** The id registry of an earlier run that never reached its cleanup, or null. */
function loadTestRegistry_() {
  try {
    var v = JSON.parse(CacheService.getScriptCache().get(TEST_REGISTRY_KEY) || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (e) {
    return null;
  }
}

function clearTestRegistry_() {
  try { CacheService.getScriptCache().remove(TEST_REGISTRY_KEY); } catch (e) { console.error('clearTestRegistry_: ' + e); }
}

/**
 * Deletes every row matching pred in bulk: one deleteRows call per contiguous run, bottom-up so row numbers stay
 * valid (was one deleteRow per row — the slowest part of runTests).
 */
function deleteWhere_(name, pred) {
  var t = readTable_(name);
  var rows = t.rows.filter(pred).map(function (r) { return r._row; });   // ascending
  if (!rows.length) return 0;
  // Sheets refuses to delete every row under the frozen header, so keep spare rows below.
  if (t.sheet.getMaxRows() - rows.length < 2) t.sheet.insertRowsAfter(t.sheet.getMaxRows(), 50);
  var i = rows.length - 1;
  while (i >= 0) {
    var end = rows[i];
    var start = end;
    while (i > 0 && rows[i - 1] === start - 1) { i--; start--; }
    t.sheet.deleteRows(start, end - start + 1);
    i--;
  }
  return rows.length;
}
