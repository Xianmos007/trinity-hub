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
 * Part 2, Community Groups (Dec 10, 2026): cg* actions (see ACTIONS) over the Cg* tabs. Run setupCommunityGroups() once,
 *   set the Script Property CG_IMPORT_SHEET_ID to the old Community Groups Sheet's ID, then run importCommunityGroups()
 *   (safe to re-run). Roles grant access; group membership is only ever an explicit CgMembers row. No lessons/quizzes.
 */

/* ------------------------------------------------------------------ */
/* Config                                                               */
/* ------------------------------------------------------------------ */

var DEFAULT_APP_NAME = 'Trinity Hub';
var MAX_PAYLOAD_BYTES = 32 * 1024;

var CODE_TTL_MS = 10 * 60 * 1000;          // code valid 10 minutes
var CODE_MAX_TRIES = 5;                     // 5 tries per code
var CODE_MAX_PER_HOUR = 3;                  // 3 codes / email / hour
var CODE_RESEND_COOLDOWN_MS = 60 * 1000;    // 60-second resend cooldown
var CODE_PRUNE_AFTER_MS = 60 * 60 * 1000;   // prune Codes rows older than 1 hour

var DAY_MS = 24 * 60 * 60 * 1000;
var TOKEN_SLIDING_MS = 90 * DAY_MS;         // 90-day sliding lifetime
var TOKEN_ABSOLUTE_MS = 180 * DAY_MS;       // 180-day absolute lifetime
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
                      'createdAt', 'updatedAt', 'removedAt', 'legacyId'],
  CgPlacements:      ['id', 'householdId', 'groupId', 'status', 'addedBy', 'addedByName', 'createdAt', 'updatedAt',
                      'removedAt', 'legacyId'],
  CgGuests:          ['id', 'groupId', 'name', 'contact', 'area', 'sunday', 'usher', 'note', 'status', 'loggedBy',
                      'loggedByName', 'createdAt', 'updatedAt', 'deletedAt', 'legacyId'],
  CgGuide:           ['id', 'kind', 'title', 'subtitle', 'body', 'url', 'note', 'featured', 'order', 'createdBy',
                      'createdAt', 'updatedAt', 'deletedAt', 'legacyId'],
  CgLegacyLeaders:   ['legacyId', 'name', 'groupId', 'groupName', 'teamRole', 'wasAdmin', 'note', 'importedAt']
};
// Events.source: "" = added in the hub (manual), "planningcenter" = copied by syncPlanningCenter (read-only in the hub).
// Events.externalId: the Planning Center event instance id for synced rows, "" for manual rows.

/**
 * Tabs added after Step 2: created with headers on first use (ensureTab_), so a live 7-tab Sheet needs no initHub re-run.
 * (Community Groups tabs are also created by setupCommunityGroups(), which Cristian runs once from the editor.)
 */
var LAZY_TABS = { DesignRequests: true, Events: true, CgGroups: true, CgMembers: true, CgHouseholds: true,
  CgHouseholdPeople: true, CgPlacements: true, CgGuests: true, CgGuide: true, CgLegacyLeaders: true };

/**
 * Per-column cell caps for safeCell_ (default 2000). Only Community Groups guide pages need more: a guide page body is
 * a long reading (old lesson text). Every other column keeps the 2000-character cap exactly as before.
 */
var CELL_MAX = { CgGuide: { body: 20000 } };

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
  { key: 'shepherding',      title: 'Shepherding',      roles: ['elder'],                 state: 'soon' },
  { key: 'community_groups', title: 'Community Groups', roles: ['elder', 'group_leader'], state: 'built' },
  { key: 'design_requests',  title: 'Design requests',  roles: DESIGN_AREA_ROLES,         state: 'built' },
  { key: 'calendar',         title: 'Calendar',         roles: CALENDAR_AREA_ROLES,       state: 'built' },
  { key: 'journey_class',    title: 'Journey Class',    roles: ['elder'],                 state: 'soon' }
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
  revokeDevice:      function (p) { return revokeDevice_(p); },      // elder only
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
  cgListGuide:         function (p) { return cgListGuide_(p); },          // guide pages + materials (read-only)
  cgSaveGuide:         function (p) { return cgSaveGuide_(p); },          // elders
  cgDeleteGuide:       function (p) { return cgDeleteGuide_(p); },        // elders (soft)
  cgAdmin:             function (p) { return cgAdmin_(p); }               // elders: groups, assignments, guests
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
/* Part 2 test seam: in TEST_MODE importCommunityGroups_() reads these fake legacy tabs ([{name, values}]) instead of
   opening the old Community Groups Sheet. No other spreadsheet is ever opened by runTests. */
var TEST_CG_SOURCE = null;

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

