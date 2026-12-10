/* Trinity Hub — front end (Step 1: sign-in; Step 2: Home, Me, People and roles, tab bar).
   API shapes: docs/api.md. All user-supplied text is rendered with textContent only. */
(function () {
  "use strict";

  /* ---------------- config, flags, storage ---------------- */

  const KEY_PREFIX = "trinity_hub_v1_";
  const params = new URLSearchParams(location.search);
  const MOCK = params.get("mock") === "1";
  const TOKEN_KEY = MOCK ? "mock_token" : "token";      // → trinity_hub_v1_token
  const EMAIL_KEY = MOCK ? "mock_email" : "last_email"; // remembers last email typed (own phone only)
  const RESEND_COOLDOWN_SEC = 60;

  const theme = params.get("theme");
  if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;

  const store = {
    get(k) { try { return localStorage.getItem(KEY_PREFIX + k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(KEY_PREFIX + k, v); } catch (e) { /* private mode */ } },
    del(k) { try { localStorage.removeItem(KEY_PREFIX + k); } catch (e) { /* ignore */ } }
  };

  const ROLE_LABELS = {
    pastor: "Pastor",
    elder: "Elder",
    group_leader: "Group leader",
    design: "Design team",
    calendar: "Calendar team"
  };

  const MESSAGES = {
    "invalid-code": "That code didn’t match. Check your email and try again.",
    "code-expired": "That code has expired. Tap Resend code for a new one.",
    "too-many-tries": "Too many tries. Tap Resend code for a new one.",
    "rate-limited": "Please wait a minute before asking for another code.",
    "busy": "The hub is busy right now. Please try again in a moment.",
    "validation-error": "Please enter a valid email address.",
    "signed-out": "You’ve been signed out. Please sign in again.",
    "server-error": "Something went wrong on our end. Please try again.",
    "bad-response": "The hub sent an unexpected reply. Please try again.",
    "network": "Couldn’t reach the hub. Check your connection and try again.",
    "not-configured": "This app isn’t connected yet (the API address in config.js is missing).",
    "forbidden": "Only pastors can do that.",
    "not-found": "That wasn’t found. It may have been changed by someone else.",
    "cannot-remove-last-pastor": "There must always be at least one active pastor."
  };

  function messageFor(res) {
    return (res && res.message) || MESSAGES[res && res.error] || MESSAGES["server-error"];
  }

  /* ---------------- API ---------------- */

  async function api(action, payload) {
    const body = Object.assign({ action: action }, payload || {});
    if (MOCK) return mockApi(body);
    if (typeof API !== "string" || !/^https:\/\//.test(API)) return { ok: false, error: "not-configured" };
    let res;
    try {
      // Plain-text POST (no Content-Type header) so Apps Script needs no CORS preflight.
      res = await fetch(API, { method: "POST", body: JSON.stringify(body), redirect: "follow" });
    } catch (e) {
      return { ok: false, error: "network" };
    }
    try {
      const data = await res.json();
      if (!data || typeof data !== "object") return { ok: false, error: "bad-response" };
      return data;
    } catch (e) {
      // Google sometimes answers with an HTML error page.
      return { ok: false, error: "bad-response" };
    }
  }

  /* ---------------- ?mock=1 fixtures (no backend) ---------------- */

  // Placeholder people only (example.org). Extra switches: &as=pastor|elder|design|calendar|member picks who you are,
  // &empty=1 shows the empty This week / design / calendar states, &quota=ok hides the low-quota banner, &fail=prefs makes the
  // Assignment emails toggle fail (to see the revert + toast), &view=week opens the Calendar in Week view.
  const MOCK_CODE = "123456";
  const MOCK_TOKEN = "mock_token_0000000000000000000000000000000000";
  const MOCK_ROLES = ["pastor", "elder", "group_leader", "design", "calendar"];
  // Mirrors the server AREAS config. invite: true = Projects/Updates (pastor/elder, or invited to a project).
  const MOCK_AREA_CONFIG = [
    { key: "projects", title: "Projects", roles: ["pastor", "elder"], invite: true, state: "built" },
    { key: "updates", title: "Updates", roles: ["pastor", "elder"], invite: true, state: "built" },
    { key: "shepherding", title: "Shepherding", roles: ["pastor", "elder"], state: "soon" },
    { key: "community_groups", title: "Community Groups", roles: ["pastor", "elder", "group_leader"], state: "soon" },
    { key: "design_requests", title: "Design requests", roles: ["pastor", "elder", "design"], state: "built" },
    { key: "calendar", title: "Calendar", roles: ["pastor", "elder", "calendar"], state: "built" },
    { key: "journey_class", title: "Journey Class", roles: ["pastor", "elder"], state: "soon" }
  ];
  // Mock people "invited" to a project (assigned a task). The design and calendar mock people are not.
  const MOCK_INVITED = { "mock-person-5": true };
  const MOCK_DAY = 24 * 60 * 60 * 1000;
  const mockIso = function (daysAgo) { return new Date(Date.now() - daysAgo * MOCK_DAY).toISOString(); };
  function mockDevice(id, label, created, seen, revoked, current) {
    return { id: id, label: label, createdAt: mockIso(created), lastSeenAt: mockIso(seen),
      revoked: !!revoked, expired: false, current: !!current };
  }
  const mockPeople = [
    { id: "mock-person-1", name: "Sample Pastor", email: "pastor@example.org", roles: ["pastor", "elder", "design"],
      devices: [mockDevice("mock-dev-1", "iPhone · Home Screen app", 20, 0, false, true),
                mockDevice("mock-dev-2", "Mac · browser", 40, 6)] },
    { id: "mock-person-2", name: "Sample Elder", email: "elder@example.org", roles: ["elder"],
      devices: [mockDevice("mock-dev-3", "iPhone · Home Screen app", 12, 1)] },
    { id: "mock-person-3", name: "Design Volunteer", email: "design@example.org", roles: ["design"],
      devices: [mockDevice("mock-dev-4", "Android · browser", 8, 2), mockDevice("mock-dev-5", "iPad · browser", 60, 50, true)] },
    { id: "mock-person-4", name: "Calendar Helper", email: "calendar@example.org", roles: ["group_leader", "calendar"], devices: [] },
    { id: "mock-person-5", name: "Team Member", email: "member@example.org", roles: [],
      devices: [mockDevice("mock-dev-6", "iPhone · browser", 3, 3)] },
    { id: "mock-person-6", name: "Former Volunteer", email: "former@example.org", roles: ["design"], active: false,
      devices: [mockDevice("mock-dev-7", "iPhone · Home Screen app", 90, 70, true)] }
  ].map(function (p) {
    return Object.assign({ active: true, assignmentEmails: true, createdAt: mockIso(100), updatedAt: mockIso(5) }, p);
  });
  const MOCK_AS = { pastor: "mock-person-1", elder: "mock-person-2", design: "mock-person-3", calendar: "mock-person-4",
    member: "mock-person-5" };
  const mockMeId = MOCK_AS[params.get("as")] || MOCK_AS.pastor;
  let mockSeq = 100;
  const MOCK_EMPTY = params.get("empty") === "1";

  function mockPerson(id) { return mockPeople.filter(function (p) { return p.id === id; })[0] || null; }
  function mockHas(roles, list) { return list.some(function (r) { return roles.indexOf(r) !== -1; }); }
  /** Areas for a person (personId) or, with forRoleTable, the "What each role sees" view (inviteOnly flags). */
  function mockAreasFor(roles, personId, forRoleTable) {
    const auto = mockHas(roles, ["pastor", "elder"]);
    const access = auto || !!MOCK_INVITED[personId] || !!forRoleTable;
    return MOCK_AREA_CONFIG.filter(function (a) {
      return a.invite ? access : mockHas(roles, a.roles);
    }).map(function (a) {
      const o = { key: a.key, title: a.title, state: a.state };
      if (forRoleTable && a.invite && !auto) o.inviteOnly = true;
      return o;
    });
  }
  function mockYmd(days) {
    const d = new Date(Date.now() + days * MOCK_DAY);
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  }

  // Design requests + Calendar fixtures (placeholders; relative dates so the screens always look current).
  const mockDesign = MOCK_EMPTY ? [] : [
    { id: "mock-design-1", title: "Christmas Eve slides", details: "Lyrics and sermon title for both services.",
      neededBy: mockYmd(9), requesterId: "mock-person-1", assigneeId: "", status: "open",
      fileLinks: ["https://drive.google.com/drive/folders/example-christmas-eve"], createdAt: mockIso(0.2) },
    { id: "mock-design-2", title: "Welcome card refresh", details: "", neededBy: mockYmd(-1), requesterId: "mock-person-2",
      assigneeId: "", status: "open", fileLinks: [], createdAt: mockIso(2) },
    { id: "mock-design-3", title: "Advent week 4 graphic", details: "Square and wide versions, please.",
      neededBy: mockYmd(12), requesterId: "mock-person-2", assigneeId: "mock-person-3", status: "taken",
      fileLinks: ["https://drive.google.com/file/d/example-advent-square/view", "https://example.org/brand-guide"],
      createdAt: mockIso(3) },
    { id: "mock-design-4", title: "Membership class handout", details: "Two-sided, letter size.", neededBy: "",
      requesterId: "mock-person-1", assigneeId: "mock-person-3", status: "done",
      fileLinks: ["https://docs.google.com/document/d/example-handout/edit"], createdAt: mockIso(9) }
  ].map(function (r) { return Object.assign({ updatedAt: r.createdAt }, r); });
  const mockEvents = MOCK_EMPTY ? [] : [
    { id: "mock-event-1", title: "Prayer breakfast", date: mockYmd(-2), startTime: "07:30", endTime: "08:30",
      location: "Fellowship hall", notes: "" },
    { id: "mock-event-2", title: "Staff meeting", date: mockYmd(0), startTime: "10:00", endTime: "11:00",
      location: "Church office", notes: "" },
    { id: "mock-event-3", title: "Youth night", date: mockYmd(0), startTime: "18:30", endTime: "20:00",
      location: "Youth room", notes: "Pizza at 6:30, games after." },
    { id: "mock-event-4", title: "Decorating the sanctuary", date: mockYmd(1), startTime: "", endTime: "",
      location: "Sanctuary", notes: "" },
    { id: "mock-event-5", title: "Choir rehearsal", date: mockYmd(4), startTime: "19:00", endTime: "",
      location: "", notes: "" },
    { id: "mock-event-6", title: "Christmas Eve services", date: mockYmd(12), startTime: "17:00", endTime: "20:15",
      location: "Sanctuary", notes: "Two services: 5:00 and 7:00." },
    // -20 and +75 are outside the default window (today − 7 … +62): they load only when you page to that month/week.
    { id: "mock-event-7", title: "Volunteer thank-you dinner", date: mockYmd(-20), startTime: "18:00", endTime: "20:00",
      location: "Fellowship hall", notes: "" },
    { id: "mock-event-8", title: "Elders retreat", date: mockYmd(33), startTime: "", endTime: "",
      location: "Retreat center", notes: "" },
    { id: "mock-event-9", title: "Baptism Sunday", date: mockYmd(75), startTime: "10:30", endTime: "12:00",
      location: "Sanctuary", notes: "" }
  ].map(function (e, i) { return Object.assign({ createdBy: "mock-person-4", createdAt: mockIso(20 - i), updatedAt: mockIso(5) }, e); });

  function mockPublicDesign(r, me) {
    const req = mockPerson(r.requesterId);
    const asg = r.assigneeId ? mockPerson(r.assigneeId) : null;
    return Object.assign(mockClone(r), {
      requesterName: req ? req.name : "Unknown", requesterActive: !!(req && req.active),
      assigneeName: asg ? asg.name : "", assigneeActive: !!(asg && asg.active),
      canEdit: r.requesterId === me.id || (!!r.assigneeId && r.assigneeId === me.id) || mockHas(me.roles, ["pastor", "elder"]),
      canDelete: r.requesterId === me.id || me.roles.indexOf("pastor") !== -1
    });
  }
  function mockPublicEvent(e) {
    const by = mockPerson(e.createdBy);
    return Object.assign(mockClone(e), { createdByName: by ? by.name : "Unknown" });
  }
  function mockLinks(v) {
    const lines = String(v || "").split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    return lines.every(function (s) { return /^https?:\/\/[^\s<>"'`]+$/i.test(s); }) && lines.length <= 20 ? lines : null;
  }
  const MOCK_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
  const MOCK_HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
  function mockPublicMe(p) {
    return { id: p.id, name: p.name, email: p.email, roles: p.roles.slice(), assignmentEmails: p.assignmentEmails };
  }
  function mockAuth(body) {
    const me = mockPerson(mockMeId);
    if (body.token !== MOCK_TOKEN || !me || !me.active) return null;
    const dev = me.devices.filter(function (d) { return d.current; })[0];
    if (dev && dev.revoked) return null;
    return me;
  }
  function mockOtherPastors(excludeId) {
    return mockPeople.filter(function (p) {
      return p.id !== excludeId && p.active && p.roles.indexOf("pastor") !== -1;
    }).length;
  }
  function mockClone(v) { return JSON.parse(JSON.stringify(v)); }

  function mockHandle(body) {
    const SIGNED_OUT = { ok: false, error: "signed-out", message: "Please sign in again." };
    const FORBIDDEN = { ok: false, error: "forbidden", message: "Only pastors can do that." };
    switch (body.action) {
      case "requestCode":
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email || "").trim())) {
          return { ok: false, error: "validation-error", message: "Please enter a valid email address." };
        }
        return { ok: true, message: "If that email is on our list, a code is on its way." };
      case "verifyCode": {
        if (body.code !== MOCK_CODE) {
          return { ok: false, error: "invalid-code", message: MESSAGES["invalid-code"], triesLeft: 4 };
        }
        const me = mockPerson(mockMeId);
        me.devices.forEach(function (d) { if (d.current) d.revoked = false; });
        return { ok: true, token: MOCK_TOKEN, me: mockPublicMe(me), areas: mockAreasFor(me.roles, me.id) };
      }
      case "me": {
        const me = mockAuth(body);
        return me ? { ok: true, me: mockPublicMe(me), areas: mockAreasFor(me.roles, me.id) } : SIGNED_OUT;
      }
      case "signOut":
        return mockAuth(body) ? { ok: true } : SIGNED_OUT;
      case "getHome": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        const empty = params.get("empty") === "1";
        const dev = me.devices.filter(function (d) { return d.current; })[0] || mockDevice("mock-dev-x", "Browser", 1, 0);
        return {
          ok: true,
          me: mockPublicMe(me),
          areas: mockAreasFor(me.roles, me.id),
          thisWeek: empty ? { dueThisWeek: 0, waiting: 0 } : { dueThisWeek: 3, waiting: 2 },
          topProject: empty ? null
            : { id: "mock-project-1", title: "Christmas Eve service", dueDate: "2026-12-24", done: 7, total: 12, progress: 7 / 12 },
          device: { id: dev.id, label: dev.label, createdAt: dev.createdAt, lastSeenAt: dev.lastSeenAt, revoked: false }
        };
      }
      case "updatePreferences": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        if (params.get("fail") === "prefs") return { ok: false, error: "busy", message: "The hub is busy. Please try again in a moment." };
        if (typeof body.assignmentEmails !== "boolean") return { ok: false, error: "validation-error", message: "assignmentEmails must be true or false." };
        me.assignmentEmails = body.assignmentEmails;
        return { ok: true, me: mockPublicMe(me) };
      }
      case "listPeopleAdmin": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        if (me.roles.indexOf("pastor") === -1) return FORBIDDEN;
        const people = mockClone(mockPeople).sort(function (a, b) {
          if (a.active !== b.active) return a.active ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const remaining = params.get("quota") === "ok" ? 1320 : 240;
        return {
          ok: true,
          people: people,
          emailQuota: { remaining: remaining, warning: remaining < 300 },
          roles: MOCK_ROLES.slice(),
          roleAreas: MOCK_ROLES.map(function (r) { return { role: r, areas: mockAreasFor([r], null, true) }; })
            .concat([{ role: null, areas: mockAreasFor([], null, true) }])
        };
      }
      case "savePerson": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        if (me.roles.indexOf("pastor") === -1) return FORBIDDEN;
        const name = String(body.name || "").replace(/\s+/g, " ").trim();
        const email = String(body.email || "").trim().toLowerCase();
        if (!name) return { ok: false, error: "validation-error", message: "Please enter a name.", field: "name" };
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "validation-error", message: "Please enter a valid email address.", field: "email" };
        const roles = Array.isArray(body.roles) ? body.roles : null;
        if (!roles || roles.some(function (r) { return MOCK_ROLES.indexOf(r) === -1; })) {
          return { ok: false, error: "validation-error", message: "Roles must come from: " + MOCK_ROLES.join(", ") + ".", field: "roles" };
        }
        const cleanRoles = MOCK_ROLES.filter(function (r) { return roles.indexOf(r) !== -1; });
        const existing = body.id ? mockPerson(body.id) : null;
        if (body.id && !existing) return { ok: false, error: "not-found", message: "That person was not found." };
        if (mockPeople.some(function (p) { return p !== existing && p.email === email; })) {
          return { ok: false, error: "validation-error", message: "Someone already uses that email.", field: "email" };
        }
        if (!existing) {
          const p = { id: "mock-person-" + (++mockSeq), name: name, email: email, roles: cleanRoles, active: true,
            assignmentEmails: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), devices: [] };
          mockPeople.push(p);
          return { ok: true, person: mockClone(p), revokedDevices: 0 };
        }
        const willBeActive = typeof body.active === "boolean" ? body.active : existing.active;
        const wasPastor = existing.active && existing.roles.indexOf("pastor") !== -1;
        const staysPastor = willBeActive && cleanRoles.indexOf("pastor") !== -1;
        if (wasPastor && !staysPastor && mockOtherPastors(existing.id) < 1) {
          return { ok: false, error: "cannot-remove-last-pastor", message: "There must always be at least one active pastor." };
        }
        let revoked = 0;
        if (existing.email !== email || (existing.active && !willBeActive)) {
          existing.devices.forEach(function (d) {
            if (!d.revoked && !(d.current && existing.active && willBeActive)) { d.revoked = true; revoked++; }
          });
        }
        Object.assign(existing, { name: name, email: email, roles: cleanRoles, active: willBeActive, updatedAt: new Date().toISOString() });
        return { ok: true, person: mockClone(existing), revokedDevices: revoked };
      }
      case "deactivatePerson": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        if (me.roles.indexOf("pastor") === -1) return FORBIDDEN;
        const p = mockPerson(body.id);
        if (!p) return { ok: false, error: "not-found", message: "That person was not found." };
        if (p.active && p.roles.indexOf("pastor") !== -1 && mockOtherPastors(p.id) < 1) {
          return { ok: false, error: "cannot-remove-last-pastor", message: "There must always be at least one active pastor." };
        }
        const counts = p.id === "mock-person-2" ? { activeOwnedProjects: 1, openAssignedTasks: 3 }
          : p.roles.length ? { activeOwnedProjects: 0, openAssignedTasks: 2 } : { activeOwnedProjects: 0, openAssignedTasks: 0 };
        if (body.preview === true) {
          return Object.assign({ ok: true, preview: true, alreadyInactive: !p.active }, counts);
        }
        let revoked = 0;
        p.active = false;
        p.devices.forEach(function (d) { if (!d.revoked) { d.revoked = true; revoked++; } });
        return Object.assign({ ok: true, revokedDevices: revoked, person: mockClone(p) }, counts);
      }
      case "revokeDevice": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        if (me.roles.indexOf("pastor") === -1) return FORBIDDEN;
        let found = null;
        mockPeople.forEach(function (p) { p.devices.forEach(function (d) { if (d.id === body.deviceId) found = d; }); });
        if (!found) return { ok: false, error: "not-found", message: "That device was not found." };
        found.revoked = true;
        return { ok: true, device: mockClone(found), signedOutSelf: !!found.current };
      }
      /* ---- Part 4: Design requests ---- */
      case "listDesignRequests":
      case "saveDesignRequest":
      case "updateDesignStatus":
      case "deleteDesignRequest": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        if (!mockHas(me.roles, ["pastor", "elder", "design"])) {
          return { ok: false, error: "forbidden", message: "Design requests are for pastors, elders and the design team." };
        }
        const NOT_FOUND = { ok: false, error: "not-found", message: "That request was not found. It may have been deleted." };
        const live = function (id) { return mockDesign.filter(function (r) { return r.id === id && !r.deletedAt; })[0] || null; };
        const okAssignee = function (id) { const p = id ? mockPerson(id) : null; return !id || !!(p && p.active); };
        if (body.action === "listDesignRequests") {
          const requests = mockDesign.filter(function (r) { return !r.deletedAt; })
            .sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; })
            .map(function (r) { return mockPublicDesign(r, me); });
          const assignees = mockPeople.filter(function (p) { return p.active; }).map(function (p) {
            return { id: p.id, name: p.name, design: p.roles.indexOf("design") !== -1 };
          }).sort(function (a, b) { return a.design !== b.design ? (a.design ? -1 : 1) : a.name.localeCompare(b.name); });
          return { ok: true, requests: requests, assignees: assignees, canChangeStatus: true };
        }
        if (body.action === "updateDesignStatus") {
          const r = live(body.id);
          if (!r) return NOT_FOUND;
          if (body.take === true) { r.assigneeId = me.id; r.status = "taken"; }
          else {
            if (body.status !== undefined) {
              if (["open", "taken", "done"].indexOf(body.status) === -1) return { ok: false, error: "validation-error", message: "Status must be open, taken or done.", field: "status" };
              r.status = body.status;
            }
            if (body.assigneeId !== undefined) {
              if (!okAssignee(body.assigneeId)) return { ok: false, error: "validation-error", message: "Pick someone who is active on the hub.", field: "assigneeId" };
              r.assigneeId = body.assigneeId || "";
            }
          }
          r.updatedAt = new Date().toISOString();
          return { ok: true, request: mockPublicDesign(r, me) };
        }
        if (body.action === "deleteDesignRequest") {
          const r = live(body.id);
          if (!r) return NOT_FOUND;
          if (!mockPublicDesign(r, me).canDelete) return { ok: false, error: "forbidden", message: "Only the person who asked, or a pastor, can delete this request." };
          r.deletedAt = new Date().toISOString();
          return { ok: true, id: r.id };
        }
        // saveDesignRequest
        const title = String(body.title || "").replace(/\s+/g, " ").trim();
        if (!title) return { ok: false, error: "validation-error", message: "Please give the request a title.", field: "title" };
        const neededBy = String(body.neededBy || "").trim();
        if (neededBy && !MOCK_YMD_RE.test(neededBy)) return { ok: false, error: "validation-error", message: "Needed-by must be a date (YYYY-MM-DD) or blank.", field: "neededBy" };
        const links = mockLinks(body.fileLinks);
        if (!links) return { ok: false, error: "validation-error", message: "File links: one link per line, each starting with https:// (up to 20).", field: "fileLinks" };
        const assigneeId = String(body.assigneeId || "");
        if (!okAssignee(assigneeId)) return { ok: false, error: "validation-error", message: "Pick someone who is active on the hub.", field: "assigneeId" };
        const now = new Date().toISOString();
        const fields = { title: title, details: String(body.details || "").trim(), neededBy: neededBy, assigneeId: assigneeId, fileLinks: links };
        if (!body.id) {
          const r = Object.assign({ id: "mock-design-" + (++mockSeq), requesterId: me.id, createdAt: now, updatedAt: now,
            status: body.status || (assigneeId ? "taken" : "open") }, fields);
          mockDesign.push(r);
          return { ok: true, request: mockPublicDesign(r, me) };
        }
        const r = live(body.id);
        if (!r) return NOT_FOUND;
        if (!mockPublicDesign(r, me).canEdit) return { ok: false, error: "forbidden", message: "Only the person who asked, the person it is assigned to, pastors and elders can edit this request." };
        Object.assign(r, fields, { updatedAt: now });
        if (body.status) r.status = body.status;
        return { ok: true, request: mockPublicDesign(r, me) };
      }
      /* ---- Part 4: Calendar ---- */
      case "listEvents":
      case "saveEvent":
      case "deleteEvent": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        if (!mockHas(me.roles, ["pastor", "elder", "calendar"])) {
          return { ok: false, error: "forbidden", message: "The calendar is for pastors, elders and the calendar team." };
        }
        const canEdit = mockHas(me.roles, ["pastor", "calendar"]);
        const today = mockYmd(0);
        if (body.action === "listEvents") {
          let from = mockYmd(-7);
          let to = mockYmd(62);
          if (body.from || body.to) {
            const okDay = function (s) { return MOCK_YMD_RE.test(String(s || "")) && !isNaN(new Date(s + "T00:00:00Z").getTime()); };
            if (!okDay(body.from) || !okDay(body.to) || body.from > body.to ||
                (new Date(body.to) - new Date(body.from)) / 86400000 > 365) {
              return { ok: false, error: "validation-error", message: "That date range is not valid.", field: "from" };
            }
            from = body.from;
            to = body.to;
          }
          const events = mockEvents.filter(function (e) { return !e.deletedAt && e.date >= from && e.date <= to; }).sort(function (a, b) {
            if (a.date !== b.date) return a.date < b.date ? -1 : 1;
            if (a.startTime !== b.startTime) return a.startTime < b.startTime ? -1 : 1;
            return a.createdAt < b.createdAt ? -1 : 1;
          }).map(mockPublicEvent);
          return { ok: true, today: today, from: from, to: to, events: events, canEdit: canEdit };
        }
        if (!canEdit) return { ok: false, error: "forbidden", message: "Only pastors and the calendar team can add or change events." };
        const NOT_FOUND = { ok: false, error: "not-found", message: "That event was not found. It may have been deleted." };
        const live = function (id) { return mockEvents.filter(function (e) { return e.id === id && !e.deletedAt; })[0] || null; };
        if (body.action === "deleteEvent") {
          const e = live(body.id);
          if (!e) return NOT_FOUND;
          e.deletedAt = new Date().toISOString();
          return { ok: true, id: e.id };
        }
        const title = String(body.title || "").replace(/\s+/g, " ").trim();
        if (!title) return { ok: false, error: "validation-error", message: "Please give the event a title.", field: "title" };
        if (!MOCK_YMD_RE.test(String(body.date || ""))) return { ok: false, error: "validation-error", message: "Please pick a date.", field: "date" };
        const start = String(body.startTime || "");
        const end = String(body.endTime || "");
        if (start && !MOCK_HM_RE.test(start)) return { ok: false, error: "validation-error", message: "Start time must be HH:MM (24-hour) or blank.", field: "startTime" };
        if (end && !MOCK_HM_RE.test(end)) return { ok: false, error: "validation-error", message: "End time must be HH:MM (24-hour) or blank.", field: "endTime" };
        if (end && !start) return { ok: false, error: "validation-error", message: "Add a start time before an end time.", field: "startTime" };
        if (start && end && end < start) return { ok: false, error: "validation-error", message: "The event can’t end before it starts.", field: "endTime" };
        const now = new Date().toISOString();
        const fields = { title: title, date: body.date, startTime: start, endTime: end,
          location: String(body.location || "").trim(), notes: String(body.notes || "").trim(), updatedAt: now };
        if (!body.id) {
          const e = Object.assign({ id: "mock-event-" + (++mockSeq), createdBy: me.id, createdAt: now }, fields);
          mockEvents.push(e);
          return { ok: true, event: mockPublicEvent(e) };
        }
        const e = live(body.id);
        if (!e) return NOT_FOUND;
        Object.assign(e, fields);
        return { ok: true, event: mockPublicEvent(e) };
      }
      default:
        return { ok: false, error: "validation-error", message: "Unknown action." };
    }
  }

  function mockApi(body) {
    const delay = /^(getHome|listPeopleAdmin|listDesignRequests|listEvents)$/.test(body.action) ? 700 : 450;
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(mockHandle(body)); }, delay);
    });
  }

  /* ---------------- DOM helpers ---------------- */

  const $ = function (id) { return document.getElementById(id); };
  const views = ["viewLoading", "viewError", "viewSignIn", "viewHome", "viewProjects", "viewUpdates", "viewMe", "viewPeople",
    "viewDesign", "viewCalendar"];
  // Views that belong to the signed-in app: they get the bottom tab bar. Only Home keeps the brand top bar.
  const TAB_VIEWS = { viewHome: true, viewProjects: true, viewUpdates: true, viewMe: true, viewPeople: true,
    viewDesign: true, viewCalendar: true };

  function show(viewId) {
    views.forEach(function (v) { $(v).hidden = v !== viewId; });
    const inApp = !!TAB_VIEWS[viewId];
    $("tabbar").hidden = !inApp;
    document.body.classList.toggle("tabs", inApp);
    $("topBar").hidden = inApp && viewId !== "viewHome";
    window.scrollTo(0, 0);
  }

  function setBusy(btn, busy) {
    btn.disabled = busy;
    btn.classList.toggle("busy", busy);
    btn.setAttribute("aria-busy", busy ? "true" : "false");
  }

  function setError(el, text) {
    el.textContent = text || "";
    el.classList.remove("shake");
    if (text) { void el.offsetWidth; el.classList.add("shake"); }
  }

  let toastTimer = 0;
  function toast(text) {
    const t = $("toast");
    t.textContent = text;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 3200);
  }

  function deviceLabel() {
    const ua = navigator.userAgent || "";
    let device = "Browser";
    if (/iPhone/.test(ua)) device = "iPhone";
    else if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) device = "iPad";
    else if (/Android/.test(ua)) device = "Android";
    else if (/Macintosh/.test(ua)) device = "Mac";
    else if (/Windows/.test(ua)) device = "Windows";
    return device + (isStandalone() ? " · Home Screen app" : " · browser");
  }

  function isStandalone() {
    return navigator.standalone === true ||
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
  }

  function isIOS() {
    const ua = navigator.userAgent || "";
    return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  }

  /* ---------------- sign-in ---------------- */

  const emailForm = $("emailForm");
  const emailInput = $("email");
  const codeForm = $("codeForm");
  const codeInput = $("code");
  const otp = $("otp");
  const slots = Array.prototype.slice.call(otp.querySelectorAll(".otp-slots span"));
  let pendingEmail = "";
  let verifying = false;
  let cooldownTimer = 0;

  function showSignIn(opts) {
    opts = opts || {};
    $("avatar").textContent = "·";
    $("avatar").classList.remove("on");
    $("avatar").disabled = true;
    $("iosHint").hidden = !(isIOS() && !isStandalone());
    $("mockHint").hidden = !MOCK;
    if (opts.step === "code" && pendingEmail) {
      enterCodeStep();
    } else {
      enterEmailStep();
    }
    show("viewSignIn");
  }

  function enterEmailStep() {
    codeForm.hidden = true;
    emailInput.readOnly = false;
    $("sendBtn").hidden = false;
    if (!emailInput.value) emailInput.value = store.get(EMAIL_KEY) || "";
    setError($("emailErr"), "");
  }

  function enterCodeStep() {
    emailInput.value = pendingEmail;
    emailInput.readOnly = true;
    $("sendBtn").hidden = true;
    codeForm.hidden = false;
    $("sentTo").textContent = "If " + pendingEmail + " is on our list, a 6-digit code is on its way.";
    codeInput.value = "";
    renderSlots();
    setError($("codeErr"), "");
    startCooldown(RESEND_COOLDOWN_SEC);
    setTimeout(function () { codeInput.focus(); }, 50);
  }

  emailForm.addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const email = emailInput.value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError($("emailErr"), MESSAGES["validation-error"]);
      emailInput.focus();
      return;
    }
    setError($("emailErr"), "");
    const btn = $("sendBtn");
    setBusy(btn, true);
    const res = await api("requestCode", { email: email });
    setBusy(btn, false);
    if (res.ok) {
      pendingEmail = email;
      store.set(EMAIL_KEY, email);
      enterCodeStep();
    } else if (res.error === "rate-limited") {
      // A code was already sent recently; let them type it in.
      pendingEmail = email;
      enterCodeStep();
      startCooldown(res.retryAfterSec || RESEND_COOLDOWN_SEC);
      setError($("codeErr"), messageFor(res));
    } else {
      setError($("emailErr"), messageFor(res));
    }
  });

  function renderSlots() {
    const v = codeInput.value;
    const focused = document.activeElement === codeInput;
    otp.classList.toggle("focus", focused);
    slots.forEach(function (s, i) {
      s.textContent = v.charAt(i) || "";
      s.classList.toggle("filled", i < v.length);
      s.classList.toggle("active", i === Math.min(v.length, 5));
    });
  }

  codeInput.addEventListener("input", function () {
    const clean = codeInput.value.replace(/\D/g, "").slice(0, 6);
    if (clean !== codeInput.value) codeInput.value = clean;
    otp.classList.remove("bad");
    renderSlots();
    if (clean.length === 6) submitCode();
  });
  codeInput.addEventListener("focus", renderSlots);
  codeInput.addEventListener("blur", renderSlots);
  // Keep the caret at the end so typing/backspace always edits the last slot.
  codeInput.addEventListener("keyup", function () {
    const n = codeInput.value.length;
    try { codeInput.setSelectionRange(n, n); } catch (e) { /* ignore */ }
  });

  codeForm.addEventListener("submit", function (ev) {
    ev.preventDefault();
    submitCode();
  });

  async function submitCode() {
    if (verifying) return;
    const code = codeInput.value;
    if (!/^\d{6}$/.test(code)) {
      setError($("codeErr"), "Enter the 6-digit code from your email.");
      return;
    }
    verifying = true;
    const btn = $("verifyBtn");
    setBusy(btn, true);
    setError($("codeErr"), "");
    const res = await api("verifyCode", { email: pendingEmail, code: code, label: deviceLabel() });
    setBusy(btn, false);
    verifying = false;
    if (res.ok && typeof res.token === "string") {
      store.set(TOKEN_KEY, res.token);
      codeInput.value = "";
      pendingEmail = "";
      onSignedIn(res);
      return;
    }
    otp.classList.add("bad");
    let msg = messageFor(res);
    if (res.error === "invalid-code" && typeof res.triesLeft === "number") {
      msg += " " + res.triesLeft + (res.triesLeft === 1 ? " try left." : " tries left.");
    }
    setError($("codeErr"), msg);
    codeInput.value = "";
    renderSlots();
    codeInput.focus();
  }

  function startCooldown(sec) {
    const btn = $("resendBtn");
    const label = btn.querySelector(".btn-label");
    let left = Math.max(1, Math.round(sec));
    clearInterval(cooldownTimer);
    btn.disabled = true;
    label.textContent = "Resend code (" + left + "s)";
    cooldownTimer = setInterval(function () {
      left -= 1;
      if (left <= 0) {
        clearInterval(cooldownTimer);
        btn.disabled = false;
        label.textContent = "Resend code";
      } else {
        label.textContent = "Resend code (" + left + "s)";
      }
    }, 1000);
  }

  $("resendBtn").addEventListener("click", async function () {
    const btn = $("resendBtn");
    setBusy(btn, true);
    const res = await api("requestCode", { email: pendingEmail });
    setBusy(btn, false);
    if (res.ok) {
      setError($("codeErr"), "");
      otp.classList.remove("bad");
      codeInput.value = "";
      renderSlots();
      startCooldown(RESEND_COOLDOWN_SEC);
      toast("New code sent. Older codes no longer work.");
      codeInput.focus();
    } else {
      if (res.error === "rate-limited") startCooldown(res.retryAfterSec || RESEND_COOLDOWN_SEC);
      setError($("codeErr"), messageFor(res));
    }
  });

  $("changeBtn").addEventListener("click", function () {
    clearInterval(cooldownTimer);
    pendingEmail = "";
    codeInput.value = "";
    enterEmailStep();
    emailInput.focus();
    emailInput.select();
  });

  /* ---------------- small helpers ---------------- */

  const SVG_NS = "http://www.w3.org/2000/svg";
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function icon(name, cls) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "ico" + (cls ? " " + cls : ""));
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", "#i-" + name);
    svg.appendChild(use);
    return svg;
  }

  function initials(name) {
    const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return "·";
    const a = parts[0].charAt(0);
    const b = parts.length > 1 ? parts[parts.length - 1].charAt(0) : "";
    return (a + b).toUpperCase();
  }

  function firstName(name) {
    const n = String(name || "").trim();
    return n.split(/\s+/)[0] || n;
  }

  function roleLabels(roles) {
    return (Array.isArray(roles) ? roles : []).map(function (r) { return ROLE_LABELS[r]; }).filter(Boolean);
  }

  function fillRolePills(box, roles, emptyLabel, emptyClass) {
    box.textContent = "";
    const labels = roleLabels(roles);
    if (!labels.length) {
      box.appendChild(el("span", "pill " + (emptyClass || "ok"), emptyLabel || "Team member"));
      return;
    }
    labels.forEach(function (label) { box.appendChild(el("span", "pill ok", label)); });
  }

  function plural(n, one, many) {
    n = Number(n) || 0;
    return n + " " + (n === 1 ? one : many);
  }

  function fmtDate(iso) {
    const d = new Date(iso);
    if (!iso || isNaN(d.getTime())) return "—";
    const opts = d.getFullYear() === new Date().getFullYear()
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" };
    return d.toLocaleDateString(undefined, opts);
  }

  /* Calendar dates (YYYY-MM-DD) are plain days: format them in UTC so the phone's timezone never shifts them. */
  const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
  function localYmd() {
    const d = new Date();
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  }
  function addDaysYmd(ymd, n) {
    const d = new Date(ymd + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  /** "Wed, Dec 10" (adds the year when it isn't this year). */
  function fmtDay(ymd) {
    if (!YMD_RE.test(String(ymd || ""))) return "";
    const d = new Date(ymd + "T00:00:00Z");
    const opts = { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" };
    if (ymd.slice(0, 4) !== localYmd().slice(0, 4)) opts.year = "numeric";
    return d.toLocaleDateString(undefined, opts);
  }
  /** "14:05" → "2:05 PM". */
  function fmtTime(hm) {
    const m = /^(\d{2}):(\d{2})$/.exec(String(hm || ""));
    if (!m) return "";
    const h = Number(m[1]);
    return ((h % 12) || 12) + ":" + m[2] + (h < 12 ? " AM" : " PM");
  }

  /* ---------------- session state ---------------- */

  const state = { me: null, areas: [], device: null, home: null, homeAt: 0, people: null,
    design: null, designFilter: "open", cal: null,
    // Calendar view: "month" | "week", and the selected day (null = today). ?mock=1&view=week opens Week.
    calView: MOCK && params.get("view") === "week" ? "week" : "month", calDay: null };
  const HOME_STALE_MS = 60 * 1000;
  let homeSeq = 0;
  let peopleSeq = 0;
  let designSeq = 0;
  let calSeq = 0;
  let calPending = {}; // "from|to" windows being fetched by ensureCalRange()

  function token() { return store.get(TOKEN_KEY) || ""; }
  function hasRole(r) { return !!(state.me && Array.isArray(state.me.roles) && state.me.roles.indexOf(r) !== -1); }
  function isPastor() { return hasRole("pastor"); }
  function hasArea(key) { return (state.areas || []).some(function (a) { return a && a.key === key; }); }

  function applySession(res) {
    if (res && res.me) state.me = res.me;
    if (res && Array.isArray(res.areas)) state.areas = res.areas;
    if (res && res.device) state.device = res.device;
    const avatar = $("avatar");
    avatar.textContent = initials(state.me && state.me.name);
    avatar.classList.add("on");
    avatar.disabled = false;
    // Projects / Updates tabs only when the server includes them (invitation-only, spec Part 4).
    Array.prototype.forEach.call($("tabbar").querySelectorAll("a[data-area]"), function (a) {
      a.hidden = !hasArea(a.dataset.area);
    });
  }

  function resetSession() {
    closeAllSheets();
    state.me = null;
    state.areas = [];
    state.device = null;
    state.home = null;
    state.homeAt = 0;
    state.people = null;
    state.design = null;
    state.designFilter = "open";
    state.cal = null;
    state.calView = "month";
    state.calDay = null;
    calPending = {};
    homeSeq++;
    peopleSeq++;
    designSeq++;
    calSeq++;
  }

  /** Any call may come back signed-out (revoked, expired, deactivated): drop the token and show sign-in. */
  function handleSignedOut(res) {
    if (!res || res.error !== "signed-out") return false;
    store.del(TOKEN_KEY);
    resetSession();
    showSignIn();
    toast(MESSAGES["signed-out"]);
    return true;
  }

  function onSignedIn(res) {
    state.home = null;
    state.people = null;
    state.design = null;
    state.cal = null;
    applySession(res);
    route();
  }

  /* ---------------- router (#home, #projects, #updates, #me, #people, #design, #calendar) ---------------- */

  const ROUTES = { home: "viewHome", projects: "viewProjects", updates: "viewUpdates", me: "viewMe", people: "viewPeople",
    design: "viewDesign", calendar: "viewCalendar" };
  // Routes that need an area from the server's list (the server refuses the data anyway).
  const ROUTE_AREAS = { projects: "projects", updates: "updates", design: "design_requests", calendar: "calendar" };
  // Which tab is highlighted for each route (area screens are reached from Home).
  const ROUTE_TABS = { people: "me", design: "home", calendar: "home" };

  function currentRoute() {
    const h = location.hash.replace(/^#\/?/, "").split("/")[0];
    return ROUTES[h] ? h : "home";
  }

  function setHash(name) {
    try { history.replaceState(null, "", "#" + name); } catch (e) { location.hash = "#" + name; }
  }

  function route() {
    if (!state.me) return;
    let name = currentRoute();
    if (name === "people" && !isPastor()) { setHash("me"); name = "me"; } // route guard (server refuses too)
    if (ROUTE_AREAS[name] && !hasArea(ROUTE_AREAS[name])) { setHash("home"); name = "home"; }
    closeAllSheets();
    show(ROUTES[name]);
    const tab = ROUTE_TABS[name] || name;
    Array.prototype.forEach.call($("tabbar").querySelectorAll("a"), function (a) {
      if (a.dataset.tab === tab) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    if (name === "home") enterHome();
    else if (name === "me") enterMe();
    else if (name === "people") loadPeople();
    else if (name === "design") loadDesign();
    else if (name === "calendar") loadCalendar();
  }

  window.addEventListener("hashchange", route);

  $("tabbar").addEventListener("click", function (ev) {
    const a = ev.target.closest("a[data-tab]");
    if (a && a.getAttribute("aria-current") === "page") window.scrollTo({ top: 0, behavior: "smooth" });
  });

  $("avatar").addEventListener("click", function () {
    if (state.me) location.hash = "#me";
  });

  /* ---------------- Home ---------------- */

  const AREA_ICONS = { projects: 1, shepherding: 1, community_groups: 1, design_requests: 1, calendar: 1, journey_class: 1 };
  const AREA_ROUTES = { projects: "#projects", design_requests: "#design", calendar: "#calendar" };
  const AREA_SUBS = { design_requests: "Requests and files", calendar: "What’s coming up" };
  // Area keys that are tabs, not Home tiles.
  const NON_TILE_AREAS = { updates: true };

  function showHomeSkeleton() {
    $("homeSkel").hidden = false;
    $("homeBody").hidden = true;
  }

  function enterHome() {
    if (state.home) renderHome();
    else showHomeSkeleton();
    if (!state.home || Date.now() - state.homeAt > HOME_STALE_MS) loadHome();
  }

  async function loadHome() {
    const seq = ++homeSeq;
    const res = await api("getHome", { token: token() });
    if (seq !== homeSeq) return false;
    if (res.ok) {
      applySession(res);
      state.home = res;
      state.homeAt = Date.now();
      if (!$("viewHome").hidden) renderHome();
      if (!$("viewMe").hidden) renderMe();
      return true;
    }
    if (handleSignedOut(res)) return false;
    if (!state.home && !$("viewHome").hidden) {
      $("errorText").textContent = messageFor(res);
      show("viewError");
    } else if (!$("viewHome").hidden) {
      toast(messageFor(res));
    }
    return false;
  }

  function renderHome() {
    const h = state.home || {};
    const me = state.me || {};
    $("homeFirst").textContent = firstName(me.name);
    fillRolePills($("rolePills"), me.roles);

    const wk = h.thisWeek || {};
    const due = Number(wk.dueThisWeek) || 0;
    const waiting = Number(wk.waiting) || 0;
    let line;
    if (!due && !waiting) line = "Nothing due this week";
    else {
      line = (due ? plural(due, "task due", "tasks due") : "Nothing due") + ", " +
        (waiting ? waiting + " waiting on others" : "nothing waiting");
    }
    $("weekLine").textContent = line;

    const tp = h.topProject;
    $("weekProject").hidden = !tp;
    $("weekEmpty").hidden = !!tp;
    if (tp) {
      const total = Number(tp.total) || 0;
      const done = Number(tp.done) || 0;
      const pct = Math.max(0, Math.min(1, Number(tp.progress) || 0));
      const wrap = $("weekBarWrap");
      wrap.setAttribute("aria-valuenow", String(Math.round(pct * 100)));
      wrap.setAttribute("aria-label", "Progress: " + String(tp.title || ""));
      $("weekSub").textContent = String(tp.title || "") + " · " + (total ? done + " of " + total + " done" : "no tasks yet");
      const bar = $("weekBar");
      bar.style.transform = "scaleX(0)";
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { bar.style.transform = "scaleX(" + pct + ")"; });
      });
    }

    const tiles = renderAreas(due);
    $("areasLabel").hidden = !tiles;
    $("areaGrid").hidden = !tiles;
    $("areasHint").hidden = (isPastor() || hasRole("elder")) && tiles > 0;
    $("areasHintText").textContent = tiles
      ? "You see the areas for your teams. New areas show up here when a pastor adds you to a team."
      : "No areas yet. Projects shows up here once someone adds you to a project, and team areas appear when a pastor adds you to a team.";
    $("homeSkel").hidden = true;
    $("homeBody").hidden = false;
  }

  /** Draws the area tiles the server sent (never Updates, which is a tab). Returns how many tiles were drawn. */
  function renderAreas(due) {
    const grid = $("areaGrid");
    grid.textContent = "";
    let n = 0;
    (state.areas || []).forEach(function (a) {
      if (!a || NON_TILE_AREAS[a.key]) return;
      const href = a.state === "built" ? AREA_ROUTES[a.key] : null;
      const tile = el(href ? "a" : "div", "area" + (href ? "" : " soon"));
      if (href) tile.href = href;
      else tile.setAttribute("aria-disabled", "true");
      const chip = el("span", "tile");
      chip.appendChild(icon(AREA_ICONS[a.key] ? a.key : "area"));
      tile.appendChild(chip);
      tile.appendChild(el("span", "area-title", a.title));
      let sub = "Coming soon";
      if (href && a.key === "projects") sub = due > 0 ? due + " due this week" : "Projects and tasks";
      else if (href) sub = AREA_SUBS[a.key] || "";
      tile.appendChild(el("span", "area-sub", sub));
      grid.appendChild(tile);
      n++;
    });
    return n;
  }

  /* ---------------- Me ---------------- */

  let prefBusy = false;

  function enterMe() {
    renderMe();
    if (!state.home || Date.now() - state.homeAt > HOME_STALE_MS) loadHome(); // refreshes me in the background
  }

  function renderMe() {
    const me = state.me || {};
    $("meIni").textContent = initials(me.name);
    $("meName").textContent = me.name || "";
    $("meEmail").textContent = me.email || "";
    fillRolePills($("mePills"), me.roles);
    if (!prefBusy) $("prefEmails").checked = !!me.assignmentEmails;
    const d = state.device;
    $("meDevice").textContent = (d && d.label ? d.label : deviceLabel()) +
      (d && d.createdAt ? " · signed in " + fmtDate(d.createdAt) : "");
    $("peopleLink").hidden = !isPastor();
  }

  // Optimistic toggle: flip now, revert + toast if the server says no.
  $("prefEmails").addEventListener("change", async function () {
    const box = $("prefEmails");
    const want = box.checked;
    prefBusy = true;
    box.disabled = true;
    $("prefRow").classList.add("busy");
    const res = await api("updatePreferences", { token: token(), assignmentEmails: want });
    prefBusy = false;
    box.disabled = false;
    $("prefRow").classList.remove("busy");
    if (res.ok && res.me) {
      applySession(res);
      box.checked = !!res.me.assignmentEmails;
      toast(res.me.assignmentEmails ? "Assignment emails on." : "Assignment emails off.");
      return;
    }
    box.checked = !want;
    if (handleSignedOut(res)) return;
    toast(messageFor(res));
  });

  /* ---------------- People and roles (pastors only) ---------------- */

  let editing = null; // person being edited in the sheet (null = adding)

  function leaveAdmin(res) {
    // The server no longer sees this person as a pastor: drop the role locally and leave.
    if (state.me && Array.isArray(state.me.roles)) {
      state.me = Object.assign({}, state.me, { roles: state.me.roles.filter(function (r) { return r !== "pastor"; }) });
    }
    state.people = null;
    state.home = null;
    closeAllSheets();
    toast(messageFor(res));
    location.hash = "#me";
  }

  async function loadPeople() {
    const seq = ++peopleSeq;
    if (state.people) renderPeople();
    else {
      $("peopleSkel").hidden = false;
      $("peopleList").hidden = true;
      $("roleSees").hidden = true;
      $("roleSeesLabel").hidden = true;
      $("quotaBanner").hidden = true;
    }
    const res = await api("listPeopleAdmin", { token: token() });
    if (seq !== peopleSeq) return;
    if (res.ok) {
      state.people = res;
      if (!$("viewPeople").hidden) renderPeople();
      // Keep an open edit sheet in step with fresh device data.
      if (editing && !$("personSheet").hidden) {
        const fresh = (res.people || []).filter(function (p) { return p.id === editing.id; })[0];
        if (fresh) { editing = fresh; renderPersonStatus(fresh); }
      }
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveAdmin(res); return; }
    if (!state.people) {
      $("peopleSkel").hidden = true;
      const list = $("peopleList");
      list.textContent = "";
      const p = el("p", "list-empty", messageFor(res) + " ");
      const retry = el("button", "btn ghost sm", "Try again");
      retry.type = "button";
      retry.addEventListener("click", loadPeople);
      p.appendChild(retry);
      list.appendChild(p);
      list.hidden = false;
    } else {
      toast(messageFor(res));
    }
  }

  function renderPeople() {
    const data = state.people;
    if (!data) return;
    const q = data.emailQuota || {};
    $("quotaBanner").hidden = !q.warning;
    if (q.warning) {
      $("quotaText").textContent = "Email is running low today" +
        (typeof q.remaining === "number" ? ": " + q.remaining + " sends left" : "") +
        ". Assignment emails pause below 300 so sign-in codes keep working.";
    }

    const list = $("peopleList");
    list.textContent = "";
    const people = Array.isArray(data.people) ? data.people : [];
    people.forEach(function (p) { list.appendChild(personRow(p)); });
    if (!people.length) list.appendChild(el("p", "list-empty", "No people yet. Tap + to add someone."));
    $("peopleSkel").hidden = true;
    list.hidden = false;

    renderRoleSees(Array.isArray(data.roleAreas) ? data.roleAreas : []);
  }

  function personRow(p) {
    const b = el("button", "person" + (p.active ? "" : " inactive"));
    b.type = "button";
    const isP = p.active && Array.isArray(p.roles) && p.roles.indexOf("pastor") !== -1;
    const ini = el("span", "ini" + (isP ? " brand" : ""), initials(p.name));
    ini.setAttribute("aria-hidden", "true");
    const mid = el("span", "grow");
    const nm = el("span", "name", p.name);
    if (!p.active) nm.appendChild(el("span", "pill sm", "Inactive"));
    if (state.me && p.id === state.me.id) nm.appendChild(el("span", "pill sm ok", "You"));
    const pills = el("span", "pills");
    fillRolePills(pills, p.roles, "Projects only", "");
    mid.appendChild(nm);
    mid.appendChild(pills);
    b.appendChild(ini);
    b.appendChild(mid);
    b.appendChild(icon("chev", "chev"));
    b.addEventListener("click", function () { openPersonSheet(p); });
    return b;
  }

  function renderRoleSees(roleAreas) {
    const box = $("roleSees");
    box.textContent = "";
    const groups = [];
    roleAreas.forEach(function (ra) {
      // Updates is a tab that follows Projects, so it isn't listed separately.
      const areas = (Array.isArray(ra.areas) ? ra.areas : []).filter(function (a) { return a && !NON_TILE_AREAS[a.key]; });
      const sig = areas.map(function (a) { return a.key + (a.inviteOnly ? "?" : ""); }).join(",");
      const everyone = ra.role === null || ra.role === undefined;
      const label = everyone ? "Everyone" : (ROLE_LABELS[ra.role] || String(ra.role));
      const same = everyone ? null : groups.filter(function (g) { return !g.everyone && g.sig === sig; })[0];
      if (same) same.labels.push(label);
      else groups.push({ sig: sig, labels: [label], areas: areas, everyone: everyone });
    });
    groups.forEach(function (g) {
      const row = el("div", "sees-row");
      const name = g.labels.map(function (l, i) { return i === 0 ? l : l.charAt(0).toLowerCase() + l.slice(1); }).join(", ");
      row.appendChild(el("b", "", name));
      row.appendChild(el("span", "", g.areas.map(function (a) {
        return a.title + (a.inviteOnly ? " (if invited)" : a.state === "soon" ? " (soon)" : "");
      }).join(", ")));
      box.appendChild(row);
    });
    box.hidden = !groups.length;
    $("roleSeesLabel").hidden = !groups.length;
  }

  function roleBoxes() {
    return Array.prototype.slice.call($("personForm").querySelectorAll('input[name="role"]'));
  }

  function openPersonSheet(p) {
    editing = p || null;
    $("personSheetTitle").textContent = p ? "Edit person" : "Add person";
    $("pfName").value = p ? p.name : "";
    $("pfEmail").value = p ? p.email : "";
    roleBoxes().forEach(function (cb) { cb.checked = !!(p && p.roles.indexOf(cb.value) !== -1); });
    setError($("pfErr"), "");
    $("pfSave").querySelector(".btn-label").textContent = p ? "Save changes" : "Add person";
    $("pfExisting").hidden = !p;
    if (p) renderPersonStatus(p);
    // Don't pop the keyboard when just looking at someone; do when adding.
    openSheet($("personSheet"), p ? $("personSheet") : $("pfName"));
  }

  function renderPersonStatus(p) {
    const st = $("pfStatus");
    st.textContent = p.active ? "Active" : "Inactive";
    st.className = "pill" + (p.active ? " ok" : "");
    $("pfDeactivate").hidden = !p.active;
    $("pfReactivate").hidden = !!p.active;
    $("pfStatusHint").textContent = p.active
      ? "Deactivating signs them out on every device right away. Their name stays on past work."
      : "They can’t sign in. Reactivate to let them sign in again with their email.";

    const ul = $("pfDevices");
    ul.textContent = "";
    const devices = Array.isArray(p.devices) ? p.devices : [];
    if (!devices.length) ul.appendChild(el("li", "list-empty", "No devices signed in yet."));
    devices.forEach(function (d) { ul.appendChild(deviceRow(p, d)); });
  }

  function deviceRow(p, d) {
    const li = el("li");
    const mid = el("span", "grow");
    const nm = el("span", "name", d.label || "Unknown device");
    if (d.current) nm.appendChild(el("span", "pill sm ok", "This device"));
    mid.appendChild(nm);
    mid.appendChild(el("span", "sub", "Added " + fmtDate(d.createdAt) + " · Last seen " + fmtDate(d.lastSeenAt)));
    li.appendChild(mid);
    if (d.revoked) li.appendChild(el("span", "pill", "Signed out"));
    else if (d.expired) li.appendChild(el("span", "pill", "Expired"));
    else {
      const b = el("button", "btn danger sm");
      b.type = "button";
      b.appendChild(el("span", "btn-label", "Revoke"));
      b.setAttribute("aria-label", "Revoke " + (d.label || "device"));
      b.addEventListener("click", function () { revokeClick(p, d, b); });
      li.appendChild(b);
    }
    return li;
  }

  function revokeClick(p, d, btn) {
    if (d.current) {
      openConfirm({
        title: "Sign out this phone?",
        text: "This is the device you’re using now. You’ll need a new email code to sign in again.",
        okLabel: "Sign out this phone",
        run: function () { return doRevoke(p, d); }
      });
      return;
    }
    doRevoke(p, d, btn).then(function (err) { if (err) toast(err); });
  }

  /** Resolves to null when done (or handled), or an error message. */
  async function doRevoke(p, d, btn) {
    if (btn) setBusy(btn, true);
    const res = await api("revokeDevice", { token: token(), deviceId: d.id });
    if (btn) setBusy(btn, false);
    if (res.ok) {
      d.revoked = true;
      if (res.signedOutSelf) {
        store.del(TOKEN_KEY);
        resetSession();
        showSignIn();
        toast("This phone is signed out.");
        return null;
      }
      if (editing === p && !$("personSheet").hidden) renderPersonStatus(p);
      toast("Device signed out.");
      loadPeople();
      return null;
    }
    if (handleSignedOut(res)) return null;
    if (res.error === "forbidden") { leaveAdmin(res); return null; }
    return messageFor(res);
  }

  function afterPersonSaved(person, msg) {
    closeAllSheets();
    toast(msg);
    if (person && state.me && person.id === state.me.id) {
      state.me = Object.assign({}, state.me, { name: person.name, email: person.email, roles: person.roles });
      state.home = null;
      applySession(null);
      if (!isPastor()) { state.people = null; location.hash = "#me"; return; }
    }
    loadPeople();
  }

  $("addPersonBtn").addEventListener("click", function () { openPersonSheet(null); });

  $("personForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const name = $("pfName").value.replace(/\s+/g, " ").trim();
    const email = $("pfEmail").value.trim().toLowerCase();
    if (!name) { setError($("pfErr"), "Please enter a name."); $("pfName").focus(); return; }
    if (!EMAIL_RE.test(email)) { setError($("pfErr"), "Please enter a valid email address."); $("pfEmail").focus(); return; }
    const roles = roleBoxes().filter(function (cb) { return cb.checked; }).map(function (cb) { return cb.value; });
    const payload = { token: token(), name: name, email: email, roles: roles };
    const was = editing;
    if (was) payload.id = was.id;
    const btn = $("pfSave");
    setBusy(btn, true);
    setError($("pfErr"), "");
    const res = await api("savePerson", payload);
    setBusy(btn, false);
    if (res.ok) {
      let msg = was ? "Saved." : "Added. They can sign in with that email now.";
      if (res.revokedDevices) msg += " " + plural(res.revokedDevices, "device", "devices") + " signed out.";
      afterPersonSaved(res.person, msg);
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveAdmin(res); return; }
    setError($("pfErr"), messageFor(res));
    if (res.field === "email") $("pfEmail").focus();
    else if (res.field === "name") $("pfName").focus();
  });

  $("pfDeactivate").addEventListener("click", async function () {
    const p = editing;
    if (!p) return;
    const btn = $("pfDeactivate");
    setBusy(btn, true);
    const res = await api("deactivatePerson", { token: token(), id: p.id, preview: true });
    setBusy(btn, false);
    if (!res.ok) {
      if (handleSignedOut(res)) return;
      if (res.error === "forbidden") { leaveAdmin(res); return; }
      toast(messageFor(res));
      return;
    }
    const self = !!(state.me && p.id === state.me.id);
    const owned = Number(res.activeOwnedProjects) || 0;
    const open = Number(res.openAssignedTasks) || 0;
    const items = owned || open ? [
      plural(owned, "active project", "active projects") + " they own",
      plural(open, "open task", "open tasks") + " assigned to them"
    ] : [];
    openConfirm({
      title: "Deactivate " + p.name + "?",
      text: (self ? "You’ll be signed out on every device, including this one. " : "They’ll be signed out on every device right away. ") +
        "Their name stays on past work. " +
        (items.length ? "Reassign this work in Projects:" : "They have no active projects or open tasks."),
      items: items,
      okLabel: "Deactivate",
      run: async function () {
        const r = await api("deactivatePerson", { token: token(), id: p.id });
        if (r.ok) {
          const left = (Number(r.activeOwnedProjects) || 0) + (Number(r.openAssignedTasks) || 0);
          if (self) {
            store.del(TOKEN_KEY);
            resetSession();
            showSignIn();
            toast("You’ve been deactivated and signed out.");
            return null;
          }
          closeAllSheets();
          toast(p.name + " deactivated." + (left ? " Remember to reassign their work." : ""));
          loadPeople();
          return null;
        }
        if (handleSignedOut(r)) return null;
        if (r.error === "forbidden") { leaveAdmin(r); return null; }
        return messageFor(r);
      }
    });
  });

  $("pfReactivate").addEventListener("click", async function () {
    const p = editing;
    if (!p) return;
    const btn = $("pfReactivate");
    setBusy(btn, true);
    const res = await api("savePerson", { token: token(), id: p.id, name: p.name, email: p.email, roles: p.roles, active: true });
    setBusy(btn, false);
    if (res.ok) { afterPersonSaved(res.person, p.name + " can sign in again."); return; }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveAdmin(res); return; }
    toast(messageFor(res));
  });

  /* ---------------- shared list helpers (Design, Calendar) ---------------- */

  /** First-load failure: replace the skeleton with a message + Try again. */
  function showListError(skel, list, res, retry) {
    skel.hidden = true;
    list.textContent = "";
    const p = el("p", "list-empty card", messageFor(res) + " ");
    const b = el("button", "btn ghost sm", "Try again");
    b.type = "button";
    b.addEventListener("click", retry);
    p.appendChild(b);
    list.appendChild(p);
    list.hidden = false;
  }

  function emptyState(iconName, title, text) {
    const box = el("div", "empty");
    const t = el("span", "tile");
    t.appendChild(icon(iconName));
    box.appendChild(t);
    box.appendChild(el("p", "empty-title", title));
    box.appendChild(el("p", "small", text));
    return box;
  }

  /** The server no longer gives this person the area (role removed): leave it and refresh Home. */
  function leaveArea(res) {
    state.home = null;
    closeAllSheets();
    toast(messageFor(res));
    location.hash = "#home";
  }

  /* ---------------- Design requests (#design) ---------------- */

  const DESIGN_STATUS = {
    open: { label: "Open", cls: "pill" },          // grey
    taken: { label: "Taken", cls: "pill amber" },  // amber
    done: { label: "Done", cls: "pill ok" }        // sage
  };
  const LINK_RE = /^https?:\/\/[^\s<>"'`]+$/i;
  let designEditing = null; // request being edited in the sheet (null = new)

  async function loadDesign() {
    const seq = ++designSeq;
    if (state.design) renderDesign();
    else {
      $("designSkel").hidden = false;
      $("designList").hidden = true;
    }
    const res = await api("listDesignRequests", { token: token() });
    if (seq !== designSeq) return;
    if (res.ok) {
      state.design = res;
      if (!$("viewDesign").hidden) renderDesign();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.design) showListError($("designSkel"), $("designList"), res, loadDesign);
    else toast(messageFor(res));
  }

  function designRequests() { return (state.design && Array.isArray(state.design.requests)) ? state.design.requests : []; }

  function renderDesign() {
    const reqs = designRequests();
    const counts = { open: 0, taken: 0, done: 0 };
    reqs.forEach(function (r) { if (counts[r.status] !== undefined) counts[r.status]++; });
    Array.prototype.forEach.call($("designSeg").querySelectorAll("button"), function (b) {
      const v = b.dataset.v;
      b.setAttribute("aria-pressed", v === state.designFilter ? "true" : "false");
      b.textContent = DESIGN_STATUS[v].label + (counts[v] ? " · " + counts[v] : "");
    });
    const list = $("designList");
    list.textContent = "";
    const shown = reqs.filter(function (r) { return r.status === state.designFilter; });
    if (!shown.length) {
      const f = state.designFilter;
      const title = !reqs.length ? "No design requests yet" : f === "open" ? "No open requests" : f === "taken" ? "Nothing taken right now" : "Nothing done yet";
      list.appendChild(emptyState("design_requests", title,
        f === "open" || !reqs.length ? "Tap + to ask the design team for something." : "Requests show up here as they move along."));
    }
    shown.forEach(function (r) { list.appendChild(designCard(r)); });
    $("designSkel").hidden = true;
    list.hidden = false;
  }

  function linkLabel(u) {
    try {
      const x = new URL(u);
      const host = x.hostname.replace(/^www\./, "");
      if (host === "drive.google.com") return "Drive file";
      if (host === "docs.google.com") return "Google " + (/^\/(spreadsheets)/.test(x.pathname) ? "Sheet" : /^\/presentation/.test(x.pathname) ? "Slides" : "Doc");
      return host + (x.pathname.length > 1 ? x.pathname : "");
    } catch (e) {
      return u;
    }
  }

  function designCard(r) {
    const d = state.design || {};
    const me = state.me || {};
    const st = DESIGN_STATUS[r.status] || DESIGN_STATUS.open;
    const card = el("article", "card req");
    const top = el("div", "row between req-top");
    top.appendChild(el("span", st.cls, st.label));
    if (r.neededBy) {
      const late = r.status !== "done" && r.neededBy < localYmd();
      top.appendChild(el("span", "req-due" + (late ? " late" : ""), (late ? "Was needed " : "Needed ") + fmtDay(r.neededBy)));
    }
    card.appendChild(top);
    card.appendChild(el("h3", "", r.title));
    card.appendChild(el("p", "req-sub", "From " + r.requesterName + (r.requesterActive ? "" : " (inactive)") +
      " · " + fmtDate(r.createdAt)));
    if (r.details) card.appendChild(el("p", "req-details", r.details));
    if (r.assigneeId) {
      const chip = el("span", "chip");
      const ini = el("span", "ini brand", initials(r.assigneeName));
      ini.setAttribute("aria-hidden", "true");
      chip.appendChild(ini);
      chip.appendChild(el("span", "", (r.assigneeId === me.id ? "You" : r.assigneeName) + (r.assigneeActive ? "" : " (inactive)")));
      const wrap = el("div", "req-chips");
      wrap.appendChild(chip);
      card.appendChild(wrap);
    }
    const links = (Array.isArray(r.fileLinks) ? r.fileLinks : []).filter(function (u) { return LINK_RE.test(u); });
    if (links.length) {
      const box = el("div", "req-links");
      links.forEach(function (u) {
        const a = el("a", "linkchip");
        a.href = u;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.appendChild(icon("link"));
        a.appendChild(el("span", "ellip", linkLabel(u)));
        a.setAttribute("aria-label", "Open link: " + linkLabel(u));
        box.appendChild(a);
      });
      card.appendChild(box);
    }
    const acts = el("div", "req-actions");
    if (d.canChangeStatus && r.status === "open") {
      acts.appendChild(actionBtn("btn primary sm", "Take it", function (b) {
        quickDesign(r, { take: true }, b, "It’s yours. Find it under Taken.");
      }));
    }
    if (d.canChangeStatus && r.status === "taken" && r.assigneeId === me.id) {
      acts.appendChild(actionBtn("btn sage sm", "Mark done", function (b) {
        quickDesign(r, { status: "done" }, b, "Marked done.");
      }));
    }
    if (r.canEdit) {
      acts.appendChild(actionBtn("btn ghost sm", "Edit", function () { openDesignSheet(r); }));
    }
    if (acts.childNodes.length) card.appendChild(acts);
    return card;
  }

  function actionBtn(cls, label, onClick) {
    const b = el("button", cls);
    b.type = "button";
    b.appendChild(el("span", "btn-label", label));
    b.addEventListener("click", function () { onClick(b); });
    return b;
  }

  function upsertDesign(req) {
    if (!state.design || !req) return;
    const list = designRequests();
    const i = list.findIndex(function (x) { return x.id === req.id; });
    if (i === -1) list.unshift(req);
    else list[i] = req;
    state.design.requests = list;
  }

  async function quickDesign(r, patch, btn, msg) {
    setBusy(btn, true);
    const res = await api("updateDesignStatus", Object.assign({ token: token(), id: r.id }, patch));
    setBusy(btn, false);
    if (res.ok && res.request) {
      upsertDesign(res.request);
      renderDesign();
      toast(msg);
      return;
    }
    if (handleSignedOut(res)) return;
    toast(messageFor(res));
    if (res.error === "not-found") loadDesign();
  }

  $("designSeg").addEventListener("click", function (ev) {
    const b = ev.target.closest("button[data-v]");
    if (!b) return;
    state.designFilter = b.dataset.v;
    renderDesign();
  });

  function fillAssignees(selected) {
    const sel = $("dfAssignee");
    sel.textContent = "";
    const none = el("option", "", "Not assigned");
    none.value = "";
    sel.appendChild(none);
    const people = (state.design && Array.isArray(state.design.assignees)) ? state.design.assignees : [];
    const groups = [["Design team", people.filter(function (p) { return p.design; })],
      ["Everyone else", people.filter(function (p) { return !p.design; })]];
    groups.forEach(function (g) {
      if (!g[1].length) return;
      const og = document.createElement("optgroup");
      og.label = g[0];
      g[1].forEach(function (p) {
        const o = el("option", "", p.name + (state.me && p.id === state.me.id ? " (you)" : ""));
        o.value = p.id;
        og.appendChild(o);
      });
      sel.appendChild(og);
    });
    // An inactive current assignee isn't in the list: the select falls back to "Not assigned".
    sel.value = people.some(function (p) { return p.id === selected; }) ? selected : "";
  }

  function openDesignSheet(r) {
    designEditing = r || null;
    $("designSheetTitle").textContent = r ? "Edit request" : "New request";
    $("dfTitle").value = r ? r.title : "";
    $("dfDetails").value = r ? r.details : "";
    $("dfNeeded").value = r && r.neededBy ? r.neededBy : "";
    $("dfLinks").value = r && Array.isArray(r.fileLinks) ? r.fileLinks.join("\n") : "";
    fillAssignees(r ? r.assigneeId : "");
    $("dfStatusField").hidden = !r;
    $("dfStatus").value = r ? r.status : "open";
    $("dfSave").querySelector(".btn-label").textContent = r ? "Save changes" : "Send request";
    $("dfDeleteWrap").hidden = !(r && r.canDelete);
    setError($("dfErr"), "");
    openSheet($("designSheet"), r ? $("designSheet") : $("dfTitle"));
  }

  $("addDesignBtn").addEventListener("click", function () { openDesignSheet(null); });

  $("designForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const title = $("dfTitle").value.replace(/\s+/g, " ").trim();
    if (!title) { setError($("dfErr"), "Please give the request a title."); $("dfTitle").focus(); return; }
    const neededBy = $("dfNeeded").value.trim();
    if (neededBy && !YMD_RE.test(neededBy)) { setError($("dfErr"), "Pick a needed-by date, or leave it blank."); $("dfNeeded").focus(); return; }
    const lines = $("dfLinks").value.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (lines.some(function (s) { return !LINK_RE.test(s); }) || lines.length > 20) {
      setError($("dfErr"), "File links: one link per line, each starting with https:// (up to 20).");
      $("dfLinks").focus();
      return;
    }
    const was = designEditing;
    const payload = { token: token(), title: title, details: $("dfDetails").value, neededBy: neededBy,
      assigneeId: $("dfAssignee").value, fileLinks: lines.join("\n") };
    if (was) { payload.id = was.id; payload.status = $("dfStatus").value; }
    const btn = $("dfSave");
    setBusy(btn, true);
    setError($("dfErr"), "");
    const res = await api("saveDesignRequest", payload);
    setBusy(btn, false);
    if (res.ok && res.request) {
      upsertDesign(res.request);
      state.designFilter = res.request.status;
      closeAllSheets();
      renderDesign();
      toast(was ? "Saved." : "Request sent to the design team.");
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "not-found") { closeAllSheets(); toast(messageFor(res)); loadDesign(); return; }
    setError($("dfErr"), messageFor(res));
    const focus = { title: "dfTitle", neededBy: "dfNeeded", fileLinks: "dfLinks", assigneeId: "dfAssignee", status: "dfStatus" }[res.field];
    if (focus) $(focus).focus();
  });

  $("dfDelete").addEventListener("click", function () {
    const r = designEditing;
    if (!r) return;
    openConfirm({
      title: "Delete this request?",
      text: "“" + r.title + "” disappears for everyone. This can’t be undone in the app.",
      okLabel: "Delete request",
      run: async function () {
        const res = await api("deleteDesignRequest", { token: token(), id: r.id });
        if (res.ok || res.error === "not-found") {
          if (state.design) state.design.requests = designRequests().filter(function (x) { return x.id !== r.id; });
          closeAllSheets();
          renderDesign();
          toast(res.ok ? "Request deleted." : messageFor(res));
          return null;
        }
        if (handleSignedOut(res)) return null;
        return messageFor(res);
      }
    });
  });

  /* ---------------- Calendar (#calendar) ---------------- */

  let eventEditing = null; // event being edited in the sheet (null = new)

  // state.cal = {today, canEdit, events (sorted cache), ranges: [{from, to}] (merged windows already loaded)}.
  // The first call takes the server default (today − 7 … today + 62); moving the Month/Week view outside the loaded
  // windows fetches just the visible window (listEvents {from, to}) and merges it into the cache.
  async function loadCalendar() {
    const seq = ++calSeq;
    if (state.cal) renderCalendar();
    else {
      $("calSkel").hidden = false;
      $("calList").hidden = true;
      $("calMsg").hidden = true;
      $("addEventBtn").hidden = true;
    }
    const res = await api("listEvents", { token: token() });
    if (seq !== calSeq) return;
    if (res.ok) {
      const today = YMD_RE.test(String(res.today || "")) ? res.today : localYmd();
      if (!state.cal) state.cal = { today: today, canEdit: false, events: [], ranges: [] };
      state.cal.today = today;
      state.cal.canEdit = !!res.canEdit;
      mergeCalEvents(state.cal, res.events,
        YMD_RE.test(String(res.from || "")) ? res.from : addDaysYmd(today, -7),
        YMD_RE.test(String(res.to || "")) ? res.to : addDaysYmd(today, 62));
      if (!$("viewCalendar").hidden) renderCalendar();
      ensureCalRange();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.cal) showListError($("calSkel"), $("calMsg"), res, loadCalendar);
    else toast(messageFor(res));
  }

  /** Replaces the cache's events dated from…to with the server's list for that window and records the window. */
  function mergeCalEvents(c, events, from, to) {
    // Keep only events inside the window (guards against duplicates if an older script ignores from/to).
    const fresh = (Array.isArray(events) ? events : []).filter(function (e) {
      return e && YMD_RE.test(String(e.date || "")) && e.date >= from && e.date <= to;
    });
    c.events = sortEvents(c.events.filter(function (e) { return e.date < from || e.date > to; }).concat(fresh));
    const ranges = c.ranges.concat([{ from: from, to: to }]).sort(function (a, b) { return a.from < b.from ? -1 : a.from > b.from ? 1 : 0; });
    const merged = [];
    ranges.forEach(function (r) {
      const last = merged[merged.length - 1];
      if (last && r.from <= addDaysYmd(last.to, 1)) { if (r.to > last.to) last.to = r.to; }
      else merged.push({ from: r.from, to: r.to });
    });
    c.ranges = merged;
  }

  function calRangeFor(c, ymd) {
    return c.ranges.filter(function (r) { return r.from <= ymd && r.to >= ymd; })[0] || null;
  }

  /** The visible window: Month = first to last grid day (Sun before the 1st … Sat after the last); Week = Sun … Sat. */
  function calWindow() {
    const day = calSelected();
    if (state.calView === "week") {
      const ws = weekStartYmd(day);
      return { from: ws, to: addDaysYmd(ws, 6) };
    }
    const first = monthStartYmd(day);
    const last = addDaysYmd(addMonthsYmd(first, 1), -1);
    return { from: weekStartYmd(first), to: addDaysYmd(weekStartYmd(last), 6) };
  }

  async function ensureCalRange() {
    const c = state.cal;
    if (!c) return;
    const w = calWindow();
    const r = calRangeFor(c, w.from);
    if (r && r.to >= w.to) return;
    const key = w.from + "|" + w.to;
    if (calPending[key]) return;
    calPending[key] = true;
    if (!$("viewCalendar").hidden) renderCalendar();
    const res = await api("listEvents", { token: token(), from: w.from, to: w.to });
    delete calPending[key];
    if (state.cal !== c) return;
    if (res.ok) {
      if (YMD_RE.test(String(res.today || ""))) c.today = res.today;
      c.canEdit = !!res.canEdit;
      mergeCalEvents(c, res.events, w.from, w.to);
    } else {
      if (handleSignedOut(res)) return;
      if (res.error === "forbidden") { leaveArea(res); return; }
      toast(messageFor(res));
    }
    if (!$("viewCalendar").hidden) renderCalendar();
  }

  function calToday() { return (state.cal && YMD_RE.test(String(state.cal.today || ""))) ? state.cal.today : localYmd(); }
  function calSelected() { return YMD_RE.test(String(state.calDay || "")) ? state.calDay : calToday(); }

  /* Plain-day math (UTC, like fmtDay). Weeks run Sunday to Saturday. */
  function weekStartYmd(ymd) { return addDaysYmd(ymd, -new Date(ymd + "T00:00:00Z").getUTCDay()); }
  function monthStartYmd(ymd) { return ymd.slice(0, 8) + "01"; }
  function addMonthsYmd(first, n) {
    const d = new Date(first.slice(0, 8) + "01T00:00:00Z");
    d.setUTCMonth(d.getUTCMonth() + n);
    return d.toISOString().slice(0, 10);
  }
  function fmtYmd(ymd, opts) { return new Date(ymd + "T00:00:00Z").toLocaleDateString(undefined, Object.assign({ timeZone: "UTC" }, opts)); }

  function dayHeading(ymd, today) {
    if (ymd === today) return "Today";
    if (ymd === addDaysYmd(today, 1)) return "Tomorrow";
    if (ymd === addDaysYmd(today, -1)) return "Yesterday";
    return fmtDay(ymd);
  }

  /** "10:00 AM to 11:00 AM", "7:00 PM", or "All day". */
  function fmtEventTime(e) {
    if (!e.startTime) return "All day";
    return fmtTime(e.startTime) + (e.endTime ? " to " + fmtTime(e.endTime) : "");
  }

  function sortEvents(list) {
    return list.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (a.startTime !== b.startTime) return a.startTime < b.startTime ? -1 : 1;
      return String(a.createdAt) < String(b.createdAt) ? -1 : String(a.createdAt) > String(b.createdAt) ? 1 : 0;
    });
  }

  const UPCOMING_MAX = 5;

  function renderCalendar() {
    const c = state.cal || { events: [], ranges: [] };
    const canEdit = !!c.canEdit;
    $("addEventBtn").hidden = !canEdit;
    const today = calToday();
    const day = calSelected();
    const week = state.calView === "week";
    const byDate = {};
    c.events.forEach(function (e) { (byDate[e.date] = byDate[e.date] || []).push(e); });

    renderUpcoming(c, today, canEdit);

    Array.prototype.forEach.call($("calSeg").querySelectorAll("button"), function (b) {
      b.setAttribute("aria-pressed", b.dataset.view === state.calView ? "true" : "false");
    });
    $("calPrev").setAttribute("aria-label", week ? "Previous week" : "Previous month");
    $("calNext").setAttribute("aria-label", week ? "Next week" : "Next month");
    const w = calWindow();
    if (week) {
      const sameYear = w.from.slice(0, 4) === w.to.slice(0, 4) && w.from.slice(0, 4) === today.slice(0, 4);
      const o = sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" };
      $("calTitle").textContent = fmtYmd(w.from, o) + " – " + fmtYmd(w.to, o);
    } else {
      $("calTitle").textContent = fmtYmd(day, { month: "long", year: "numeric" });
    }
    const busy = !!calPending[w.from + "|" + w.to];
    $("calCard").classList.toggle("cal-busy", busy);
    $("calCard").setAttribute("aria-busy", busy ? "true" : "false");

    const grid = $("calGrid");
    grid.textContent = "";
    const dayBox = $("calDay");
    dayBox.textContent = "";
    if (week) {
      renderWeek(grid, w.from, today, byDate, canEdit);
      dayBox.hidden = true;
    } else {
      renderMonth(grid, day, w, today, byDate);
      renderSelectedDay(dayBox, day, today, byDate[day] || [], canEdit);
      dayBox.hidden = false;
    }
    $("calSkel").hidden = true;
    $("calMsg").hidden = true;
    $("calList").hidden = false;
  }

  /** Highlighted card: the next few events (today on), soonest first. */
  function renderUpcoming(c, today, canEdit) {
    const box = $("calUpList");
    box.textContent = "";
    // Only trust the loaded window that contains today, so a gap in the cache never skips an event.
    const r = calRangeFor(c, today);
    const next = c.events.filter(function (e) { return e.date >= today && (!r || e.date <= r.to); }).slice(0, UPCOMING_MAX);
    if (!next.length) {
      box.appendChild(el("p", "week-line", "Nothing coming up"));
      box.appendChild(el("p", "week-sub", canEdit ? "Tap + to add an event." : "Events the calendar team adds will show up here."));
      return;
    }
    const list = el("div", "events");
    next.forEach(function (e) {
      const row = el(canEdit ? "button" : "div", "event");
      if (canEdit) {
        row.type = "button";
        row.addEventListener("click", function () { openEventSheet(e); });
      }
      const t = el("span", "ev-time");
      t.appendChild(el("b", "", dayHeading(e.date, today)));
      const mid = el("span", "grow");
      mid.appendChild(el("span", "name", e.title));
      mid.appendChild(el("span", "sub", fmtEventTime(e) + (e.location ? " · " + e.location : "")));
      row.appendChild(t);
      row.appendChild(mid);
      if (canEdit) row.appendChild(icon("chev", "chev"));
      list.appendChild(row);
    });
    box.appendChild(list);
  }

  function renderMonth(grid, day, w, today, byDate) {
    const head = el("div", "cal-week-hd");
    head.setAttribute("aria-hidden", "true");
    for (let i = 0; i < 7; i++) head.appendChild(el("span", "", fmtYmd(addDaysYmd(w.from, i), { weekday: "narrow" })));
    grid.appendChild(head);
    const cells = el("div", "cal-grid");
    const month = day.slice(0, 7);
    for (let d = w.from; d <= w.to; d = addDaysYmd(d, 1)) {
      const n = (byDate[d] || []).length;
      const b = el("button", "cal-day" + (d.slice(0, 7) !== month ? " out" : "") + (d === today ? " today" : ""));
      b.type = "button";
      b.dataset.ymd = d;
      b.setAttribute("aria-pressed", d === day ? "true" : "false");
      if (d === today) b.setAttribute("aria-current", "date");
      b.setAttribute("aria-label", fmtYmd(d, { weekday: "long", month: "long", day: "numeric" }) +
        (n ? ", " + n + (n === 1 ? " event" : " events") : ""));
      b.appendChild(el("span", "", String(Number(d.slice(8)))));
      const dots = el("span", "cal-dots");
      for (let i = 0; i < Math.min(n, 3); i++) dots.appendChild(el("i"));
      b.appendChild(dots);
      cells.appendChild(b);
    }
    grid.appendChild(cells);
  }

  /** Month view: the selected day's events under the grid. */
  function renderSelectedDay(box, day, today, events, canEdit) {
    const label = el("p", "label" + (day < today ? " grey" : ""), dayHeading(day, today));
    if (day === today) label.title = fmtDay(day);
    box.appendChild(label);
    const card = el("div", "card list-card events");
    if (events.length) events.forEach(function (e) { card.appendChild(eventRow(e, canEdit)); });
    else card.appendChild(el("p", "list-empty", "Nothing on this day." + (canEdit ? " Tap + to add an event." : "")));
    box.appendChild(card);
  }

  /** Week view: Sunday to Saturday, each day's events under its heading. */
  function renderWeek(grid, from, today, byDate, canEdit) {
    for (let i = 0; i < 7; i++) {
      const d = addDaysYmd(from, i);
      const sec = el("div", "wk-day" + (d < today ? " past" : ""));
      const head = el("p", "wk-head", fmtYmd(d, { weekday: "short", month: "short", day: "numeric" }));
      if (d === today) head.appendChild(el("span", "pill ok", "Today"));
      sec.appendChild(head);
      const evs = byDate[d] || [];
      if (evs.length) evs.forEach(function (e) { sec.appendChild(eventRow(e, canEdit)); });
      else sec.appendChild(el("p", "wk-none", "Nothing planned"));
      grid.appendChild(sec);
    }
  }

  function eventRow(e, canEdit) {
    const row = el(canEdit ? "button" : "div", "event");
    if (canEdit) {
      row.type = "button";
      row.addEventListener("click", function () { openEventSheet(e); });
    }
    const t = el("span", "ev-time");
    if (e.startTime) {
      t.appendChild(el("b", "", fmtTime(e.startTime)));
      if (e.endTime) t.appendChild(el("span", "", "to " + fmtTime(e.endTime)));
    } else {
      t.appendChild(el("b", "", "All day"));
    }
    const mid = el("span", "grow");
    mid.appendChild(el("span", "name", e.title));
    if (e.location) mid.appendChild(el("span", "sub", e.location));
    if (e.notes) mid.appendChild(el("span", "ev-notes", e.notes));
    row.appendChild(t);
    row.appendChild(mid);
    if (canEdit) row.appendChild(icon("chev", "chev"));
    return row;
  }

  /** Moves the selected day (and with it the visible month/week), then loads the window if it isn't cached yet. */
  function calGo(ymd, focusDay) {
    state.calDay = ymd;
    renderCalendar();
    if (focusDay) {
      const b = $("calGrid").querySelector('button[data-ymd="' + ymd + '"]');
      if (b) b.focus();
    }
    ensureCalRange();
  }

  $("calSeg").addEventListener("click", function (ev) {
    const b = ev.target.closest("button[data-view]");
    if (!b || b.dataset.view === state.calView) return;
    state.calView = b.dataset.view;
    calGo(calSelected(), false);
  });

  function calStep(dir) {
    const day = calSelected();
    if (state.calView === "week") { calGo(addDaysYmd(day, 7 * dir), false); return; }
    const first = addMonthsYmd(monthStartYmd(day), dir);
    const today = calToday();
    calGo(monthStartYmd(today) === first ? today : first, false);
  }
  $("calPrev").addEventListener("click", function () { calStep(-1); });
  $("calNext").addEventListener("click", function () { calStep(1); });
  $("calTodayBtn").addEventListener("click", function () { calGo(calToday(), false); });
  $("calGrid").addEventListener("click", function (ev) {
    const b = ev.target.closest("button[data-ymd]");
    if (b && YMD_RE.test(b.dataset.ymd)) calGo(b.dataset.ymd, true);
  });

  function openEventSheet(e) {
    eventEditing = e || null;
    $("eventSheetTitle").textContent = e ? "Edit event" : "New event";
    $("efTitle").value = e ? e.title : "";
    $("efDate").value = e ? e.date : calSelected();
    $("efStart").value = e ? e.startTime : "";
    $("efEnd").value = e ? e.endTime : "";
    $("efLocation").value = e ? e.location : "";
    $("efNotes").value = e ? e.notes : "";
    $("efSave").querySelector(".btn-label").textContent = e ? "Save changes" : "Add event";
    $("efDeleteWrap").hidden = !e;
    setError($("efErr"), "");
    openSheet($("eventSheet"), e ? $("eventSheet") : $("efTitle"));
  }

  $("addEventBtn").addEventListener("click", function () { openEventSheet(null); });

  $("eventForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const title = $("efTitle").value.replace(/\s+/g, " ").trim();
    const date = $("efDate").value.trim();
    const start = $("efStart").value.slice(0, 5);
    const end = $("efEnd").value.slice(0, 5);
    let err = null;
    let focus = null;
    if (!title) { err = "Please give the event a title."; focus = "efTitle"; }
    else if (!YMD_RE.test(date)) { err = "Please pick a date."; focus = "efDate"; }
    else if (end && !start) { err = "Add a start time before an end time."; focus = "efStart"; }
    else if (start && end && end < start) { err = "The event can’t end before it starts."; focus = "efEnd"; }
    if (err) { setError($("efErr"), err); $(focus).focus(); return; }
    const was = eventEditing;
    const payload = { token: token(), title: title, date: date, startTime: start, endTime: end,
      location: $("efLocation").value, notes: $("efNotes").value };
    if (was) payload.id = was.id;
    const btn = $("efSave");
    setBusy(btn, true);
    setError($("efErr"), "");
    const res = await api("saveEvent", payload);
    setBusy(btn, false);
    if (res.ok && res.event) {
      if (state.cal) {
        const rest = state.cal.events.filter(function (x) { return x.id !== res.event.id; });
        rest.push(res.event);
        state.cal.events = sortEvents(rest);
      }
      closeAllSheets();
      calGo(res.event.date, false); // show the saved event's day (and load its month/week if needed)
      const when = dayHeading(res.event.date, calToday());
      toast(was ? "Saved." : "Event added for " + (/^(Today|Tomorrow|Yesterday)$/.test(when) ? when.toLowerCase() : when) + ".");
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "not-found") { closeAllSheets(); toast(messageFor(res)); loadCalendar(); return; }
    if (res.error === "forbidden") { closeAllSheets(); toast(messageFor(res)); state.cal = null; loadCalendar(); return; }
    setError($("efErr"), messageFor(res));
    const f = { title: "efTitle", date: "efDate", startTime: "efStart", endTime: "efEnd", location: "efLocation", notes: "efNotes" }[res.field];
    if (f) $(f).focus();
  });

  $("efDelete").addEventListener("click", function () {
    const e = eventEditing;
    if (!e) return;
    openConfirm({
      title: "Delete this event?",
      text: "“" + e.title + "” on " + fmtDay(e.date) + " disappears from the calendar for everyone.",
      okLabel: "Delete event",
      run: async function () {
        const res = await api("deleteEvent", { token: token(), id: e.id });
        if (res.ok || res.error === "not-found") {
          if (state.cal) state.cal.events = state.cal.events.filter(function (x) { return x.id !== e.id; });
          closeAllSheets();
          renderCalendar();
          toast(res.ok ? "Event deleted." : messageFor(res));
          return null;
        }
        if (handleSignedOut(res)) return null;
        return messageFor(res);
      }
    });
  });

  /* ---------------- bottom sheets ---------------- */

  const sheetFocusStack = [];
  let confirmRun = null;
  let confirmBusy = false;
  // Content sheets (one at a time) + the confirm sheet that can stack on top of them.
  const CONTENT_SHEETS = ["personSheet", "designSheet", "eventSheet"];

  CONTENT_SHEETS.concat(["confirmSheet"]).forEach(function (id) { $(id).tabIndex = -1; });

  function openSheet(sheet, focusEl) {
    sheetFocusStack.push(document.activeElement);
    const scrim = $("scrim");
    scrim.hidden = false;
    scrim.classList.toggle("top", sheet.id === "confirmSheet");
    sheet.hidden = false;
    sheet.scrollTop = 0;
    document.body.classList.add("sheet-open");
    setTimeout(function () { (focusEl || sheet).focus(); }, 30);
  }

  function closeSheet(sheet) {
    if (sheet.hidden) return;
    sheet.hidden = true;
    const scrim = $("scrim");
    scrim.classList.remove("top");
    if (!topSheet()) {
      scrim.hidden = true;
      document.body.classList.remove("sheet-open");
    }
    const back = sheetFocusStack.pop();
    if (back && typeof back.focus === "function" && document.body.contains(back) && !back.closest("[hidden]")) back.focus();
  }

  function closeAllSheets() {
    closeSheet($("confirmSheet"));
    CONTENT_SHEETS.forEach(function (id) { closeSheet($(id)); });
    sheetFocusStack.length = 0;
    confirmRun = null;
  }

  function topSheet() {
    if (!$("confirmSheet").hidden) return $("confirmSheet");
    for (let i = 0; i < CONTENT_SHEETS.length; i++) {
      if (!$(CONTENT_SHEETS[i]).hidden) return $(CONTENT_SHEETS[i]);
    }
    return null;
  }

  $("scrim").addEventListener("click", function () {
    const s = topSheet();
    if (s && !confirmBusy) closeSheet(s);
  });

  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Escape") return;
    const s = topSheet();
    if (s && !confirmBusy) closeSheet(s);
  });

  CONTENT_SHEETS.forEach(function (id) {
    $(id).querySelector("[data-close]").addEventListener("click", function () { closeSheet($(id)); });
  });

  function openConfirm(o) {
    $("confirmTitle").textContent = o.title;
    $("confirmText").textContent = o.text;
    const ul = $("confirmList");
    ul.textContent = "";
    (o.items || []).forEach(function (t) { ul.appendChild(el("li", "", t)); });
    $("confirmOk").querySelector(".btn-label").textContent = o.okLabel || "Confirm";
    setError($("confirmErr"), "");
    confirmRun = o.run;
    openSheet($("confirmSheet"), $("confirmCancel"));
  }

  $("confirmCancel").addEventListener("click", function () {
    if (!confirmBusy) closeSheet($("confirmSheet"));
  });

  $("confirmOk").addEventListener("click", async function () {
    if (!confirmRun || confirmBusy) return;
    const run = confirmRun;
    const btn = $("confirmOk");
    confirmBusy = true;
    setBusy(btn, true);
    $("confirmCancel").disabled = true;
    let err = null;
    try {
      err = await run();
    } catch (e) {
      err = MESSAGES["server-error"];
    } finally {
      confirmBusy = false;
      setBusy(btn, false);
      $("confirmCancel").disabled = false;
    }
    if (err) setError($("confirmErr"), err);
    else closeSheet($("confirmSheet"));
  });

  $("signOutBtn").addEventListener("click", async function () {
    const btn = $("signOutBtn");
    setBusy(btn, true);
    const res = await api("signOut", { token: store.get(TOKEN_KEY) || "" });
    setBusy(btn, false);
    // Server revokes first; only then clear the phone. A dead token is already signed out.
    if (res.ok || res.error === "signed-out") {
      store.del(TOKEN_KEY);
      resetSession();
      setHash("home");
      showSignIn();
      toast("Signed out.");
    } else {
      toast(messageFor(res));
    }
  });

  /* ---------------- boot ---------------- */

  if (typeof APP_NAME === "string" && APP_NAME) document.title = APP_NAME;

  async function boot() {
    // ?mock=1&screen=code|home|projects|updates|me|people|design|calendar jumps straight to a screen for visual checks.
    const screen = MOCK ? params.get("screen") : null;
    if (screen && ROUTES[screen]) {
      store.set(TOKEN_KEY, MOCK_TOKEN);
      setHash(screen);
    }
    if (screen === "code") {
      store.del(TOKEN_KEY);
      pendingEmail = "pastor@example.org";
      showSignIn({ step: "code" });
      return;
    }

    const tok = token();
    if (!tok) { showSignIn(); return; }
    // getHome authenticates and returns me + areas, so one call boots every screen. Skeleton while it loads.
    show("viewHome");
    showHomeSkeleton();
    const seq = ++homeSeq;
    const res = await api("getHome", { token: tok });
    if (seq !== homeSeq) return;
    if (res.ok) {
      applySession(res);
      state.home = res;
      state.homeAt = Date.now();
      route();
      return;
    }
    if (res.error === "signed-out") {
      store.del(TOKEN_KEY);
      showSignIn();
      return;
    }
    $("errorText").textContent = messageFor(res);
    show("viewError");
  }

  $("retryBtn").addEventListener("click", boot);
  boot();
})();
