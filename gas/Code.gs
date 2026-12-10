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

/** Exact tab headers from spec Part 5. */
var TABS = {
  People:   ['id', 'name', 'email', 'roles', 'active', 'assignmentEmails', 'createdAt', 'updatedAt'],
  Codes:    ['id', 'emailHash', 'codeHash', 'salt', 'createdAt', 'expiresAt', 'tries', 'usedAt'],
  Devices:  ['id', 'tokenHash', 'personId', 'label', 'createdAt', 'lastSeenAt', 'expiresAt', 'revoked'],
  Projects: ['id', 'title', 'notes', 'ownerId', 'dueDate', 'status', 'createdAt', 'updatedAt'],
  Tasks:    ['id', 'projectId', 'parentId', 'title', 'notes', 'assigneeId', 'notifiedAssigneeId', 'dueDate',
             'status', 'order', 'doneAt', 'deletedAt', 'createdAt', 'updatedAt'],
  Log:      ['id', 'at', 'actorId', 'action', 'targetType', 'targetId', 'projectId', 'affectedPersonId', 'detail'],
  Settings: ['key', 'value']
};

/** Role allowlist (spec Part 4). Empty roles = Projects-only team member. */
var ROLES = ['pastor', 'elder', 'group_leader', 'design', 'calendar'];

/**
 * Areas and which roles see each tile (spec Part 4) — the one server config object.
 * roles: '*' means everyone. state: 'built' | 'soon'.
 */
var AREAS = [
  { key: 'projects',         title: 'Projects',         roles: '*',                                 state: 'built' },
  { key: 'shepherding',      title: 'Shepherding',      roles: ['pastor', 'elder'],                 state: 'soon' },
  { key: 'community_groups', title: 'Community Groups', roles: ['pastor', 'elder', 'group_leader'], state: 'soon' },
  { key: 'design_requests',  title: 'Design requests',  roles: ['pastor', 'elder', 'design'],       state: 'soon' },
  { key: 'calendar',         title: 'Calendar',         roles: ['pastor', 'elder', 'calendar'],     state: 'soon' },
  { key: 'journey_class',    title: 'Journey Class',    roles: ['pastor', 'elder'],                 state: 'soon' }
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
  listPeopleAdmin:   function (p) { return listPeopleAdmin_(p); },   // pastor only
  savePerson:        function (p) { return savePerson_(p); },        // pastor only
  deactivatePerson:  function (p) { return deactivatePerson_(p); },  // pastor only
  revokeDevice:      function (p) { return revokeDevice_(p); }       // pastor only
};

/* Test hooks. TEST_MODE routes email into sentEmails[] instead of MailApp. */
var TEST_MODE = false;
var sentEmails = [];
var TEST_CLOCK_OFFSET_MS = 0;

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
 * Creates all 7 tabs with exact headers (frozen row 1, plain text), seeds Settings,
 * generates AUTH_SALT if absent, and seeds one active pastor row. Safe to re-run.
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

    Object.keys(TABS).forEach(function (tabName) {
      var headers = TABS[tabName];
      var sheet = ss.getSheetByName(tabName) || ss.insertSheet(tabName);
      if (sheet.getMaxColumns() < headers.length) {
        sheet.insertColumnsAfter(sheet.getMaxColumns(), headers.length - sheet.getMaxColumns());
      }
      // Plain text (@) for every data column so IDs, dates and booleans never get coerced.
      sheet.getRange(1, 1, sheet.getMaxRows(), headers.length).setNumberFormat('@');
      var existing = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
      var empty = existing.every(function (v) { return v === '' || v === null; });
      if (empty) {
        sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      } else if (existing.join('|') !== headers.join('|')) {
        throw new Error('initHub: tab "' + tabName + '" has unexpected headers: ' + existing.join(', '));
      }
      sheet.setFrozenRows(1);
    });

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

    // Seed pastor row (idempotent on email).
    var people = readTable_('People');
    var found = null;
    people.rows.forEach(function (r) { if (normEmail_(r.email) === normEmail) found = r; });
    var now = isoNow_();
    if (!found) {
      appendRow_('People', {
        id: Utilities.getUuid(), name: cleanName, email: normEmail, roles: 'pastor',
        active: true, assignmentEmails: true, createdAt: now, updatedAt: now
      });
      Logger.log('initHub: seeded pastor row.');
    } else {
      Logger.log('initHub: a People row with that email already exists; left unchanged.');
    }
    Logger.log('initHub: done. Tabs ready, Settings seeded, AUTH_SALT present.');
    return 'ok';
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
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
    return { ok: true, token: token, me: publicMe_(person), areas: areasForRoles_(parseRoles_(person.roles)) };
  });
}