/** requestCode {email} → always the same generic reply unless rate-limited/busy/invalid format. */
function requestCode_(p) {
  var email = normEmail_(p.email);
  if (!isEmail_(email)) return fail_('validation-error', 'Please enter a valid email address.');

  var emailHash = hmac_('email:' + email);
  var toSend = null;

  var result = withLock_(function () {
    var nowMs = nowMs_();
    var codes = readTable_('Codes');
    var mine = codes.rows.filter(function (r) { return r.emailHash === emailHash; });

    // Rate limit counted from Codes rows inside the lock (identical for known/unknown emails).
    var recent = mine.filter(function (r) { return nowMs - parseMs_(r.createdAt) < CODE_PRUNE_AFTER_MS; });
    var newest = 0;
    recent.forEach(function (r) { newest = Math.max(newest, parseMs_(r.createdAt)); });
    if (newest && nowMs - newest < CODE_RESEND_COOLDOWN_MS) {
      return fail_('rate-limited', 'Please wait a minute before asking for another code.',
        { retryAfterSec: Math.ceil((CODE_RESEND_COOLDOWN_MS - (nowMs - newest)) / 1000) });
    }
    if (recent.length >= CODE_MAX_PER_HOUR) {
      var oldest = Infinity;
      recent.forEach(function (r) { oldest = Math.min(oldest, parseMs_(r.createdAt)); });
      return fail_('rate-limited', 'Too many codes requested. Please try again later.',
        { retryAfterSec: Math.max(60, Math.ceil((oldest + CODE_PRUNE_AFTER_MS - nowMs) / 1000)) });
    }

    // Max 1 active code per email: invalidate any prior unused code.
    var nowIso = new Date(nowMs).toISOString();
    mine.forEach(function (r) {
      if (!r.usedAt) updateRow_(codes, r, { usedAt: nowIso });
    });

    // A Codes row is written for unknown emails too (code never sent), so the
    // rate limit — and therefore the reply — is the same whether or not the email exists.
    var person = findActivePersonByEmail_(email);
    var code = generateCode_();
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
    pruneCodes_(nowMs);
    if (person) toSend = code;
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

  return withLock_(function () {
    var nowMs = nowMs_();
    var nowIso = new Date(nowMs).toISOString();
    var codes = readTable_('Codes');
    var latest = null;
    codes.rows.forEach(function (r) {
      if (r.emailHash !== emailHash) return;
      if (!latest || parseMs_(r.createdAt) >= parseMs_(latest.createdAt)) latest = r;
    });

    if (!latest) return fail_('invalid-code', 'That code didn\'t match. Check your email and try again.');

    var tries = toInt_(latest.tries);
    if (latest.usedAt) {
      if (tries >= CODE_MAX_TRIES) return fail_('too-many-tries', 'Too many tries. Ask for a new code.');
      return fail_('code-expired', 'That code is no longer active. Ask for a new code.');
    }
    if (nowMs > parseMs_(latest.expiresAt)) {
      updateRow_(codes, latest, { usedAt: nowIso });
      pruneCodes_(nowMs);
      return fail_('code-expired', 'That code has expired. Ask for a new code.');
    }
    if (tries >= CODE_MAX_TRIES) {
      updateRow_(codes, latest, { usedAt: nowIso });
      pruneCodes_(nowMs);
      return fail_('too-many-tries', 'Too many tries. Ask for a new code.');
    }

    tries += 1;
    var match = safeEqual_(codeHash_(emailHash, latest.salt, code), latest.codeHash);
    if (!match) {
      if (tries >= CODE_MAX_TRIES) {
        updateRow_(codes, latest, { tries: tries, usedAt: nowIso });
        pruneCodes_(nowMs);
        return fail_('too-many-tries', 'Too many tries. Ask for a new code.');
      }
      updateRow_(codes, latest, { tries: tries });
      return fail_('invalid-code', 'That code didn\'t match. Check your email and try again.',
        { triesLeft: CODE_MAX_TRIES - tries });
    }

    // Correct code: one use only.
    updateRow_(codes, latest, { tries: tries, usedAt: nowIso });
    pruneCodes_(nowMs);

    var person = findActivePersonByEmail_(email);
    if (!person) {
      // Unknown or deactivated person: indistinguishable from a wrong code.
      return fail_('invalid-code', 'That code didn\'t match. Check your email and try again.');
    }

    var token = newToken_();
    appendRow_('Devices', {
      id: Utilities.getUuid(),
      tokenHash: hmac_('tok:' + token),
      personId: person.id,
      label: label,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      expiresAt: new Date(nowMs + TOKEN_SLIDING_MS).toISOString(),
      revoked: false
    });
    return { ok: true, token: token, me: publicMe_(person), areas: areasFor_(person) };
  });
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
  var name = cleanName_(p.name);
  if (!name) return fail_('validation-error', 'Please enter a name.', { field: 'name' });
  var email = normEmail_(p.email);
  if (!isEmail_(email)) return fail_('validation-error', 'Please enter a valid email address.', { field: 'email' });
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
    var clash = people.rows.some(function (r) {
      return (!row || r.id !== row.id) && normEmail_(r.email) === email;
    });
    if (clash) return fail_('validation-error', 'Someone already uses that email.', { field: 'email' });

    var now = isoNow_();
    if (isNew) {
      var id = Utilities.getUuid();
      var created = {
        id: id, name: name, email: email, roles: roles.join(','),
        active: p.active === undefined ? true : p.active, assignmentEmails: true, createdAt: now, updatedAt: now
      };
      appendRow_('People', created);
      log_(actor.person.id, 'person.add', 'person', id, id, 'roles=' + (roles.join(',') || 'none'));
      var fresh = findById_(readTable_('People').rows, id);
      return { ok: true, person: adminPerson_(fresh, [], actor.device.id), revokedDevices: 0 };
    }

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

/** revokeDevice {token, deviceId} (elder only) → {device, signedOutSelf}. */
function revokeDevice_(p) {
  var g = requireElder_(p);
  if (g.error) return g.error;
  var actor = g.auth;
  if (typeof p.deviceId !== 'string' || !p.deviceId) return fail_('validation-error', 'Unknown device.');
  return withLock_(function () {
    var devices = readTable_('Devices');
    var row = findById_(devices.rows, p.deviceId);
    if (!row) return fail_('not-found', 'That device was not found.');
    var already = bool_(row.revoked);
    if (!already) updateRow_(devices, row, { revoked: true });
    log_(actor.person.id, 'device.revoke', 'device', row.id, row.personId, already ? 'already revoked' : 'revoked');
    var out = publicDevice_(row);
    out.current = row.id === actor.device.id;
    return { ok: true, device: out, signedOutSelf: row.id === actor.device.id };
  });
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

function deviceExpired_(d, nowMs) {
  var created = parseMs_(d.createdAt);
  var expires = parseMs_(d.expiresAt);
  return !created || !expires || nowMs >= expires || nowMs >= created + TOKEN_ABSOLUTE_MS;
}

/** Admin view of a person (elders only): never includes token hashes. */
function adminPerson_(r, deviceRows, currentDeviceId) {
  var nowMs = nowMs_();
  var devices = deviceRows.filter(function (d) { return d.personId === r.id; }).map(function (d) {
    var o = publicDevice_(d);
    o.expired = deviceExpired_(d, nowMs);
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
 * http(s) URL without spaces (≤ 500 chars), ≤ 20 links, ≤ 2000 chars total. Returns the newline-joined text or null.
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
    if (lines[i].length > LINK_MAX || !/^https?:\/\/[^\s<>"'`]+$/i.test(lines[i])) return null;
  }
  var out = lines.join('\n');
  return out.length > LINKS_MAX ? null : out;
}

function splitLinks_(v) {
  return String(v == null ? '' : v).split('\n').map(function (s) { return s.trim(); })
    .filter(function (s) { return /^https?:\/\//i.test(s); });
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
    title: r.title,
    details: r.details,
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

/** deleteTask {token, id} → {project, tasks, deleted}. Owner or elder. Soft delete; cascades to the task's subtasks. */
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
var CG_TEAM_RANK = { leader: 0, support: 1, connector: 2, member: 3 };
var CG_PLACEMENT_STATUSES = ['committed', 'reached', 'notnow'];
var CG_GUEST_STATUSES = ['new', 'reached', 'came'];
var CG_GUIDE_KINDS = ['page', 'link'];                  // page = readable guide page; link = material (Drive / web link)
var CG_TABS = ['CgGroups', 'CgMembers', 'CgHouseholds', 'CgHouseholdPeople', 'CgPlacements', 'CgGuests', 'CgGuide',
  'CgLegacyLeaders'];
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
var CG_IMPORT_PROP = 'CG_IMPORT_SHEET_ID';              // Script Property: the OLD Community Groups Sheet's ID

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
  d.people = readTable_('People').rows;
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
    label: mine ? CG_MY_GROUP_LABEL : unq_(g.name)
  };
}

/** "Smith family" / "Pat Lee" + a short line, like the old app's entryName / entrySub. Contact only when allowed. */
function cgPublicHousehold_(hh, d, withContact) {
  var ppl = d.hhPeople[hh.id] || [];
  var kind = status_(hh.kind) === 'family' ? 'family' : 'person';
  var people = ppl.map(function (x) {
    var o = { name: unq_(x.name), child: bool_(x.isChild), age: unq_(x.age) };
    if (withContact) { o.phone = unq_(x.phone); o.email = unq_(x.email); }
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

/** Everything the group screen needs: header, team, placed families (with contact details) and new guests. */
function cgGroupDetail_(g, d) {
  cgLoadPlacements_(d);
  cgLoadGuests_(d);
  cgLoadHouseholds_(d);
  var placements = d.placements.filter(function (p) { return p.groupId === g.id && !!d.householdById[p.householdId]; })
    .map(function (p) {
      return {
        id: p.id, householdId: p.householdId, status: cgPlacementStatus_(p.status),
        addedByName: cgPersonName_(d, p.addedBy, unq_(p.addedByName)), addedAt: p.createdAt, updatedAt: p.updatedAt,
        household: cgPublicHousehold_(d.householdById[p.householdId], d, true)
      };
    }).sort(function (a, b) { return cgByName_(a.household, b.household); });
  var guests = d.guests.filter(function (x) { return x.groupId === g.id; })
    .map(function (x) { return cgPublicGuest_(x, d); }).sort(cgSortGuests_);
  return { group: cgGroupSummary_(g, d), placements: placements, guests: guests, isAdmin: d.elder };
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
 */
function cgListHouseholds_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.groupId)) return invalid_('Unknown group.');
  var d = cgLoad_(g.auth);
  var gr = d.groupById[p.groupId];
  if (!gr) return fail_('not-found', CG_GROUP_GONE);
  if (!cgCanSee_(d, gr.id)) return fail_('forbidden', CG_NOT_YOUR_GROUP);
  cgLoadPlacements_(d);
  cgLoadHouseholds_(d);
  var placed = {};
  d.placements.forEach(function (pl) { placed[pl.householdId] = pl; });
  var list = d.households.map(function (hh) {
    var o = cgPublicHousehold_(hh, d, false);
    var pl = placed[hh.id];
    o.placement = pl ? { placementId: pl.groupId === gr.id ? pl.id : '', groupId: pl.groupId,
      groupName: unq_(d.groupById[pl.groupId].name), here: pl.groupId === gr.id, status: cgPlacementStatus_(pl.status) } : null;
    return o;
  }).sort(function (a, b) { return (!!a.placement - !!b.placement) || cgByName_(a, b); });
  var available = list.filter(function (x) { return !x.placement; }).length;
  return { ok: true, groupId: gr.id, groupName: unq_(gr.name), households: list, total: list.length, available: available };
}

/* ---- people in a group ---- */

/** cgPlace {token, groupId, householdId} → group detail (+ placementId). A family can be in one live group at a time. */
function cgPlace_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.groupId)) return invalid_('Unknown group.');
  if (!cgIdOk_(p.householdId)) return invalid_('Unknown person or family.', 'householdId');
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    var gr = d.groupById[p.groupId];
    if (!gr) return fail_('not-found', CG_GROUP_GONE);
    if (!cgCanSee_(d, gr.id)) return fail_('forbidden', CG_NOT_YOUR_GROUP);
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
      var now = isoNow_();
      var row = cgAppend_(d, 'placementsT', 'CgPlacements', { id: Utilities.getUuid(), householdId: hh.id, groupId: gr.id,
        status: 'reached', addedBy: d.me, addedByName: '', createdAt: now, updatedAt: now, removedAt: '', legacyId: '' });
      placementId = row.id;
      log_(d.me, 'cg.place', 'cg', row.id, '', 'group=' + unq_(gr.name) + '; status=reached');
    }
    var out = cgGroupDetail_(gr, d);
    out.ok = true;
    out.placementId = placementId;
    return out;
  });
}

/** cgUpdatePlacement {token, id, status} or {token, id, remove: true} → group detail. Field-whitelisted. */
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
    if (!cgCanSee_(d, row.groupId)) return fail_('forbidden', CG_NOT_YOUR_GROUP);
    var gr = d.groupById[row.groupId];
    var now = isoNow_();
    if (remove) {
      updateRow_(d.placementsT, row, { removedAt: now, updatedAt: now });
      log_(d.me, 'cg.unplace', 'cg', row.id, '', 'group=' + unq_(gr.name));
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
 * Members of the group (and elders) log and edit guests. Handing a guest to another group (groupId change) is elders only.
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
      if (!cgCanSee_(d, target.id)) return fail_('forbidden', CG_NOT_YOUR_GROUP);
      var obj = { id: Utilities.getUuid(), groupId: target.id, status: status || 'new', loggedBy: d.me, loggedByName: '',
        createdAt: now, updatedAt: now, deletedAt: '', legacyId: '' };
      Object.keys(fields).forEach(function (k) { obj[k] = fields[k]; });
      row = cgAppend_(d, 'guestsT', 'CgGuests', obj);
      log_(d.me, 'cg.guest.add', 'cg', row.id, '', 'group=' + unq_(target.name));
    } else {
      row = findById_(d.guests, p.id);
      if (!row) return fail_('not-found', 'That guest was not found. They may have been deleted.');
      if (!cgCanSee_(d, row.groupId)) return fail_('forbidden', CG_NOT_YOUR_GROUP);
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

/** cgDeleteGuest {token, id} → group detail. Soft delete (deletedAt). Members of the guest's group and elders. */
function cgDeleteGuest_(p) {
  var g = requireCg_(p);
  if (g.error) return g.error;
  if (!cgIdOk_(p.id)) return invalid_('Unknown guest.');
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    cgLoadGuests_(d);
    var row = findById_(d.guests, p.id);
    if (!row) return fail_('not-found', 'That guest was not found. They may have been deleted.');
    if (!cgCanSee_(d, row.groupId)) return fail_('forbidden', CG_NOT_YOUR_GROUP);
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
  var meets = cleanLine_(meetsRaw, CG_FIELD_MAX);
  var area = cleanLine_(areaRaw, CG_FIELD_MAX);
  return withLock_(function () {
    var d = cgLoad_(g.auth);
    var selfId = isNew ? '' : p.id;
    var clash = d.liveGroups.some(function (x) {
      return x.id !== selfId && unq_(x.name).toLowerCase() === name.toLowerCase();
    });
    if (clash) return invalid_('Another group already has that name.', 'name');
    var now = isoNow_();
    var row;
    if (isNew) {
      var maxOrder = 0;
      d.groups.forEach(function (x) { maxOrder = Math.max(maxOrder, toInt_(x.order)); });
      row = cgAppend_(d, 'groupsT', 'CgGroups', { id: Utilities.getUuid(), name: name, meets: meets, area: area,
        order: maxOrder + 1, createdBy: d.me, createdAt: now, updatedAt: now, archivedAt: '', legacyId: '' });
      log_(d.me, 'cg.group.add', 'cg', row.id, '', 'name=' + name);
      // Deliberately no CgMembers row here: creating a group never makes anyone a member of it.
    } else {
      row = d.groupById[p.id];
      if (!row) return fail_('not-found', CG_GROUP_GONE);
      if (!cgCanEditDetails_(d, row.id)) return fail_('forbidden', CG_GROUP_EDIT_FORBIDDEN);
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
  return { ok: true, pages: pages, links: links, canEdit: elder };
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
 * Run ONCE from the editor (Run › setupCommunityGroups). Creates the 8 Community Groups tabs with their headers. Safe to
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
    var id = PropertiesService.getScriptProperties().getProperty(CG_IMPORT_PROP);
    console.log(id ? 'setupCommunityGroups: done. ' + CG_IMPORT_PROP + ' is set; next run importCommunityGroups.'
      : 'setupCommunityGroups: done. Next: Project Settings › Script properties › Add script property ' + CG_IMPORT_PROP +
        ' = the old Community Groups Sheet ID, then run importCommunityGroups.');
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
  return 'ok';
}

/**
 * Run from the editor (Run › importCommunityGroups) after setupCommunityGroups and after setting the Script Property
 * CG_IMPORT_SHEET_ID to the OLD Community Groups Sheet's ID (from its URL: /spreadsheets/d/<ID>/edit). Copies groups,
 * families/people, placements, new guests and materials into the Cg* tabs; old lessons become read-only guide pages
 * (quizzes and progress are not migrated). Old leaders go to CgLegacyLeaders as a checklist only — the import never
 * creates group memberships, People rows or roles, and never copies sign-in codes. Safe to re-run: rows are matched by
 * the old ID (upsert), and a row you have changed in the hub since it was imported is left alone.
 * Logs one summary line per tab.
 */
function importCommunityGroups() {
  var src;
  if (TEST_MODE) {
    src = TEST_CG_SOURCE || [];
  } else {
    var id = String(PropertiesService.getScriptProperties().getProperty(CG_IMPORT_PROP) || '').trim();
    if (!id) {
      console.log('importCommunityGroups: NOT run. Add the Script Property ' + CG_IMPORT_PROP + ' (Project Settings › ' +
        'Script properties) = the old Community Groups Sheet ID, then run importCommunityGroups again.');
      return { ok: false, skipped: true };
    }
    var old = SpreadsheetApp.openById(id);   // throws a clear Google error if the ID is wrong or not shared with you
    if (old.getId() === SpreadsheetApp.getActiveSpreadsheet().getId()) {
      throw new Error('importCommunityGroups: ' + CG_IMPORT_PROP + ' is this hub Sheet. Use the OLD Community Groups Sheet ID.');
    }
    src = old.getSheets().map(function (sh) { return { name: sh.getName(), values: sh.getDataRange().getValues() }; });
  }
  if (!ensureCgTabs_()) throw new Error('importCommunityGroups: the hub is busy, try again in a minute.');
  var r = withLock_(function () { return cgImport_(src); });
  if (!r.ok) throw new Error('importCommunityGroups: the hub is busy, nothing imported; try again in a minute.');
  r.lines.forEach(function (l) { console.log('importCommunityGroups: ' + l); });
  return r;
}

/* Legacy tab names (normalized: lower-case letters and digits only) → old collection. */
var CG_LEGACY_ALIASES = {
  groups: ['groups', 'group', 'cggroups', 'communitygroups'],
  leaders: ['leaders', 'leader', 'groupleaders'],
  pool: ['pool', 'people', 'families', 'family', 'households', 'household', 'roster'],
  placements: ['placements', 'placement'],
  guests: ['guests', 'guest', 'newguests'],
  materials: ['materials', 'material', 'files', 'resources'],
  lessons: ['lessons', 'lesson', 'guide', 'guides'],
  progress: ['progress', 'lessonprogress'],
  config: ['config', 'settings', 'configuration']
};
/* Fields the import maps, per old collection (normalized). Anything else is reported as a skipped column. */
var CG_LEGACY_FIELDS = {
  groups: ['name', 'meets', 'area', 'order'],
  leaders: ['name', 'groupid', 'teamrole', 'isadmin'],
  pool: ['kind', 'last', 'lastname', 'people', 'own', 'adultchild', 'from', 'status', 'name', 'phone', 'email'],
  placements: ['groupid', 'status', 'by', 'at', 'householdid', 'poolid', 'entryid'],
  guests: ['groupid', 'name', 'contact', 'area', 'sunday', 'usher', 'note', 'status', 'by', 'at'],
  materials: ['title', 'note', 'url', 'assetid', 'featured', 'by', 'at'],
  lessons: ['title', 'sub', 'subtitle', 'body', 'order'],
  progress: [],
  config: []
};
/* Read on purpose but never copied (reported with the reason). */
var CG_LEGACY_DROPPED = {
  leaders: { code: 'old sign-in code', codehash: 'old sign-in code', hascode: 'old sign-in code', salt: 'old sign-in code',
    pin: 'old sign-in code', owneronly: 'old sign-in setting', active: 'old sign-in setting' },
  lessons: { quiz: 'quiz (no quizzes in the hub)', minutes: 'lesson length (no lessons in the hub)' }
};
var CG_LEGACY_ID_COLS = ['id', 'key', 'docid', 'documentid'];
var CG_LEGACY_COLL_COLS = ['collection', 'coll', 'col', 'kind', 'type', 'path'];
var CG_LEGACY_JSON_COLS = { data: 1, json: 1, doc: 1, value: 1, payload: 1, fields: 1 };

function cgNorm_(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function cgLegacyCollection_(name) {
  var n = cgNorm_(String(name == null ? '' : name).split('/')[0]);
  var keys = Object.keys(CG_LEGACY_ALIASES);
  for (var i = 0; i < keys.length; i++) if (CG_LEGACY_ALIASES[keys[i]].indexOf(n) !== -1) return keys[i];
  return '';
}

/** Raw cell → trimmed text (Dates → ISO, objects → JSON). */
function cgText_(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v).trim();
}

function cgFlag_(v) {
  return v === true || /^(true|yes|y|1)$/i.test(cgText_(v));
}

/** Old date → YYYY-MM-DD in the hub timezone ('' if none). */
function cgOldYmd_(v, tz) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  var s = cgText_(v).slice(0, 10);
  return validYmd_(s) ? s : '';
}

/** Old timestamp (Date, ISO text, or epoch ms) → UTC ISO ('' if none). */
function cgOldIso_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v === 'number' && v > 1e11) return new Date(v).toISOString();
  var ms = parseMs_(cgText_(v));
  return ms ? new Date(ms).toISOString() : '';
}

/** First non-blank field among names (normalized). */
function cgField_(rec, names) {
  for (var i = 0; i < names.length; i++) {
    var v = rec.f[cgNorm_(names[i])];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return '';
}

/** Stable hub id for an imported row: prefix + SHA-256 of (prefix + old id). Same old row → same hub row on every run. */
function cgLegacyHubId_(prefix, legacyId) {
  return prefix + '-' + bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    prefix + ':' + legacyId, Utilities.Charset.UTF_8)).slice(0, 24);
}

/**
 * Reads the old Sheet defensively. Accepts (a) one tab per collection with flat columns, (b) one tab per collection with
 * an id column plus a JSON column (data/json/doc/value), or (c) one shared tab with a collection column (collection /
 * kind / type / path "groups/abc"). Columns are matched by header name. Returns {coll: [{id, f}]} plus report lines.
 */
function cgReadLegacy_(src) {
  var out = {};
  var seen = {};
  Object.keys(CG_LEGACY_ALIASES).forEach(function (k) { out[k] = []; seen[k] = {}; });
  var lines = [];
  var noId = {};
  (src || []).forEach(function (tab) {
    var values = tab.values || [];
    var tabColl = cgLegacyCollection_(tab.name);
    if (!values.length || values.length < 2) { lines.push('old tab "' + tab.name + '": empty, skipped.'); return; }
    var hn = values[0].map(cgNorm_);
    var idCol = -1;
    CG_LEGACY_ID_COLS.forEach(function (c) { if (idCol === -1 && hn.indexOf(c) !== -1) idCol = hn.indexOf(c); });
    var collCol = -1;
    if (!tabColl) CG_LEGACY_COLL_COLS.forEach(function (c) { if (collCol === -1 && hn.indexOf(c) !== -1) collCol = hn.indexOf(c); });
    if (!tabColl && collCol === -1) {
      lines.push('old tab "' + tab.name + '": not a Community Groups collection, skipped (nothing read).');
      return;
    }
    var unknownColl = 0;
    for (var r = 1; r < values.length; r++) {
      var row = values[r];
      if (!row.some(function (v) { return cgText_(v) !== ''; })) continue;
      var coll = tabColl || cgLegacyCollection_(row[collCol]);
      if (!coll) { unknownColl++; continue; }
      var f = {};
      var jsonCols = [];
      hn.forEach(function (h, i) {
        if (!h || i === idCol || i === collCol) return;
        if (CG_LEGACY_JSON_COLS[h]) { jsonCols.push(i); return; }
        f[h] = row[i];
        seen[coll][h] = true;
      });
      jsonCols.forEach(function (i) {
        var v = row[i];
        var obj = null;
        if (typeof v === 'string' && /^\s*\{/.test(v)) { try { obj = JSON.parse(v); } catch (e) { obj = null; } }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { f[hn[i]] = v; seen[coll][hn[i]] = true; return; }
        Object.keys(obj).forEach(function (k) {
          var nk = cgNorm_(k);
          if (!nk) return;
          if (f[nk] === undefined || f[nk] === '') f[nk] = obj[k];
          seen[coll][nk] = true;
        });
      });
      var id = idCol === -1 ? '' : cgText_(row[idCol]);
      if (!id && collCol !== -1 && /\//.test(cgText_(row[collCol]))) id = cgText_(row[collCol]).split('/').slice(1).join('/');
      if (!id && f.id !== undefined) id = cgText_(f.id);
      delete f.id;
      if (coll === 'config' || coll === 'progress') { out[coll].push({ id: id, f: f }); continue; }
      if (!id) { noId[coll] = (noId[coll] || 0) + 1; continue; }
      out[coll].push({ id: id.slice(0, 200), f: f });
    }
    if (unknownColl) lines.push('old tab "' + tab.name + '": ' + unknownColl + ' rows of other collections skipped.');
  });
  Object.keys(out).forEach(function (coll) {
    var known = CG_LEGACY_FIELDS[coll] || [];
    var dropped = CG_LEGACY_DROPPED[coll] || {};
    var skipped = [];
    var reasons = [];
    Object.keys(seen[coll]).forEach(function (h) {
      if (h === 'id' || known.indexOf(h) !== -1) return;
      if (dropped[h]) reasons.push(h + ' (' + dropped[h] + ')');
      else skipped.push(h);
    });
    if (reasons.length) lines.push('old ' + coll + ': not migrated on purpose: ' + reasons.join(', ') + '.');
    if (skipped.length) lines.push('old ' + coll + ': unknown columns skipped: ' + skipped.join(', ') + '.');
    if (noId[coll]) lines.push('old ' + coll + ': ' + noId[coll] + ' rows without an id skipped.');
  });
  return { data: out, lines: lines };
}

/**
 * Upsert helper. index = {legacyId: row}. desired = full row object (minus id/createdAt/updatedAt for existing rows).
 * New → queued for one bulk append. Existing → updated only if never edited in the hub (createdAt === updatedAt) or
 * `always` (reference data with no hub edit path). Hub-side state columns (archivedAt, deletedAt, removedAt) are never
 * touched on an existing row, so a re-run never brings back something removed in the hub.
 */
function cgUpsert_(table, index, legacyId, desired, counts, inserts, always) {
  var row = index[legacyId];
  if (!row) {
    inserts.push(desired);
    index[legacyId] = desired;   // later records with the same old id update the queued object instead
    counts.added++;
    return desired;
  }
  if (!row._row) {                // queued in this run (duplicate old id): last one wins
    Object.keys(desired).forEach(function (k) { if (k !== 'id' && k !== 'createdAt') row[k] = desired[k]; });
    return row;
  }
  var state = { id: 1, createdAt: 1, updatedAt: 1, archivedAt: 1, deletedAt: 1, removedAt: 1, legacyId: 1, importedAt: 1 };
  var patch = {};
  Object.keys(desired).forEach(function (k) {
    if (state[k]) return;
    var s = safeCell_(desired[k], cellMax_(table.name, k));
    var cur = String(row[k] == null ? '' : row[k]);
    if (cur !== s && cur !== s.replace(/^'/, '')) patch[k] = desired[k];
  });
  if (!Object.keys(patch).length) { counts.unchanged++; return row; }
  if (!always && row.createdAt && row.updatedAt && row.createdAt !== row.updatedAt) { counts.kept++; return row; }
  updateRow_(table, row, patch);
  counts.updated++;
  return row;
}

/**
 * The import itself (inside the lock). src = [{name, values}]. Returns {ok, counts, lines}. Never creates People rows,
 * roles or CgMembers rows; never copies sign-in codes; lessons only ever become read-only guide pages.
 */
function cgImport_(src) {
  var tz = hubTimezone_();
  var now = isoNow_();
  var read = cgReadLegacy_(src);
  var L = read.data;
  var lines = read.lines.slice();
  var counts = {};
  var mk = function (name) { counts[name] = { read: 0, added: 0, updated: 0, unchanged: 0, kept: 0, skipped: 0 }; return counts[name]; };
  var byLegacy = function (t) {
    var ix = {};
    t.rows.forEach(function (r) { if (r.legacyId) ix[String(r.legacyId).replace(/^'/, '')] = r; });
    return ix;
  };

  // Groups.
  var groupsT = readTable_('CgGroups');
  var gIx = byLegacy(groupsT);
  var gC = mk('CgGroups');
  var gIns = [];
  var groupHub = {};       // old group id → hub group row
  L.groups.forEach(function (rec, i) {
    gC.read++;
    var name = cleanLine_(cgText_(cgField_(rec, ['name'])), CG_GROUP_NAME_MAX) || 'Unnamed group';
    var order = toInt_(cgField_(rec, ['order'])) || i + 1;
    var row = cgUpsert_(groupsT, gIx, rec.id, { id: cgLegacyHubId_('cgg', rec.id), name: name,
      meets: cleanLine_(cgText_(cgField_(rec, ['meets'])), CG_FIELD_MAX), area: cleanLine_(cgText_(cgField_(rec, ['area'])), CG_FIELD_MAX),
      order: order, createdBy: '', createdAt: now, updatedAt: now, archivedAt: '', legacyId: rec.id }, gC, gIns, false);
    groupHub[rec.id] = row;
  });
  appendRows_('CgGroups', gIns);

  // Old leaders: names + flags for Cristian's checklist only. Never People rows, roles, memberships or codes.
  var leaderName = {};
  var llT = readTable_('CgLegacyLeaders');
  var llIx = byLegacy(llT);
  var llC = mk('CgLegacyLeaders');
  var llIns = [];
  var ambiguous = 0;
  L.leaders.forEach(function (rec) {
    llC.read++;
    var name = cleanLine_(cgText_(cgField_(rec, ['name'])), NAME_MAX);
    leaderName[rec.id] = name;
    var oldGroup = cgText_(cgField_(rec, ['groupId']));
    var hubGroup = oldGroup ? groupHub[oldGroup] : null;
    var wasAdmin = cgFlag_(cgField_(rec, ['isAdmin']));
    var role = status_(cgText_(cgField_(rec, ['teamRole'])));
    role = ['leader', 'support', 'connector'].indexOf(role) === -1 ? (hubGroup ? 'leader' : '') : role;
    var note;
    if (wasAdmin && hubGroup) {
      ambiguous++;
      note = 'Ambiguous: admin AND in a group in the old app. Not assigned. Assign them in Groups admin only if they really belong to this group.';
    } else if (hubGroup) {
      note = 'Not assigned automatically. Add them in People and roles (Group leader role), then assign them in Groups admin.';
    } else if (wasAdmin) {
      note = 'Admin with no group. Give them the Elder role if they should be an admin; no group needed.';
    } else {
      note = oldGroup ? 'Their old group was not found in the old data.' : 'No group in the old app.';
    }
    var desired = { legacyId: rec.id, name: name, groupId: hubGroup ? hubGroup.id : '', groupName: hubGroup ? unq_(hubGroup.name) : '',
      teamRole: role, wasAdmin: wasAdmin, note: note, importedAt: now };
    if (llIx[rec.id] && llIx[rec.id]._row) {
      var cur = llIx[rec.id];
      var patch = {};
      ['name', 'groupId', 'groupName', 'teamRole', 'wasAdmin', 'note'].forEach(function (k) {
        if (!sameCell_(cur[k], desired[k])) patch[k] = desired[k];
      });
      if (Object.keys(patch).length) { patch.importedAt = now; updateRow_(llT, cur, patch); llC.updated++; } else llC.unchanged++;
    } else if (!llIx[rec.id]) {
      llIns.push(desired);
      llIx[rec.id] = desired;
      llC.added++;
    }
  });
  appendRows_('CgLegacyLeaders', llIns);
  if (ambiguous) {
    lines.push('ATTENTION: ' + ambiguous + ' old leader(s) were admins AND in a group. No membership was created for them; ' +
      'see CgLegacyLeaders and assign only the ones who really belong to a group.');
  }

  // Families / people (reference data from the old app's Planning Center pool: always refreshed).
  var hhT = readTable_('CgHouseholds');
  var hpT = readTable_('CgHouseholdPeople');
  var hhIx = byLegacy(hhT);
  var hpIx = byLegacy(hpT);
  var hhC = mk('CgHouseholds');
  var hpC = mk('CgHouseholdPeople');
  var hhIns = [];
  var hpIns = [];
  var hhHub = {};
  L.pool.forEach(function (rec) {
    hhC.read++;
    var people = cgField_(rec, ['people']);
    if (typeof people === 'string' && /^\s*\[/.test(people)) { try { people = JSON.parse(people); } catch (e) { people = null; } }
    if (!Array.isArray(people)) {
      var single = cleanLine_(cgText_(cgField_(rec, ['name'])), NAME_MAX);
      people = single ? [{ name: single, phone: cgText_(cgField_(rec, ['phone'])), email: cgText_(cgField_(rec, ['email'])) }] : [];
    }
    people = people.filter(function (x) { return x && typeof x === 'object' && cleanLine_(cgText_(x.name), NAME_MAX); });
    var last = cleanLine_(cgText_(cgField_(rec, ['last', 'lastName'])), NAME_MAX);
    if (!people.length && !last) { hhC.skipped++; return; }
    var kind = status_(cgText_(cgField_(rec, ['kind']))) === 'family' ? 'family' : 'person';
    var row = cgUpsert_(hhT, hhIx, rec.id, { id: cgLegacyHubId_('cgh', rec.id), kind: kind, lastName: last,
      status: cleanLine_(cgText_(cgField_(rec, ['status'])), 20), ownHousehold: cgFlag_(cgField_(rec, ['own'])),
      adultChild: cgFlag_(cgField_(rec, ['adultChild'])), fromHousehold: cleanLine_(cgText_(cgField_(rec, ['from'])), NAME_MAX),
      createdAt: now, updatedAt: now, removedAt: '', legacyId: rec.id }, hhC, hhIns, true);
    hhHub[rec.id] = row;
    people.forEach(function (x, i) {
      hpC.read++;
      var key = rec.id + '#' + i;
      cgUpsert_(hpT, hpIx, key, { id: cgLegacyHubId_('cghp', key), householdId: row.id,
        name: cleanLine_(cgText_(x.name), NAME_MAX), isChild: cgFlag_(x.kid) || cgFlag_(x.child),
        age: cleanLine_(cgText_(x.age), 10), phone: cleanLine_(cgText_(x.phone), 40), email: cleanLine_(cgText_(x.email), 254),
        order: i + 1, createdAt: now, updatedAt: now, removedAt: '', legacyId: key }, hpC, hpIns, true);
    });
    // People who left this family in the old data since the last import: soft-remove their extra rows.
    hpT.rows.forEach(function (x) {
      var lid = String(x.legacyId || '').replace(/^'/, '');
      var hash = lid.lastIndexOf('#');
      if (hash === -1 || lid.slice(0, hash) !== rec.id || x.removedAt) return;
      if (toInt_(lid.slice(hash + 1)) >= people.length) { updateRow_(hpT, x, { removedAt: now }); hpC.updated++; }
    });
  });
  appendRows_('CgHouseholds', hhIns);
  appendRows_('CgHouseholdPeople', hpIns);

  // Placements (old ids are the family's pool id). Explicit placements only.
  var plT = readTable_('CgPlacements');
  var plIx = byLegacy(plT);
  var plC = mk('CgPlacements');
  var plIns = [];
  var liveGroupIds = {};
  groupsT.rows.concat(gIns).forEach(function (gr) { if (gr.id && !gr.archivedAt) liveGroupIds[gr.id] = true; });
  var takenBy = {};        // hub household id → a live placement not from this old row
  plT.rows.forEach(function (x) {
    if (x.id && !x.removedAt && liveGroupIds[x.groupId]) takenBy[x.householdId] = String(x.legacyId || '').replace(/^'/, '') || '(hub)';
  });
  L.placements.forEach(function (rec) {
    plC.read++;
    var hhLegacy = cgText_(cgField_(rec, ['householdId', 'poolId', 'entryId'])) || rec.id;
    var hh = hhHub[hhLegacy] || hhIx[hhLegacy];
    var gr = groupHub[cgText_(cgField_(rec, ['groupId']))];
    if (!hh || !gr) { plC.skipped++; return; }
    if (takenBy[hh.id] && takenBy[hh.id] !== rec.id) { plC.skipped++; return; }
    var st = status_(cgText_(cgField_(rec, ['status'])));
    var at = cgOldIso_(cgField_(rec, ['at'])) || now;
    cgUpsert_(plT, plIx, rec.id, { id: cgLegacyHubId_('cgp', rec.id), householdId: hh.id, groupId: gr.id,
      status: CG_PLACEMENT_STATUSES.indexOf(st) === -1 ? 'reached' : st, addedBy: '',
      addedByName: leaderName[cgText_(cgField_(rec, ['by']))] || '', createdAt: at, updatedAt: at, removedAt: '',
      legacyId: rec.id }, plC, plIns, false);
    takenBy[hh.id] = rec.id;
  });
  appendRows_('CgPlacements', plIns);

  // New guests.
  var guT = readTable_('CgGuests');
  var guIx = byLegacy(guT);
  var guC = mk('CgGuests');
  var guIns = [];
  L.guests.forEach(function (rec) {
    guC.read++;
    var gr = groupHub[cgText_(cgField_(rec, ['groupId']))];
    var name = cleanLine_(cgText_(cgField_(rec, ['name'])), CG_FIELD_MAX);
    if (!gr || !name) { guC.skipped++; return; }
    var st = status_(cgText_(cgField_(rec, ['status'])));
    var at = cgOldIso_(cgField_(rec, ['at'])) || now;
    cgUpsert_(guT, guIx, rec.id, { id: cgLegacyHubId_('cgu', rec.id), groupId: gr.id, name: name,
      contact: cleanLine_(cgText_(cgField_(rec, ['contact'])), CG_CONTACT_MAX), area: cleanLine_(cgText_(cgField_(rec, ['area'])), CG_FIELD_MAX),
      sunday: cgOldYmd_(cgField_(rec, ['sunday']), tz), usher: cleanLine_(cgText_(cgField_(rec, ['usher'])), CG_FIELD_MAX),
      note: cleanText_(cgText_(cgField_(rec, ['note'])), CG_NOTE_MAX), status: CG_GUEST_STATUSES.indexOf(st) === -1 ? 'new' : st,
      loggedBy: '', loggedByName: leaderName[cgText_(cgField_(rec, ['by']))] || '', createdAt: at, updatedAt: at, deletedAt: '',
      legacyId: rec.id }, guC, guIns, false);
  });
  appendRows_('CgGuests', guIns);

  // Guide: materials → links; lessons → read-only pages (title, subtitle, body, order). No quiz, no progress.
  var gdT = readTable_('CgGuide');
  var gdIx = byLegacy(gdT);
  var mC = mk('CgGuide (materials)');
  var lC = mk('CgGuide (lesson text → guide pages)');
  var gdIns = [];
  var needLink = 0;
  L.materials.forEach(function (rec) {
    mC.read++;
    var title = cleanLine_(cgText_(cgField_(rec, ['title'])), CG_GUIDE_TITLE_MAX);
    if (!title) { mC.skipped++; return; }
    var url = cgText_(cgField_(rec, ['url']));
    if (!/^https:\/\/[^\s<>"'`]+$/i.test(url) || url.length > LINK_MAX) url = '';
    if (!url) needLink++;
    var at = cgOldIso_(cgField_(rec, ['at'])) || now;
    var lid = 'material:' + rec.id;
    cgUpsert_(gdT, gdIx, lid, { id: cgLegacyHubId_('cgm', rec.id), kind: 'link', title: title, subtitle: '', body: '',
      url: url, note: cleanLine_(cgText_(cgField_(rec, ['note'])), CG_GUIDE_SUB_MAX), featured: cgFlag_(cgField_(rec, ['featured'])),
      order: 0, createdBy: '', createdAt: at, updatedAt: at, deletedAt: '', legacyId: lid }, mC, gdIns, false);
  });
  var quizzes = 0;
  var cut = 0;
  L.lessons.forEach(function (rec, i) {
    lC.read++;
    var title = cleanLine_(cgText_(cgField_(rec, ['title'])), CG_GUIDE_TITLE_MAX);
    var bodyRaw = cgText_(cgField_(rec, ['body']));
    if (!title || !bodyRaw) { lC.skipped++; return; }
    if (rec.f.quiz !== undefined && rec.f.quiz !== '' && rec.f.quiz !== null) quizzes++;
    if (bodyRaw.length > CG_BODY_MAX) cut++;
    var lid = 'lesson:' + rec.id;
    cgUpsert_(gdT, gdIx, lid, { id: cgLegacyHubId_('cgl', rec.id), kind: 'page', title: title,
      subtitle: cleanLine_(cgText_(cgField_(rec, ['sub', 'subtitle'])), CG_GUIDE_SUB_MAX), body: cleanText_(bodyRaw, CG_BODY_MAX),
      url: '', note: '', featured: false, order: toInt_(cgField_(rec, ['order'])) || i + 1, createdBy: '', createdAt: now,
      updatedAt: now, deletedAt: '', legacyId: lid }, lC, gdIns, false);
  });
  appendRows_('CgGuide', gdIns);
  if (needLink) lines.push('ATTENTION: ' + needLink + ' material(s) were uploaded files (or had no https link) in the old app. ' +
    'They are shown to elders only, marked "Needs a link": share each file from Google Drive and paste the link.');
  if (L.lessons.length) lines.push('Old lessons: ' + lC.read + ' read; their text became read-only guide pages. ' +
    quizzes + ' quiz set(s) were dropped; lesson progress was not imported' + (cut ? '; ' + cut + ' long text(s) were cut at ' + CG_BODY_MAX + ' characters' : '') + '.');
  if (L.progress.length) lines.push('Old lesson progress: ' + L.progress.length + ' row(s) not imported (no lessons in the hub).');
  if (L.config.length) lines.push('Old config: ' + L.config.length + ' row(s) not imported (the hub has its own settings).');

  var summary = Object.keys(counts).map(function (k) {
    var c = counts[k];
    return k + ': ' + c.read + ' read → ' + c.added + ' added, ' + c.updated + ' updated, ' + c.unchanged + ' unchanged, ' +
      c.kept + ' kept (changed in the hub), ' + c.skipped + ' skipped';
  });
  return { ok: true, counts: counts, lines: summary.concat(lines) };
}

/* ------------------------------------------------------------------ */
/* Auth                                                                 */
/* ------------------------------------------------------------------ */

/**
 * authenticate(token) → {person, roles, device} or null.
 * Joins Devices + People: not revoked, not expired (sliding + absolute), person active.
 * Fresh roles every call. lastSeenAt/expiresAt touched at most once per 24h (lock-free otherwise).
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
  var expiresMs = parseMs_(device.expiresAt);
  if (!createdMs || !expiresMs) return null;
  if (nowMs >= expiresMs || nowMs >= createdMs + TOKEN_ABSOLUTE_MS) return null;

  var person = null;
  readTable_('People').rows.forEach(function (r) { if (r.id === device.personId) person = r; });
  if (!person || !bool_(person.active)) return null;

  var lastSeenMs = parseMs_(device.lastSeenAt);
  if (!lastSeenMs || nowMs - lastSeenMs >= TOKEN_TOUCH_MS) {
    var lock = scriptLock_(LOCK_WAIT_MS);
    if (lock) {
      try {
        var fresh = readTable_('Devices');
        var row = null;
        fresh.rows.forEach(function (r) { if (r.id === device.id) row = r; });
        if (row && !bool_(row.revoked)) {
          updateRow_(fresh, row, {
            lastSeenAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(Math.min(nowMs + TOKEN_SLIDING_MS, createdMs + TOKEN_ABSOLUTE_MS)).toISOString()
          });
        }
      } finally {
        try { flush_(); } finally { lock.releaseLock(); }
      }
    }
    // If the lock is busy, skip the touch; it will happen on a later call.
  }

  return { person: person, roles: parseRoles_(person.roles), device: device };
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
  return r;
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
}

/** Writes patch fields onto an existing row (and mirrors them on the in-memory row object). */
function updateRow_(table, row, patch) {
  Object.keys(patch).forEach(function (k) {
    var col = table.headers.indexOf(k);
    if (col === -1) throw new Error('updateRow_: unknown column ' + k);
    var val = safeCell_(patch[k], cellMax_(table.name, k));
    table.sheet.getRange(row._row, col + 1).setNumberFormat('@').setValue(val);
    row[k] = val;
  });
}

/** Deletes Codes rows older than 1 hour (bottom-up so row numbers stay valid). Call inside the lock. */
function pruneCodes_(nowMs) {
  var codes = readTable_('Codes');
  for (var i = codes.rows.length - 1; i >= 0; i--) {
    var r = codes.rows[i];
    var created = parseMs_(r.createdAt);
    if (created && nowMs - created > CODE_PRUNE_AFTER_MS) codes.sheet.deleteRow(r._row);
  }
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

function runTests() {
  authSalt_(); // fail early if initHub has not run
  Object.keys(LAZY_TABS).forEach(function (name) {
    if (!ensureTab_(name)) throw new Error('runTests: busy creating tab ' + name + ', try again.');
  });
  Object.keys(TABS).forEach(getSheet_);

  // Speed fix (Dec 10, 2026): hold the real script lock ONCE for the whole run. While TEST_MODE is on, the per-call
  // lock and flush wrappers are no-ops (scriptLock_ / flush_), and the app's live calls simply wait or get "busy".
  var runLock = LockService.getScriptLock();
  if (!runLock.tryLock(30000)) throw new Error('runTests: the hub is busy right now; try again in a minute.');

  TEST_MODE = true;
  sentEmails = [];
  TEST_CLOCK_OFFSET_MS = 0;
  var results = [];

  // Each result is logged as soon as it is known, so progress shows in the execution log while the suite runs.
  function check(name, cond, detail) {
    var r = { name: name, pass: !!cond, detail: cond ? '' : JSON.stringify(detail) };
    results.push(r);
    Logger.log((r.pass ? 'PASS  ' : 'FAIL  ') + r.name + (r.pass ? '' : '  ' + r.detail));
  }
  function advance(ms) { TEST_CLOCK_OFFSET_MS += ms; }
  function lastCodeFor(email) {
    for (var i = sentEmails.length - 1; i >= 0; i--) {
      if (sentEmails[i].to === email) {
        var m = /code: (\d{6})/.exec(sentEmails[i].body);
        return m ? m[1] : null;
      }
    }
    return null;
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

  try {
    cleanupTestData_();
    var now = isoNow_();
    [
      { id: TEST_PREFIX + 'pA', name: TEST_PREFIX + 'Member A', email: emailA, roles: '' },
      { id: TEST_PREFIX + 'pB', name: TEST_PREFIX + 'Member B', email: emailB, roles: 'design' },
      { id: TEST_PREFIX + 'pC', name: TEST_PREFIX + 'Elder C', email: emailC, roles: 'elder' },
      { id: TEST_PREFIX + 'pD', name: TEST_PREFIX + 'Member D', email: emailD, roles: '' }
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
    advance(CODE_RESEND_COOLDOWN_MS + 1000);

    // 6. Revoked token rejected.
    var tokB = rNew.token;
    var meB = me_({ token: tokB });
    check('valid token accepted by me', meB.ok && meB.me.email === emailB, meB);
    var so = signOut_({ token: tokB });
    var meB2 = me_({ token: tokB });
    check('signOut revokes server-side', so.ok, so);
    check('revoked token rejected', !meB2.ok && meB2.error === 'signed-out', meB2);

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
    var rvLogs = devN1 ? readTable_('Log').rows.filter(function (r) { return r.targetId === devN1.id; }) : [];
    check('revokeDevice logged as targetType device', rvLogs.length === 1 && rvLogs[0].targetType === 'device' &&
      rvLogs[0].affectedPersonId === n1Id, rvLogs);
    check('revokeDevice on unknown id → not-found', revokeDevice_({ token: tokP1, deviceId: TEST_PREFIX + 'ghost' }).error === 'not-found');

    /* ---------------- Part 4: Projects invitation-only, Design requests, Calendar ---------------- */
    var pG = TEST_PREFIX + 'pG', pDs = TEST_PREFIX + 'pDs', pDs2 = TEST_PREFIX + 'pDs2';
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
      keysOf(me_({ token: tokE }).areas) === 'projects,updates,shepherding,community_groups,design_requests,calendar,journey_class');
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

    /* ---------------- Part 2: Community Groups ---------------- */
    // Live Cg* rows may exist (after the real import): every check below is relative to __test__ rows only.
    var cE1 = TEST_PREFIX + 'cgE1', cE2 = TEST_PREFIX + 'cgE2', cE3 = TEST_PREFIX + 'cgE3', cL1 = TEST_PREFIX + 'cgL1';
    var cL2 = TEST_PREFIX + 'cgL2', cGL0 = TEST_PREFIX + 'cgGL0', cNo = TEST_PREFIX + 'cgNo', cOff = TEST_PREFIX + 'cgOff';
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
    check('cg: test people signed in', !!(tkE1 && tkE2 && tkE3 && tkL1 && tkL2 && tkGL0 && tkNo));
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
    check('cg: elder assigns leaders / support / plain members',
      mL1.ok && mE2.ok && mL2.ok && mE3.ok && mNo.ok && mL1.member.teamRole === 'leader' && mL2.member.teamRole === 'support' &&
      mE3.member.teamRole === 'member', [mL1, mE2, mL2, mE3]);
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

    // Families: picker (no contact details), place, status, remove, one group at a time. Fixture via the import.
    TEST_CG_SOURCE = [
      { name: 'groups', values: [['id', 'name', 'meets', 'area', 'order', 'color'],
        [TEST_PREFIX + 'og1', TEST_PREFIX + 'Old North', 'Fri 7pm', 'Old area', 1, 'blue'],
        [TEST_PREFIX + 'og2', TEST_PREFIX + 'Old South', 'Sat 9am', '', 2, 'red']] },
      { name: 'Leaders', values: [['id', 'name', 'groupId', 'teamRole', 'isAdmin', 'code'],
        [TEST_PREFIX + 'ol1', TEST_PREFIX + 'Old Leader', TEST_PREFIX + 'og1', 'leader', false, '123456'],
        [TEST_PREFIX + 'ol2', TEST_PREFIX + 'Old Admin', TEST_PREFIX + 'og2', 'leader', true, '654321'],
        [TEST_PREFIX + 'ol3', TEST_PREFIX + 'Old Owner', '', '', true, '111111']] },
      { name: 'pool', values: [['id', 'data'],
        [TEST_PREFIX + 'oh1', JSON.stringify({ kind: 'family', last: TEST_PREFIX + 'Rivera', people: [
          { name: TEST_PREFIX + 'Ana Rivera', phone: '555-0100', email: 'ana@example.test' },
          { name: TEST_PREFIX + 'Leo Rivera', kid: true, age: '7' }] })],
        [TEST_PREFIX + 'oh2', JSON.stringify({ kind: 'person', status: 'visitor', people: [{ name: TEST_PREFIX + 'Sam Park' }] })],
        [TEST_PREFIX + 'oh3', JSON.stringify({ kind: 'person', people: [{ name: TEST_PREFIX + 'Jo Kim' }] })]] },
      { name: 'placements', values: [['id', 'groupId', 'status', 'by', 'at'],
        [TEST_PREFIX + 'oh1', TEST_PREFIX + 'og1', 'committed', TEST_PREFIX + 'ol1', '2026-11-01T12:00:00.000Z']] },
      { name: 'guests', values: [['id', 'groupId', 'name', 'contact', 'sunday', 'usher', 'status', 'by'],
        [TEST_PREFIX + 'ou1', TEST_PREFIX + 'og1', TEST_PREFIX + 'Old Guest', 'text only', '2026-11-29', 'Pat', 'new', TEST_PREFIX + 'ol1']] },
      { name: 'materials', values: [['id', 'title', 'note', 'url', 'assetId', 'featured'],
        [TEST_PREFIX + 'om1', TEST_PREFIX + 'Leader guide', 'PDF', 'https://example.test/guide', '', true],
        [TEST_PREFIX + 'om2', TEST_PREFIX + 'Uploaded slides', '', '', 'asset123', false]] },
      { name: 'lessons', values: [['id', 'title', 'sub', 'body', 'order', 'minutes', 'quiz'],
        [TEST_PREFIX + 'olsn1', TEST_PREFIX + 'Why groups', 'Start here', '## Why\nBecause.', 1, 10, '[{"q":"?"}]']] },
      { name: 'progress', values: [['id', 'leaderId', 'lessonId'], [TEST_PREFIX + 'opr1', TEST_PREFIX + 'ol1', TEST_PREFIX + 'olsn1']] },
      { name: 'Unrelated', values: [['a', 'b'], ['1', '2']] }
    ];
    var membersBeforeImport = readTable_('CgMembers').rows.length;
    var peopleBeforeImport = readTable_('People').rows.length;
    var imp1 = importCommunityGroups();
    var tGroups = readTable_('CgGroups').rows.filter(function (r) { return String(r.legacyId).indexOf(TEST_PREFIX) === 0; });
    var oldNorth = tGroups.filter(function (r) { return r.legacyId === TEST_PREFIX + 'og1'; })[0];
    var tHh = readTable_('CgHouseholds').rows.filter(function (r) { return String(r.legacyId).indexOf(TEST_PREFIX) === 0; });
    var tHp = readTable_('CgHouseholdPeople').rows.filter(function (r) { return String(r.legacyId).indexOf(TEST_PREFIX) === 0; });
    var tPl = readTable_('CgPlacements').rows.filter(function (r) { return String(r.legacyId).indexOf(TEST_PREFIX) === 0; });
    var tGu = readTable_('CgGuests').rows.filter(function (r) { return String(r.legacyId).indexOf(TEST_PREFIX) === 0; });
    var tGd = readTable_('CgGuide').rows.filter(function (r) { return String(r.legacyId).indexOf('material:' + TEST_PREFIX) === 0 ||
      String(r.legacyId).indexOf('lesson:' + TEST_PREFIX) === 0; });
    var tLL = readTable_('CgLegacyLeaders').rows.filter(function (r) { return String(r.legacyId).indexOf(TEST_PREFIX) === 0; });
    check('cg import: groups, families, people, placements, guests, materials mapped',
      imp1.ok && tGroups.length === 2 && oldNorth && oldNorth.meets === 'Fri 7pm' && tHh.length === 3 && tHp.length === 4 &&
      tPl.length === 1 && tPl[0].status === 'committed' && tPl[0].groupId === oldNorth.id && tPl[0].addedByName === TEST_PREFIX + 'Old Leader' &&
      tGu.length === 1 && tGu[0].sunday === '2026-11-29' && tGu[0].groupId === oldNorth.id, imp1.lines);
    check('cg import: never creates memberships or People from old leaders / admin flags; no codes copied',
      readTable_('CgMembers').rows.length === membersBeforeImport && readTable_('People').rows.length === peopleBeforeImport &&
      tLL.length === 3 && JSON.stringify(tLL).indexOf('123456') === -1 && JSON.stringify(tLL).indexOf('654321') === -1 &&
      tLL.filter(function (r) { return r.legacyId === TEST_PREFIX + 'ol2'; })[0].note.indexOf('Ambiguous') === 0 &&
      imp1.lines.some(function (l) { return /ATTENTION: 1 old leader/.test(l); }), tLL);
    var tPage = tGd.filter(function (r) { return r.kind === 'page'; })[0];
    var tUpl = tGd.filter(function (r) { return r.legacyId === 'material:' + TEST_PREFIX + 'om2'; })[0];
    check('cg import: lesson text → read-only guide page (no quiz); uploaded file → link flagged for a Drive link',
      tPage && tPage.title === TEST_PREFIX + 'Why groups' && tPage.subtitle === 'Start here' && tPage.body === '## Why\nBecause.' &&
      JSON.stringify(tPage).indexOf('"q"') === -1 && tUpl && tUpl.url === '' &&
      imp1.lines.some(function (l) { return /quiz set\(s\) were dropped/.test(l); }) &&
      imp1.lines.some(function (l) { return /material\(s\) were uploaded files/.test(l); }), imp1.lines);
    check('cg import: logs skipped columns and tabs',
      imp1.lines.some(function (l) { return /old groups: unknown columns skipped: color/.test(l); }) &&
      imp1.lines.some(function (l) { return /code \(old sign-in code\)/.test(l); }) &&
      imp1.lines.some(function (l) { return /"Unrelated": not a Community Groups collection/.test(l); }), imp1.lines);
    var imp2 = importCommunityGroups();
    var c2 = imp2.counts || {};
    check('cg import: re-run is idempotent (upsert by old id, nothing added twice)',
      imp2.ok && c2.CgGroups.added === 0 && c2.CgHouseholds.added === 0 && c2.CgPlacements.added === 0 &&
      c2.CgGuests.added === 0 && readTable_('CgGroups').rows.filter(function (r) {
        return String(r.legacyId).indexOf(TEST_PREFIX) === 0; }).length === 2, imp2.lines);
    // A group renamed in the hub is kept on re-import.
    cgSaveGroup_({ token: tkE1, id: oldNorth.id, name: TEST_PREFIX + 'Old North Renamed', meets: 'Fri 7pm', area: 'Old area' });
    TEST_CG_SOURCE[0].values[1][3] = 'Changed area';
    var imp3 = importCommunityGroups();
    check('cg import: rows edited in the hub are kept on re-run',
      imp3.ok && imp3.counts.CgGroups.kept === 1 &&
      findById_(readTable_('CgGroups').rows, oldNorth.id).name === TEST_PREFIX + 'Old North Renamed', imp3.lines);

    var hhRivera = tHh.filter(function (r) { return r.legacyId === TEST_PREFIX + 'oh1'; })[0].id;
    var hhPark = tHh.filter(function (r) { return r.legacyId === TEST_PREFIX + 'oh2'; })[0].id;
    var pick = cgListHouseholds_({ token: tkL1, groupId: g1 });
    var pickPark = pick.ok ? findById_(pick.households, hhPark) : null;
    var pickRivera = pick.ok ? findById_(pick.households, hhRivera) : null;
    check('cg: picker lists families with who is taken, and no phone numbers or emails',
      pick.ok && pickPark && !pickPark.placement && pickRivera && pickRivera.placement && !pickRivera.placement.here &&
      pickRivera.name === TEST_PREFIX + 'Rivera family' && JSON.stringify(pick).indexOf('555-0100') === -1 &&
      JSON.stringify(pick).indexOf('ana@example.test') === -1, pickRivera);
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
    var vDet = cgGetGroup_({ token: tkE1, groupId: oldNorth.id });
    check('cg: group screen shows contact details to the group (family members, kids)',
      vDet.ok && vDet.placements.length === 1 && vDet.placements[0].household.people.length === 2 &&
      vDet.placements[0].household.people[0].phone === '555-0100' && vDet.placements[0].household.people[1].child === true, vDet);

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
        return r.detail.indexOf('Guest One') === -1 && r.detail.indexOf('Rivera') === -1 && r.detail.indexOf('Park') === -1 &&
          r.detail.indexOf('555') === -1 && r.detail.indexOf('@') === -1;
      }), cgLogs.length);
    var uCg = getUpdates_({ token: tkE1 });
    check('cg: Updates feed never shows Community Groups rows',
      uCg.ok && uCg.updates.every(function (u) { return u.kind === 'project' || u.kind === 'task'; }), uCg);
    TEST_CG_SOURCE = null;

    // Safety: no real mail was sent.
    check('all emails captured in TEST_MODE', sentEmails.every(function (m) { return m.to.indexOf(TEST_PREFIX) === 0; }));
  } catch (err) {
    results.push({ name: 'test harness', pass: false, detail: String(err && err.stack ? err.stack : err) });
  } finally {
    try { cleanupTestData_(); } finally {
      TEST_MODE = false;
      TEST_CLOCK_OFFSET_MS = 0;
      sentEmails = [];
      TEST_PC_PAGES = [];
      TEST_PC_CREDS = null;
      TEST_PC_FETCHES = [];
      TEST_MAIL_QUOTA = 1500;
      TEST_CG_SOURCE = null;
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

/** Removes every __test__ row from People, Codes, Devices, Log, Projects, Tasks, DesignRequests and Events. */
function cleanupTestData_() {
  var lock = scriptLock_(30000);   // no-op inside runTests (TEST_MODE), which already holds the script lock
  if (!lock) throw new Error('cleanupTestData_: busy');
  try {
    var people = readTable_('People');
    var testIds = {};
    var testEmailHashes = {};
    people.rows.forEach(function (r) {
      if (isTestPerson_(r)) {
        testIds[r.id] = true;
        testEmailHashes[hmac_('email:' + normEmail_(r.email))] = true;
      }
    });
    // (pastor.* = names used by runs before the Elder role merge, so their leftover Codes are cleaned too.)
    ['member.a', 'member.b', 'elder.c', 'pastor.c', 'member.d', 'nobody', 'inj',
     'elder.p1', 'elder.p1b', 'elder.p2', 'pastor.p1', 'pastor.p1b', 'pastor.p2', 'member.m1', 'member.m2', 'member.m2b', 'new.n1', 'dup.x',
     'leader.g', 'design.ds', 'design.ds2', 'calendar.cal', 'elder.e',
     'step3.elder', 'step3.owner', 'step3.assignee', 'step3.design', 'step3.optout',
     'cg.e1', 'cg.e2', 'cg.e3', 'cg.l1', 'cg.l2', 'cg.gl0', 'cg.none', 'cg.off'].forEach(function (n) {
      testEmailHashes[hmac_('email:' + TEST_PREFIX + n + '@example.test')] = true;
    });
    var isTest = function (v) { return String(v).indexOf(TEST_PREFIX) === 0 || !!testIds[v]; };
    deleteWhere_('People', function (r) { return !!testIds[r.id]; });
    deleteWhere_('Codes', function (r) { return !!testEmailHashes[r.emailHash]; });
    deleteWhere_('Devices', function (r) {
      return isTest(r.personId) || r.label.indexOf(TEST_PREFIX) === 0;
    });
    // Step 3 tests create projects through saveProject (UUID ids, __test__ titles, __test__ owners).
    var testProjects = {};
    readTable_('Projects').rows.forEach(function (r) {
      if (isTest(r.id) || isTest(r.ownerId) || String(r.title).indexOf(TEST_PREFIX) === 0) testProjects[r.id] = true;
    });
    deleteWhere_('Log', function (r) {
      return isTest(r.actorId) || isTest(r.targetId) || isTest(r.affectedPersonId) || !!testProjects[r.projectId];
    });
    deleteWhere_('Tasks', function (r) {
      return isTest(r.id) || isTest(r.projectId) || !!testProjects[r.projectId] || String(r.title).indexOf(TEST_PREFIX) === 0;
    });
    deleteWhere_('Projects', function (r) { return !!testProjects[r.id]; });
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (ss.getSheetByName('DesignRequests')) {
      deleteWhere_('DesignRequests', function (r) {
        return isTest(r.requesterId) || String(r.title).indexOf(TEST_PREFIX) === 0;
      });
    }
    if (ss.getSheetByName('Events')) {
      deleteWhere_('Events', function (r) {
        return isTest(r.createdBy) || String(r.title).indexOf(TEST_PREFIX) === 0 ||
          String(r.externalId || '').indexOf(TEST_PREFIX) === 0;
      });
    }
    // Part 2 (Community Groups): rows made by test people, __test__ names/titles, or the import fixture (__test__ old ids).
    if (CG_TABS.every(function (n) { return !!ss.getSheetByName(n); })) {
      var pre = function (v) { return String(v || '').replace(/^'/, '').indexOf(TEST_PREFIX) === 0; };
      var legacyTest = function (v) { return /^(material:|lesson:)?__test__/.test(String(v || '')); };
      var cgGroups = {};
      readTable_('CgGroups').rows.forEach(function (r) {
        if (pre(r.name) || isTest(r.createdBy) || legacyTest(r.legacyId)) cgGroups[r.id] = true;
      });
      var cgHh = {};
      readTable_('CgHouseholds').rows.forEach(function (r) { if (legacyTest(r.legacyId)) cgHh[r.id] = true; });
      deleteWhere_('CgMembers', function (r) { return !!cgGroups[r.groupId] || isTest(r.personId) || isTest(r.createdBy); });
      deleteWhere_('CgPlacements', function (r) {
        return !!cgGroups[r.groupId] || !!cgHh[r.householdId] || isTest(r.addedBy) || legacyTest(r.legacyId);
      });
      deleteWhere_('CgGuests', function (r) {
        return !!cgGroups[r.groupId] || isTest(r.loggedBy) || pre(r.name) || legacyTest(r.legacyId);
      });
      deleteWhere_('CgHouseholdPeople', function (r) { return !!cgHh[r.householdId] || legacyTest(r.legacyId); });
      deleteWhere_('CgHouseholds', function (r) { return !!cgHh[r.id]; });
      deleteWhere_('CgGuide', function (r) { return pre(r.title) || isTest(r.createdBy) || legacyTest(r.legacyId); });
      deleteWhere_('CgLegacyLeaders', function (r) { return legacyTest(r.legacyId); });
      deleteWhere_('CgGroups', function (r) { return !!cgGroups[r.id]; });
    }
  } finally {
    try { flush_(); } finally { lock.releaseLock(); }
  }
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
