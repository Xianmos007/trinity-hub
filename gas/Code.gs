/**
 * Trinity Hub — Apps Script backend (Step 1: Sheet + sign-in).
 *
 * Paste this whole file into Extensions › Apps Script of the private Google Sheet.
 * First run: edit setupHub() below with your name + Workspace email, then Run › setupHub.
 * Deploy: Web app, Execute as Me, Who has access Anyone. Every call is checked in code.
 *
 * API contract: docs/api.md (single source of truth — keep in lockstep).
 * Step 1 actions: requestCode, verifyCode, me, signOut.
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

/** Step 1 action allowlist. Only requestCode and verifyCode run without a token. */
var ACTIONS = {
  requestCode: function (p) { return requestCode_(p); },
  verifyCode:  function (p) { return verifyCode_(p); },
  me:          function (p) { return me_(p); },
  signOut:     function (p) { return signOut_(p); }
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

/** Removes every __test__ row from People, Codes, Devices and Log. */
function cleanupTestData_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('cleanupTestData_: busy');
  try {
    var people = readTable_('People');
    var testIds = {};
    var testEmailHashes = {};
    people.rows.forEach(function (r) {
      if (r.id.indexOf(TEST_PREFIX) === 0 || normEmail_(r.email).indexOf(TEST_PREFIX) === 0) testIds[r.id] = true;
    });
    ['member.a', 'member.b', 'pastor.c', 'member.d', 'nobody', 'inj'].forEach(function (n) {
      testEmailHashes[hmac_('email:' + TEST_PREFIX + n + '@example.test')] = true;
    });
    deleteWhere_('People', function (r) { return !!testIds[r.id]; });
    deleteWhere_('Codes', function (r) { return !!testEmailHashes[r.emailHash]; });
    deleteWhere_('Devices', function (r) {
      return r.personId.indexOf(TEST_PREFIX) === 0 || r.label.indexOf(TEST_PREFIX) === 0;
    });
    deleteWhere_('Log', function (r) {
      return r.actorId.indexOf(TEST_PREFIX) === 0 || r.targetId.indexOf(TEST_PREFIX) === 0;
    });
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