/** me {token} → {me, areas}. */
function me_(p) {
  var auth = authenticate(p.token);
  if (!auth) return fail_('signed-out', 'Please sign in again.');
  return { ok: true, me: publicMe_(auth.person), areas: areasForRoles_(auth.roles) };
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
    if (due && due <= limit) dueThisWeek++;               // includes overdue
  });

  // Visible active projects: pastors/elders see all; everyone else owned or with a task/subtask of theirs.
  var seesAll = auth.roles.indexOf('pastor') !== -1 || auth.roles.indexOf('elder') !== -1;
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
    areas: areasForRoles_(auth.roles),
    thisWeek: { dueThisWeek: dueThisWeek, waiting: waiting },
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

/** listPeopleAdmin {token} (pastor only) → {people, emailQuota, roles, roleAreas}. */
function listPeopleAdmin_(p) {
  var g = requirePastor_(p);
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
 * savePerson {token, id?, name, email, roles[], active?} (pastor only) → {person, revokedDevices}.
 * No id = add. Email is unique across ALL People rows. Editing an email invalidates the person's
 * pending codes and revokes their other devices. Last-pastor guard applies.
 */
function savePerson_(p) {
  var g = requirePastor_(p);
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
    var wasPastor = wasActive && oldRoles.indexOf('pastor') !== -1;
    var staysPastor = willBeActive && roles.indexOf('pastor') !== -1;
    if (wasPastor && !staysPastor && otherActivePastors_(people.rows, row.id) < 1) {
      return lastPastorFail_();
    }

    var oldEmail = normEmail_(row.email);
    var emailChanged = oldEmail !== email;
    var changes = [];
    if (row.name !== name) changes.push('name');
    if (emailChanged) changes.push('email');
    if (oldRoles.join(',') !== roles.join(',')) changes.push('roles=' + (roles.join(',') || 'none'));
    if (wasActive !== willBeActive) changes.push('active=' + willBeActive);

    updateRow_(people, row, { name: name, email: email, roles: roles.join(','), active: willBeActive, updatedAt: now });

    var revoked = 0;
    if (emailChanged) {
      invalidateCodes_(hmac_('email:' + oldEmail), now);
      // "Other" devices: keep only the device making this call (when a pastor edits their own email).
      revoked += revokeDevicesFor_(row.id, row.id === actor.person.id ? actor.device.id : null);
    }
    if (wasActive && !willBeActive) revoked += revokeDevicesFor_(row.id, null);

    log_(actor.person.id, 'person.update', 'person', row.id, row.id,
      (changes.join('; ') || 'no changes') + (revoked ? '; revokedDevices=' + revoked : ''));
    return { ok: true, person: adminPerson_(row, readTable_('Devices').rows, actor.device.id), revokedDevices: revoked };
  });
}

/**
 * deactivatePerson {token, id, preview?} (pastor only) → {activeOwnedProjects, openAssignedTasks, revokedDevices, person}.
 * preview: true returns the counts (and runs the last-pastor guard) without changing anything,
 * so the UI can show the warning in its confirm step. Never deletes the People row.
 */
function deactivatePerson_(p) {
  var g = requirePastor_(p);
  if (g.error) return g.error;
  var actor = g.auth;
  if (typeof p.id !== 'string' || !p.id) return fail_('validation-error', 'Unknown person.');
  var preview = p.preview === true;

  var run = function () {
    var people = readTable_('People');
    var row = findById_(people.rows, p.id);
    if (!row) return fail_('not-found', 'That person was not found.');
    var wasActive = bool_(row.active);
    if (wasActive && parseRoles_(row.roles).indexOf('pastor') !== -1 && otherActivePastors_(people.rows, row.id) < 1) {
      return lastPastorFail_();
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

/** revokeDevice {token, deviceId} (pastor only) → {device, signedOutSelf}. */
function revokeDevice_(p) {
  var g = requirePastor_(p);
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

function lastPastorFail_() {
  return fail_('cannot-remove-last-pastor', 'There must always be at least one active pastor.');
}

/** Authenticates and requires the pastor role (fresh from People). Returns {auth} or {error}. */
function requirePastor_(p) {
  var auth = authenticate(p.token);
  if (!auth) return { error: signedOut_() };
  if (auth.roles.indexOf('pastor') === -1) return { error: fail_('forbidden', 'Only pastors can do that.') };
  return { auth: auth };
}

function findById_(rows, id) {
  for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i];
  return null;
}

/**
 * Active pastors other than excludeId. In TEST_MODE only __test__ people count, so runTests()
 * can exercise the last-pastor guard without touching (or depending on) the real pastor rows.
 */
function otherActivePastors_(rows, excludeId) {
  return rows.filter(function (r) {
    if (r.id === excludeId || !bool_(r.active)) return false;
    if (parseRoles_(r.roles).indexOf('pastor') === -1) return false;
    return !TEST_MODE || isTestPerson_(r);
  }).length;
}

function isTestPerson_(r) {
  return String(r.id).indexOf(TEST_PREFIX) === 0 || normEmail_(r.email).indexOf(TEST_PREFIX) === 0;
}

/** Roles payload → deduped array in allowlist order, or null if not an array / unknown role. */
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

/** Admin view of a person (pastors only): never includes token hashes. */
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

/** "What each role sees": one row per role plus role: null for people with no roles. From the AREAS config. */
function roleAreas_() {
  return ROLES.map(function (r) { return { role: r, areas: areasForRoles_([r]) }; })
    .concat([{ role: null, areas: areasForRoles_([]) }]);
}

/** Appends a Log row. Never pass emails, codes or tokens in detail. */
function log_(actorId, action, targetType, targetId, affectedPersonId, detail) {
  appendRow_('Log', {
    id: Utilities.getUuid(),
    at: isoNow_(),
    actorId: actorId,
    action: action,
    targetType: targetType,
    targetId: targetId,
    projectId: '',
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
    var lock = LockService.getScriptLock();
    if (lock.tryLock(LOCK_WAIT_MS)) {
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
        try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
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

function parseRoles_(v) {
  var seen = {};
  return String(v == null ? '' : v).split(',')
    .map(function (s) { return s.trim().toLowerCase(); })
    .filter(function (s) {
      if (ROLES.indexOf(s) === -1 || seen[s]) return false;
      seen[s] = true;
      return true;
    });
}

/** Areas visible for a role list, in AREAS order. */
function areasForRoles_(roles) {
  roles = roles || [];
  return AREAS.filter(function (a) {
    if (a.roles === '*') return true;
    return a.roles.some(function (r) { return roles.indexOf(r) !== -1; });
  }).map(function (a) { return { key: a.key, title: a.title, state: a.state }; });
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
  range.setValues([headers.map(function (h) { return safeCell_(obj[h]); })]);
  return r;
}

/** Writes patch fields onto an existing row (and mirrors them on the in-memory row object). */
function updateRow_(table, row, patch) {
  Object.keys(patch).forEach(function (k) {
    var col = table.headers.indexOf(k);
    if (col === -1) throw new Error('updateRow_: unknown column ' + k);
    var val = safeCell_(patch[k]);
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
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return fail_('busy', 'The hub is busy. Please try again in a moment.');
  try {
    return fn();
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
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
  Object.keys(TABS).forEach(getSheet_);

  TEST_MODE = true;
  sentEmails = [];
  TEST_CLOCK_OFFSET_MS = 0;
  var results = [];

  function check(name, cond, detail) {
    results.push({ name: name, pass: !!cond, detail: cond ? '' : JSON.stringify(detail) });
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
  var emailC = TEST_PREFIX + 'pastor.c@example.test';
  var emailD = TEST_PREFIX + 'member.d@example.test';
  var emailNobody = TEST_PREFIX + 'nobody@example.test';

  try {
    cleanupTestData_();
    var now = isoNow_();
    [
      { id: TEST_PREFIX + 'pA', name: TEST_PREFIX + 'Member A', email: emailA, roles: '' },
      { id: TEST_PREFIX + 'pB', name: TEST_PREFIX + 'Member B', email: emailB, roles: 'design' },
      { id: TEST_PREFIX + 'pC', name: TEST_PREFIX + 'Pastor C', email: emailC, roles: 'pastor,elder' },
      { id: TEST_PREFIX + 'pD', name: TEST_PREFIX + 'Member D', email: emailD, roles: '' }
    ].forEach(function (p) {
      p.active = true; p.assignmentEmails = true; p.createdAt = now; p.updatedAt = now;
      appendRow_('People', p);
    });
    SpreadsheetApp.flush();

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
    check('areas returned for roles', rNew.ok && rNew.areas.map(function (a) { return a.key; }).join(',') === 'projects,design_requests', rNew.areas);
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
    check('pastor signs in with all areas', meC.ok && meC.areas.length === AREAS.length, meC);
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
    SpreadsheetApp.flush();
    var cell = getSheet_('People').getRange(injRow, 2);
    check('formula-injection string stored as text', cell.getFormula() === '' && String(cell.getDisplayValue()).indexOf('=1+1') !== -1,
      { formula: cell.getFormula(), display: cell.getDisplayValue() });
    check('label sanitized to 60 chars', sanitizeLabel_(new Array(100).join('ab') + '\n<x>').length <= LABEL_MAX);

    /* ---------------- Step 2: Home, preferences, People and roles ---------------- */
    // The last-pastor guard only counts __test__ people while TEST_MODE is on (see otherActivePastors_).
    var pP1 = TEST_PREFIX + 'pP1', pP2 = TEST_PREFIX + 'pP2', pM1 = TEST_PREFIX + 'pM1', pM2 = TEST_PREFIX + 'pM2';
    var pC = TEST_PREFIX + 'pC';
    var emailP1 = TEST_PREFIX + 'pastor.p1@example.test';
    var emailP1b = TEST_PREFIX + 'pastor.p1b@example.test';
    var emailP2 = TEST_PREFIX + 'pastor.p2@example.test';
    var emailM1 = TEST_PREFIX + 'member.m1@example.test';
    var emailM2 = TEST_PREFIX + 'member.m2@example.test';
    var emailM2b = TEST_PREFIX + 'member.m2b@example.test';
    var emailN1 = TEST_PREFIX + 'new.n1@example.test';
    var now2 = isoNow_();
    [
      { id: pP1, name: TEST_PREFIX + 'Pastor P1', email: emailP1, roles: 'pastor' },
      { id: pP2, name: TEST_PREFIX + 'Pastor P2', email: emailP2, roles: 'pastor' },
      { id: pM1, name: TEST_PREFIX + 'Member M1', email: emailM1, roles: '' },
      { id: pM2, name: TEST_PREFIX + 'Member M2', email: emailM2, roles: 'design' }
    ].forEach(function (p) {
      p.active = true; p.assignmentEmails = true; p.createdAt = now2; p.updatedAt = now2;
      appendRow_('People', p);
    });
    SpreadsheetApp.flush();
    var tokP1 = signIn(emailP1).verify.token;
    var tokP2 = signIn(emailP2).verify.token;
    var tokM1 = signIn(emailM1).verify.token;
    var tokM2 = signIn(emailM2).verify.token;
    check('step 2 test people signed in', !!(tokP1 && tokP2 && tokM1 && tokM2));

    // getHome on empty data.
    var hEmpty = getHome_({ token: tokM1 });
    check('getHome: no projects/tasks → zeros and null topProject',
      hEmpty.ok && hEmpty.thisWeek.dueThisWeek === 0 && hEmpty.thisWeek.waiting === 0 && hEmpty.topProject === null &&
      hEmpty.me.id === pM1 && hEmpty.areas.length === 1 && hEmpty.areas[0].key === 'projects' && hEmpty.device && !hEmpty.device.tokenHash, hEmpty);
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
    SpreadsheetApp.flush();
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

    // Non-pastors are refused by every admin action.
    var fSave = savePerson_({ token: tokM1, name: TEST_PREFIX + 'X', email: TEST_PREFIX + 'dup.x@example.test', roles: [] });
    check('non-pastor savePerson refused (forbidden)', !fSave.ok && fSave.error === 'forbidden', fSave);
    var fRole = savePerson_({ token: tokM1, id: pM1, name: TEST_PREFIX + 'Member M1', email: emailM1, roles: ['pastor'] });
    var m1Row = findById_(readTable_('People').rows, pM1);
    check('non-pastor changing roles refused, row unchanged', fRole.error === 'forbidden' && m1Row.roles === '', fRole);
    var fOthers = [listPeopleAdmin_({ token: tokM1 }), deactivatePerson_({ token: tokM1, id: pM2 }),
      revokeDevice_({ token: tokM1, deviceId: TEST_PREFIX + 'x' })];
    check('non-pastor listPeopleAdmin / deactivatePerson / revokeDevice refused',
      fOthers.every(function (r) { return !r.ok && r.error === 'forbidden'; }), fOthers);

    // listPeopleAdmin (pastor).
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
    check('listPeopleAdmin returns "What each role sees" from AREAS',
      lp.ok && lp.roleAreas.length === ROLES.length + 1 && everyone && everyone.areas.length === 1 &&
      lp.roleAreas[0].role === 'pastor' && lp.roleAreas[0].areas.length === AREAS.length, lp.roleAreas);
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

    // Last-pastor guard.
    var demoteP2 = savePerson_({ token: tokP2, id: pP2, name: TEST_PREFIX + 'Pastor P2', email: emailP2, roles: [] });
    check('pastor may self-demote while another active pastor remains', demoteP2.ok, demoteP2);
    check('demoted pastor loses admin access immediately', listPeopleAdmin_({ token: tokP2 }).error === 'forbidden');
    var demoteP1 = savePerson_({ token: tokP1, id: pP1, name: TEST_PREFIX + 'Pastor P1', email: emailP1, roles: ['elder'] });
    check('last-pastor self-demotion refused (cannot-remove-last-pastor)', demoteP1.error === 'cannot-remove-last-pastor', demoteP1);
    var offP1 = savePerson_({ token: tokP1, id: pP1, name: TEST_PREFIX + 'Pastor P1', email: emailP1, roles: ['pastor'], active: false });
    var deactP1 = deactivatePerson_({ token: tokP1, id: pP1 });
    var deactP1Prev = deactivatePerson_({ token: tokP1, id: pP1, preview: true });
    check('last pastor cannot be deactivated (savePerson, deactivatePerson, preview)',
      offP1.error === 'cannot-remove-last-pastor' && deactP1.error === 'cannot-remove-last-pastor' &&
      deactP1Prev.error === 'cannot-remove-last-pastor', [offP1, deactP1, deactP1Prev]);
    var p1Row = findById_(readTable_('People').rows, pP1);
    check('last pastor row unchanged', bool_(p1Row.active) && p1Row.roles === 'pastor', p1Row);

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
    var eP1 = savePerson_({ token: tokP1, id: pP1, name: TEST_PREFIX + 'Pastor P1', email: emailP1b, roles: ['pastor'] });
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

    // Safety: no real mail was sent.
    check('all emails captured in TEST_MODE', sentEmails.every(function (m) { return m.to.indexOf(TEST_PREFIX) === 0; }));
  } catch (err) {
    results.push({ name: 'test harness', pass: false, detail: String(err && err.stack ? err.stack : err) });
  } finally {
    try { cleanupTestData_(); } finally {
      TEST_MODE = false;
      TEST_CLOCK_OFFSET_MS = 0;
      sentEmails = [];
    }
  }

  var passed = results.filter(function (r) { return r.pass; }).length;
  results.forEach(function (r) {
    Logger.log((r.pass ? 'PASS  ' : 'FAIL  ') + r.name + (r.pass ? '' : '  ' + r.detail));
  });
  var summary = passed + '/' + results.length + ' tests passed';
  Logger.log(summary);
  return summary;
}

/** Removes every __test__ row from People, Codes, Devices, Log, Projects and Tasks. */
function cleanupTestData_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('cleanupTestData_: busy');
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
    ['member.a', 'member.b', 'pastor.c', 'member.d', 'nobody', 'inj',
     'pastor.p1', 'pastor.p1b', 'pastor.p2', 'member.m1', 'member.m2', 'member.m2b', 'new.n1', 'dup.x'].forEach(function (n) {
      testEmailHashes[hmac_('email:' + TEST_PREFIX + n + '@example.test')] = true;
    });
    var isTest = function (v) { return String(v).indexOf(TEST_PREFIX) === 0 || !!testIds[v]; };
    deleteWhere_('People', function (r) { return !!testIds[r.id]; });
    deleteWhere_('Codes', function (r) { return !!testEmailHashes[r.emailHash]; });
    deleteWhere_('Devices', function (r) {
      return isTest(r.personId) || r.label.indexOf(TEST_PREFIX) === 0;
    });
    deleteWhere_('Log', function (r) {
      return isTest(r.actorId) || isTest(r.targetId) || isTest(r.affectedPersonId);
    });
    deleteWhere_('Tasks', function (r) { return r.id.indexOf(TEST_PREFIX) === 0 || r.projectId.indexOf(TEST_PREFIX) === 0; });
    deleteWhere_('Projects', function (r) { return r.id.indexOf(TEST_PREFIX) === 0; });
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

function deleteWhere_(name, pred) {
  var t = readTable_(name);
  for (var i = t.rows.length - 1; i >= 0; i--) {
    if (pred(t.rows[i])) t.sheet.deleteRow(t.rows[i]._row);
  }
}
