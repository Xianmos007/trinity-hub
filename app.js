/* Trinity Hub — front end (Step 1: sign-in; Step 2: Home, Me, People and roles, tab bar; Part 4: Design requests,
   Calendar; Step 3: Projects list + detail, tasks/subtasks, Updates, This week tasks; Step 4: offline banner,
   service worker registration; Part 2: Community Groups — groups, My group, people picker, new guests, guide, admin).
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

  // Elder role merge (Dec 10 2026): elders and pastors are one office, so "elder" is the top role.
  const ROLE_LABELS = {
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
    "forbidden": "Only elders can do that.",
    "not-found": "That wasn’t found. It may have been changed by someone else.",
    "cannot-remove-last-elder": "There must always be at least one active elder."
  };

  function messageFor(res) {
    return (res && res.message) || MESSAGES[res && res.error] || MESSAGES["server-error"];
  }

  /* ---------------- API ---------------- */

  /** Every call goes through here, so the offline banner (Step 4) knows whether the hub was reachable. */
  async function api(action, payload) {
    const res = await apiCall(action, payload);
    noteNetwork(res);
    return res;
  }

  async function apiCall(action, payload) {
    const body = Object.assign({ action: action }, payload || {});
    if (MOCK) {
      // &fail=network: every call except getHome "can't reach the hub" until the banner's Retry is tapped.
      if (mockNetDown && body.action !== "getHome") {
        return new Promise(function (resolve) { setTimeout(function () { resolve({ ok: false, error: "network" }); }, 300); });
      }
      return mockApi(body);
    }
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

  // Placeholder people only (example.org). Extra switches: &as=elder|elder2|leader|design|calendar|member picks who you
  // are (&as=pastor is an old alias for elder; see MOCK_AS for the Community Groups personas),
  // &screen=groups|group|guide|guidepage|groups-admin opens a Community Groups screen (&group=<id>, &page=<id>),
  // &empty=1 shows the empty This week / design / calendar states, &quota=ok hides the low-quota banner, &fail=prefs makes the
  // Assignment emails toggle fail (to see the revert + toast), &view=week opens the Calendar in Week view,
  // &fail=network makes every call after Home "can't reach the hub" until the offline banner's Retry is tapped (Step 4).
  const MOCK_CODE = "123456";
  const MOCK_TOKEN = "mock_token_0000000000000000000000000000000000";
  const MOCK_ROLES = ["elder", "group_leader", "design", "calendar"];
  // Mirrors the server AREAS config. invite: true = Projects/Updates (elder, or invited to a project).
  const MOCK_AREA_CONFIG = [
    { key: "projects", title: "Projects", roles: ["elder"], invite: true, state: "built" },
    { key: "updates", title: "Updates", roles: ["elder"], invite: true, state: "built" },
    { key: "shepherding", title: "Shepherding", roles: ["elder"], state: "soon" },
    { key: "community_groups", title: "Community Groups", roles: ["elder", "group_leader"], state: "built" },
    { key: "design_requests", title: "Design requests", roles: ["elder", "design"], state: "built" },
    { key: "calendar", title: "Calendar", roles: ["elder", "calendar"], state: "built" },
    { key: "journey_class", title: "Journey Class", roles: ["elder"], state: "soon" }
  ];
  // Invitation (Projects/Updates for non-elders) is computed from the project fixtures like the server does: owning a
  // non-archived project or having a live task in one. "Team Member" starts invited; the design and calendar people don't.
  const MOCK_DAY = 24 * 60 * 60 * 1000;
  const mockIso = function (daysAgo) { return new Date(Date.now() - daysAgo * MOCK_DAY).toISOString(); };
  function mockDevice(id, label, created, seen, revoked, current) {
    return { id: id, label: label, createdAt: mockIso(created), lastSeenAt: mockIso(seen),
      revoked: !!revoked, expired: false, current: !!current };
  }
  const mockPeople = [
    { id: "mock-person-1", name: "Lead Elder", email: "lead.elder@example.org", roles: ["elder", "design"],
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
      devices: [mockDevice("mock-dev-7", "iPhone · Home Screen app", 90, 70, true)] },
    // Part 2: leads the "Northside" placeholder group (Community Groups membership is separate from roles).
    { id: "mock-person-7", name: "Group Leader", email: "leader@example.org", roles: ["group_leader"],
      devices: [mockDevice("mock-dev-8", "iPhone · Home Screen app", 15, 1)] }
  ].map(function (p) {
    return Object.assign({ active: true, assignmentEmails: true, createdAt: mockIso(100), updatedAt: mockIso(5) }, p);
  });
  // Community Groups personas: elder = elder in NO group (admin view only); elder2 = elder who leads a group;
  // leader = group leader of one group; calendar = has the group_leader role but no group yet.
  const MOCK_AS = { elder: "mock-person-1", pastor: "mock-person-1", design: "mock-person-3", calendar: "mock-person-4",
    member: "mock-person-5", leader: "mock-person-7", elder2: "mock-person-2" };
  const mockMeId = MOCK_AS[params.get("as")] || MOCK_AS.elder;
  let mockNetDown = MOCK && params.get("fail") === "network"; // Step 4: see apiCall()
  let mockSeq = 100;
  const MOCK_EMPTY = params.get("empty") === "1";

  function mockPerson(id) { return mockPeople.filter(function (p) { return p.id === id; })[0] || null; }
  function mockHas(roles, list) { return list.some(function (r) { return roles.indexOf(r) !== -1; }); }
  /** Areas for a person (personId) or, with forRoleTable, the "What each role sees" view (inviteOnly flags). */
  function mockAreasFor(roles, personId, forRoleTable) {
    const auto = mockHas(roles, ["elder"]);
    const access = auto || (!!personId && mockInvited(personId)) || !!forRoleTable;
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
    // Planning Center feed: source "planningcenter" = synced (badge, not editable). Placeholder address, not a real one.
    { id: "mock-event-5", title: "Choir rehearsal", date: mockYmd(4), startTime: "19:00", endTime: "",
      location: "", notes: "", source: "planningcenter", createdBy: "" },
    { id: "mock-event-6", title: "Christmas Eve services", date: mockYmd(12), startTime: "17:00", endTime: "20:15",
      location: "Sample Church - 100 Example Avenue, Sample City, FL 00000", notes: "",
      source: "planningcenter", createdBy: "" },
    { id: "mock-event-10", title: "Sunday worship", date: mockYmd(2), startTime: "10:30", endTime: "12:00",
      location: "Sample Church - 100 Example Avenue, Sample City, FL 00000", notes: "",
      source: "planningcenter", createdBy: "" },
    // -20 and +75 are outside the default window (today − 7 … +62): they load only when you page to that month/week.
    { id: "mock-event-7", title: "Volunteer thank-you dinner", date: mockYmd(-20), startTime: "18:00", endTime: "20:00",
      location: "Fellowship hall", notes: "" },
    { id: "mock-event-8", title: "Elders retreat", date: mockYmd(33), startTime: "", endTime: "",
      location: "Retreat center", notes: "" },
    { id: "mock-event-9", title: "Baptism Sunday", date: mockYmd(75), startTime: "10:30", endTime: "12:00",
      location: "Sanctuary", notes: "" }
  ].map(function (e, i) {
    return Object.assign({ createdBy: "mock-person-4", createdAt: mockIso(20 - i), updatedAt: mockIso(5), source: "" }, e);
  });

  // Step 3 fixtures: projects, tasks/subtasks and the Log rows behind Updates (placeholders; dates relative to today).
  // Assignees are Lead Elder, Sample Elder and Team Member only, so the design/calendar people stay uninvited.
  const mockProjects = MOCK_EMPTY ? [] : [
    { id: "mock-project-1", title: "Christmas Eve service", notes: "Two services. Candles at the late one.",
      ownerId: "mock-person-1", dueDate: mockYmd(5), status: "active" },
    { id: "mock-project-2", title: "Advent sermon graphics", notes: "", ownerId: "mock-person-2", dueDate: mockYmd(11),
      status: "active" },
    { id: "mock-project-3", title: "Community Groups launch", notes: "", ownerId: "mock-person-1", dueDate: mockYmd(32),
      status: "active" },
    { id: "mock-project-4", title: "Fall retreat recap", notes: "", ownerId: "mock-person-2", dueDate: mockYmd(-30),
      status: "done" },
    { id: "mock-project-5", title: "Elders planning day", notes: "", ownerId: "mock-person-2", dueDate: "", status: "active" }
  ].map(function (p, i) { return Object.assign({ createdAt: mockIso(30 - i), updatedAt: mockIso(i) }, p); });
  const mockTasks = MOCK_EMPTY ? [] : [
    ["mock-task-1", "mock-project-1", "", "Order candles", "mock-person-2", mockYmd(-3), "done"],
    ["mock-task-2", "mock-project-1", "", "Service slides", "mock-person-1", mockYmd(2), "open"],
    ["mock-task-3", "mock-project-1", "mock-task-2", "Lyrics to the designer", "mock-person-1", "", "done"],
    ["mock-task-4", "mock-project-1", "mock-task-2", "Sermon title slide", "mock-person-2", "", "open"],
    ["mock-task-5", "mock-project-1", "mock-task-2", "Final check", "", "", "open"],
    ["mock-task-6", "mock-project-1", "", "Volunteer schedule", "mock-person-1", mockYmd(4), "waiting"],
    ["mock-task-7", "mock-project-1", "", "Print programs", "mock-person-1", mockYmd(-1), "open"],
    ["mock-task-8", "mock-project-1", "", "Greeters and ushers", "mock-person-5", mockYmd(3), "open"],
    ["mock-task-9", "mock-project-1", "mock-task-8", "Text the greeters", "mock-person-5", mockYmd(1), "open"],
    ["mock-task-10", "mock-project-2", "", "Week 4 graphic", "mock-person-2", mockYmd(6), "open"],
    ["mock-task-11", "mock-project-2", "", "Week 3 graphic", "mock-person-2", mockYmd(-2), "done"],
    ["mock-task-12", "mock-project-3", "", "Leader training night", "mock-person-1", mockYmd(20), "open"],
    ["mock-task-13", "mock-project-3", "", "Sign-up page", "mock-person-5", mockYmd(12), "done"],
    ["mock-task-14", "mock-project-3", "", "Host welcome emails", "mock-person-6", mockYmd(25), "open"],
    ["mock-task-15", "mock-project-4", "", "Photos to the slideshow", "mock-person-2", mockYmd(-31), "done"],
    ["mock-task-16", "mock-project-5", "", "Budget draft", "mock-person-2", mockYmd(9), "open"]
  ].map(function (r, i) {
    return { id: r[0], projectId: r[1], parentId: r[2], title: r[3], notes: i === 1 ? "Both services. Lyrics in the shared folder." : "",
      assigneeId: r[4], notifiedAssigneeId: r[4], dueDate: r[5], status: r[6], order: i + 1,
      doneAt: r[6] === "done" ? mockIso(1) : "", deletedAt: "", createdAt: mockIso(20 - i * 0.1), updatedAt: mockIso(1) };
  });
  // Updates rows, newest first after sorting. kind/action/tokens mirror the server's getUpdates items.
  const mockLog = MOCK_EMPTY ? [] : [
    { at: mockIso(0.02), actorId: "mock-person-2", action: "task.add", kind: "task", targetId: "mock-task-7",
      projectId: "mock-project-1", personId: "mock-person-1", assigned: true, status: "open" },
    { at: mockIso(0.2), actorId: "mock-person-5", action: "task.status", kind: "task", targetId: "mock-task-13",
      projectId: "mock-project-3", personId: "mock-person-5", status: "done" },
    { at: mockIso(0.8), actorId: "mock-person-1", action: "task.status", kind: "task", targetId: "mock-task-6",
      projectId: "mock-project-1", personId: "mock-person-1", status: "waiting" },
    { at: mockIso(1.4), actorId: "mock-person-1", action: "task.add", kind: "task", targetId: "mock-task-9",
      projectId: "mock-project-1", personId: "mock-person-5", assigned: true, subtask: true, status: "open" },
    { at: mockIso(2), actorId: "mock-person-1", action: "task.update", kind: "task", targetId: "mock-task-8",
      projectId: "mock-project-1", personId: "mock-person-5", assigned: true },
    { at: mockIso(3), actorId: "mock-person-2", action: "project.add", kind: "project", targetId: "mock-project-5",
      projectId: "mock-project-5", personId: "mock-person-2", status: "active" },
    { at: mockIso(4), actorId: "mock-person-2", action: "project.add", kind: "project", targetId: "mock-project-2",
      projectId: "mock-project-2", personId: "mock-person-2", status: "active" },
    { at: mockIso(6), actorId: "mock-person-2", action: "project.update", kind: "project", targetId: "mock-project-4",
      projectId: "mock-project-4", personId: "mock-person-2", status: "done" }
  ].map(function (u, i) { return Object.assign({ id: "mock-log-" + i, subtask: false, status: "", assigned: false, unassigned: false, ownerChanged: false, title: "" }, u); });

  function mockLiveTasks() { return mockTasks.filter(function (t) { return !t.deletedAt; }); }
  function mockProject(id) { return mockProjects.filter(function (p) { return p.id === id; })[0] || null; }
  function mockTask(id) { return mockLiveTasks().filter(function (t) { return t.id === id; })[0] || null; }
  function mockInvited(personId) {
    const live = {};
    let yes = false;
    mockProjects.forEach(function (p) {
      if (p.status === "archived") return;
      live[p.id] = true;
      if (p.ownerId === personId) yes = true;
    });
    return yes || mockLiveTasks().some(function (t) { return t.assigneeId === personId && live[t.projectId]; });
  }
  function mockCanEditProject(p, me) { return p.ownerId === me.id || mockHas(me.roles, ["elder"]); }
  function mockCanSeeProject(p, me) {
    if (p.status === "archived") return false;
    if (mockHas(me.roles, ["elder"]) || p.ownerId === me.id) return true;
    return mockLiveTasks().some(function (t) { return t.projectId === p.id && t.assigneeId === me.id; });
  }
  function mockCanOpenProject(p, me) { return mockCanSeeProject(p, me) || (p.status === "archived" && mockCanEditProject(p, me)); }
  function mockProjectTasks(pid) {
    const mine = mockLiveTasks().filter(function (t) { return t.projectId === pid; });
    const tops = {};
    mine.forEach(function (t) { if (!t.parentId) tops[t.id] = true; });
    return mine.filter(function (t) { return !t.parentId || tops[t.parentId]; })
      .sort(function (a, b) { return (a.order - b.order) || (a.createdAt < b.createdAt ? -1 : 1); });
  }
  function mockRef(id) {
    const p = mockPerson(id);
    return { id: id, name: p ? p.name : "Unknown", active: !!(p && p.active) };
  }
  function mockSummary(p, me) {
    const tasks = mockProjectTasks(p.id);
    const top = tasks.filter(function (t) { return !t.parentId; });
    const done = top.filter(function (t) { return t.status === "done"; }).length;
    const ids = [p.ownerId];
    tasks.forEach(function (t) { if (t.assigneeId && ids.indexOf(t.assigneeId) === -1) ids.push(t.assigneeId); });
    const owner = mockRef(p.ownerId);
    return Object.assign(mockClone(p), {
      ownerName: owner.name, ownerActive: owner.active, done: done, total: top.length,
      progress: top.length ? done / top.length : 0, people: ids.map(mockRef),
      mine: p.ownerId === me.id || tasks.some(function (t) { return t.assigneeId === me.id; }),
      canEdit: mockCanEditProject(p, me)
    });
  }
  function mockPublicTask(t, me, canEdit) {
    const a = t.assigneeId ? mockPerson(t.assigneeId) : null;
    const o = mockClone(t);
    delete o.notifiedAssigneeId;
    delete o.deletedAt;
    return Object.assign(o, {
      assigneeName: a ? a.name : (t.assigneeId ? "Unknown" : ""), assigneeActive: !!(a && a.active),
      canEdit: canEdit, canStatus: canEdit || (!!t.assigneeId && t.assigneeId === me.id)
    });
  }
  function mockDetail(p, me) {
    const canEdit = mockCanEditProject(p, me);
    const tasks = mockProjectTasks(p.id);
    const top = tasks.filter(function (t) { return !t.parentId; }).map(function (t) {
      const o = mockPublicTask(t, me, canEdit);
      o.subtasks = tasks.filter(function (s) { return s.parentId === t.id; }).map(function (s) { return mockPublicTask(s, me, canEdit); });
      o.totalSubtasks = o.subtasks.length;
      o.doneSubtasks = o.subtasks.filter(function (s) { return s.status === "done"; }).length;
      o.canAddSubtask = canEdit || (!!t.assigneeId && t.assigneeId === me.id);
      return o;
    });
    return { ok: true, project: mockSummary(p, me), tasks: top };
  }
  function mockDirectory() {
    return mockPeople.filter(function (p) { return p.active; }).map(function (p) { return { id: p.id, name: p.name }; })
      .sort(function (a, b) { return a.name.localeCompare(b.name); });
  }
  function mockLogAdd(me, action, kind, targetId, projectId, personId, extra) {
    mockLog.push(Object.assign({ id: "mock-log-" + (++mockSeq), at: new Date().toISOString(), actorId: me.id, action: action,
      kind: kind, targetId: targetId, projectId: projectId, personId: personId || "", subtask: false, status: "",
      assigned: false, unassigned: false, ownerChanged: false, title: "" }, extra || {}));
  }
  /** getHome's thisWeek + topProject from the fixtures (same rules as the server). */
  function mockThisWeek(me) {
    const today = mockYmd(0);
    const limit = mockYmd(7);
    const active = {};
    mockProjects.forEach(function (p) { if (p.status === "active") active[p.id] = p; });
    let due = 0;
    let waiting = 0;
    const list = [];
    mockLiveTasks().forEach(function (t) {
      if (t.assigneeId !== me.id || !active[t.projectId] || t.status === "done") return;
      const parent = t.parentId ? mockTask(t.parentId) : null;
      if (t.parentId && !parent) return;
      if (t.status === "waiting") waiting++;
      if (parent && parent.status === "done") return;
      if (t.dueDate && t.dueDate <= limit) {
        due++;
        list.push({ id: t.id, projectId: t.projectId, projectTitle: active[t.projectId].title, title: t.title,
          parentTitle: parent ? parent.title : "", dueDate: t.dueDate, status: t.status, overdue: t.dueDate < today });
      }
    });
    list.sort(function (a, b) { return a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.title.localeCompare(b.title); });
    let top = null;
    Object.keys(active).forEach(function (id) {
      const p = active[id];
      if (!mockCanSeeProject(p, me)) return;
      if (!top || (p.dueDate && (!top.dueDate || p.dueDate < top.dueDate))) top = p;
    });
    const s = top ? mockSummary(top, me) : null;
    return {
      thisWeek: { dueThisWeek: due, waiting: waiting, today: today, tasks: list.slice(0, 5) },
      topProject: s ? { id: s.id, title: s.title, dueDate: s.dueDate, done: s.done, total: s.total, progress: s.progress } : null
    };
  }

  function mockPublicDesign(r, me) {
    const req = mockPerson(r.requesterId);
    const asg = r.assigneeId ? mockPerson(r.assigneeId) : null;
    return Object.assign(mockClone(r), {
      requesterName: req ? req.name : "Unknown", requesterActive: !!(req && req.active),
      assigneeName: asg ? asg.name : "", assigneeActive: !!(asg && asg.active),
      canEdit: r.requesterId === me.id || (!!r.assigneeId && r.assigneeId === me.id) || mockHas(me.roles, ["elder"]),
      canDelete: r.requesterId === me.id || mockHas(me.roles, ["elder"])
    });
  }
  function mockPublicEvent(e) {
    const by = mockPerson(e.createdBy);
    return Object.assign(mockClone(e), { createdByName: by ? by.name : (e.source === "planningcenter" ? "" : "Unknown") });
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
  function mockOtherElders(excludeId) {
    return mockPeople.filter(function (p) {
      return p.id !== excludeId && p.active && p.roles.indexOf("elder") !== -1;
    }).length;
  }
  const MOCK_LAST_ELDER = { ok: false, error: "cannot-remove-last-elder", message: "There must always be at least one active elder." };
  function mockClone(v) { return JSON.parse(JSON.stringify(v)); }

  function mockHandle(body) {
    const SIGNED_OUT = { ok: false, error: "signed-out", message: "Please sign in again." };
    const FORBIDDEN = { ok: false, error: "forbidden", message: "Only elders can do that." };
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
        const dev = me.devices.filter(function (d) { return d.current; })[0] || mockDevice("mock-dev-x", "Browser", 1, 0);
        const wk = mockThisWeek(me); // &empty=1 empties the fixtures, so this is zeros / null then
        return {
          ok: true,
          me: mockPublicMe(me),
          areas: mockAreasFor(me.roles, me.id),
          thisWeek: wk.thisWeek,
          topProject: wk.topProject,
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
        if (me.roles.indexOf("elder") === -1) return FORBIDDEN;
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
        if (me.roles.indexOf("elder") === -1) return FORBIDDEN;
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
        const wasElder = existing.active && existing.roles.indexOf("elder") !== -1;
        const staysElder = willBeActive && cleanRoles.indexOf("elder") !== -1;
        if (wasElder && !staysElder && mockOtherElders(existing.id) < 1) return MOCK_LAST_ELDER;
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
        if (me.roles.indexOf("elder") === -1) return FORBIDDEN;
        const p = mockPerson(body.id);
        if (!p) return { ok: false, error: "not-found", message: "That person was not found." };
        if (p.active && p.roles.indexOf("elder") !== -1 && mockOtherElders(p.id) < 1) return MOCK_LAST_ELDER;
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
        if (me.roles.indexOf("elder") === -1) return FORBIDDEN;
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
        if (!mockHas(me.roles, ["elder", "design"])) {
          return { ok: false, error: "forbidden", message: "Design requests are for elders and the design team." };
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
          if (!mockPublicDesign(r, me).canDelete) return { ok: false, error: "forbidden", message: "Only the person who asked, or an elder, can delete this request." };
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
        if (!mockPublicDesign(r, me).canEdit) return { ok: false, error: "forbidden", message: "Only the person who asked, the person it is assigned to, and elders can edit this request." };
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
        if (!mockHas(me.roles, ["elder", "calendar"])) {
          return { ok: false, error: "forbidden", message: "The calendar is for elders and the calendar team." };
        }
        const canEdit = mockHas(me.roles, ["elder", "calendar"]);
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
        if (!canEdit) return { ok: false, error: "forbidden", message: "Only elders and the calendar team can add or change events." };
        const NOT_FOUND = { ok: false, error: "not-found", message: "That event was not found. It may have been deleted." };
        const live = function (id) { return mockEvents.filter(function (e) { return e.id === id && !e.deletedAt; })[0] || null; };
        const PC_READONLY = { ok: false, error: "validation-error", message: "Planning Center events are edited in Planning Center." };
        if (body.id && live(body.id) && live(body.id).source === "planningcenter") return PC_READONLY;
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
          const e = Object.assign({ id: "mock-event-" + (++mockSeq), createdBy: me.id, createdAt: now, source: "" }, fields);
          mockEvents.push(e);
          return { ok: true, event: mockPublicEvent(e) };
        }
        const e = live(body.id);
        if (!e) return NOT_FOUND;
        Object.assign(e, fields);
        return { ok: true, event: mockPublicEvent(e) };
      }
      /* ---- Step 3: Projects, tasks, Updates (same permission rules as gas/Code.gs) ---- */
      case "listDirectory":
      case "listProjects":
      case "getProject":
      case "saveProject":
      case "saveTask":
      case "updateTaskStatus":
      case "deleteTask":
      case "getUpdates":
        return mockProjects_(body);
      default:
        if (/^cg[A-Z]/.test(String(body.action || ""))) return mockCg(body);
        return { ok: false, error: "validation-error", message: "Unknown action." };
    }
  }

  /** Step 3 mock actions. &fail=status makes updateTaskStatus answer busy (to see the optimistic check revert);
      &quota=low makes assignment emails come back "paused". */
  function mockProjects_(body) {
    const me = mockAuth(body);
    if (!me) return { ok: false, error: "signed-out", message: "Please sign in again." };
    const bad = function (message, field) { return { ok: false, error: "validation-error", message: message, field: field }; };
    const FORBIDDEN_AREA = { ok: false, error: "forbidden", message: "Projects are for elders and people who have been added to a project." };
    const NOT_YOURS = { ok: false, error: "forbidden", message: "You aren’t part of this project." };
    const TASK_GONE = { ok: false, error: "not-found", message: "That task was not found. It may have been deleted." };
    const PROJECT_GONE = { ok: false, error: "not-found", message: "That project was not found." };
    const elder = mockHas(me.roles, ["elder"]);
    const access = elder || mockInvited(me.id);
    const now = new Date().toISOString();
    const activePerson = function (id) { const p = mockPerson(id); return !!(p && p.active); };
    const withDetail = function (p, extra) { return Object.assign(mockDetail(p, me), extra || {}); };

    if (body.action === "listDirectory") return access ? { ok: true, people: mockDirectory() } : FORBIDDEN_AREA;
    if (body.action === "listProjects") {
      if (!access) return FORBIDDEN_AREA;
      const list = mockProjects.filter(function (p) { return mockCanSeeProject(p, me); }).map(function (p) { return mockSummary(p, me); })
        .sort(function (a, b) {
          if (a.dueDate !== b.dueDate) return !a.dueDate ? 1 : !b.dueDate ? -1 : a.dueDate < b.dueDate ? -1 : 1;
          return a.updatedAt < b.updatedAt ? 1 : -1;
        });
      return { ok: true, projects: list, canCreate: elder, seesAll: elder, today: mockYmd(0) };
    }
    if (body.action === "getUpdates") {
      if (!access) return FORBIDDEN_AREA;
      const updates = mockLog.filter(function (u) { const p = mockProject(u.projectId); return !!p && mockCanSeeProject(p, me); })
        .sort(function (a, b) { return a.at < b.at ? 1 : -1; }).slice(0, 50).map(function (u) {
          const p = mockProject(u.projectId);
          const t = u.kind === "task" ? mockTasks.filter(function (x) { return x.id === u.targetId; })[0] : null;
          return Object.assign(mockClone(u), { projectTitle: p.title, title: u.kind === "project" ? p.title : (t ? t.title : u.title),
            actorName: mockRef(u.actorId).name, personName: u.personId ? mockRef(u.personId).name : "" });
        });
      return { ok: true, updates: updates, today: mockYmd(0) };
    }
    if (body.action === "getProject") {
      const p = mockProject(body.id);
      if (!p) return PROJECT_GONE;
      if (!mockCanOpenProject(p, me)) return NOT_YOURS;
      return withDetail(p, { directory: mockDirectory(), today: mockYmd(0) });
    }
    if (body.action === "saveProject") {
      const isNew = !body.id;
      if (isNew && !elder) return { ok: false, error: "forbidden", message: "Only elders can create projects." };
      const title = String(body.title || "").replace(/\s+/g, " ").trim();
      if (!title) return bad("Please give the project a title.", "title");
      const due = String(body.dueDate || "").trim();
      if (due && !MOCK_YMD_RE.test(due)) return bad("Due date must be a date (YYYY-MM-DD) or blank.", "dueDate");
      if (body.status && ["active", "done", "archived"].indexOf(body.status) === -1) return bad("Status must be active, done or archived.", "status");
      const fields = { title: title, notes: String(body.notes || "").trim(), dueDate: due, updatedAt: now };
      if (isNew) {
        const ownerId = body.ownerId || me.id;
        if (!activePerson(ownerId)) return bad("Pick an owner who is active on the hub.", "ownerId");
        const p = Object.assign({ id: "mock-project-" + (++mockSeq), ownerId: ownerId, status: body.status || "active", createdAt: now }, fields);
        mockProjects.push(p);
        mockLogAdd(me, "project.add", "project", p.id, p.id, ownerId, { status: p.status, ownerChanged: ownerId !== me.id });
        return withDetail(p);
      }
      const p = mockProject(body.id);
      if (!p) return PROJECT_GONE;
      if (!mockCanOpenProject(p, me)) return NOT_YOURS;
      if (!mockCanEditProject(p, me)) return { ok: false, error: "forbidden", message: "Only the project owner and elders can change this project." };
      const owner = body.ownerId || p.ownerId;
      if (owner !== p.ownerId && !activePerson(owner)) return bad("Pick an owner who is active on the hub.", "ownerId");
      const st = body.status || p.status;
      mockLogAdd(me, "project.update", "project", p.id, p.id, owner, { status: st !== p.status ? st : "", ownerChanged: owner !== p.ownerId });
      Object.assign(p, fields, { ownerId: owner, status: st });
      return withDetail(p);
    }
    if (body.action === "saveTask") {
      const isNew = !body.id;
      const row = isNew ? null : mockTask(body.id);
      if (!isNew && !row) return TASK_GONE;
      const p = mockProject(isNew ? body.projectId : row.projectId);
      if (!p) return PROJECT_GONE;
      if (!mockCanOpenProject(p, me)) return NOT_YOURS;
      if (p.status === "archived") return bad("This project is archived. Make it active to change its tasks.");
      const title = String(body.title || "").replace(/\s+/g, " ").trim();
      if (!title) return bad("Please give the task a title.", "title");
      const due = String(body.dueDate || "").trim();
      if (due && !MOCK_YMD_RE.test(due)) return bad("Due date must be a date (YYYY-MM-DD) or blank.", "dueDate");
      const status = body.status || (row ? row.status : "open");
      if (["open", "waiting", "done"].indexOf(status) === -1) return bad("Status must be open, waiting or done.", "status");
      const assigneeId = String(body.assigneeId || "");
      const canEdit = mockCanEditProject(p, me);
      const parentId = isNew ? String(body.parentId || "") : row.parentId;
      const parent = parentId ? mockTask(parentId) : null;
      if (!canEdit) {
        if (!isNew) return { ok: false, error: "forbidden", message: "Only the project owner and elders can edit or delete tasks. You can change the status of your own tasks." };
        if (!parent || parent.parentId || parent.projectId !== p.id || parent.assigneeId !== me.id || (assigneeId && assigneeId !== me.id)) {
          return { ok: false, error: "forbidden", message: "You can add subtasks to a task assigned to you, for yourself or unassigned." };
        }
      }
      if (parentId && !parent) return bad("That parent task was not found.", "parentId");
      if (parent && parent.parentId) return bad("Subtasks can’t have their own subtasks.", "parentId");
      if (assigneeId && (isNew || assigneeId !== row.assigneeId) && !activePerson(assigneeId)) return bad("Pick someone who is active on the hub.", "assigneeId");
      const prevNotified = row ? row.notifiedAssigneeId : "";
      const oldAssignee = row ? row.assigneeId : "";
      const fields = { title: title, notes: String(body.notes || "").trim(), assigneeId: assigneeId, notifiedAssigneeId: assigneeId,
        dueDate: due, status: status, doneAt: status === "done" ? (row && row.status === "done" ? row.doneAt : now) : "", updatedAt: now };
      let t = row;
      if (isNew) {
        const order = mockTasks.filter(function (x) { return x.projectId === p.id && x.parentId === parentId; })
          .reduce(function (m, x) { return Math.max(m, x.order); }, 0) + 1;
        t = Object.assign({ id: "mock-task-" + (++mockSeq), projectId: p.id, parentId: parentId, order: order, deletedAt: "", createdAt: now }, fields);
        mockTasks.push(t);
      } else {
        Object.assign(t, fields);
      }
      p.updatedAt = now;
      mockLogAdd(me, isNew ? "task.add" : "task.update", "task", t.id, p.id, assigneeId, { subtask: !!parentId,
        status: isNew || (row && status !== row.status) ? status : "", assigned: !!assigneeId && assigneeId !== oldAssignee,
        unassigned: !assigneeId && !!oldAssignee, title: title });
      let email = "none";
      if (assigneeId && assigneeId !== me.id && assigneeId !== prevNotified) {
        const who = mockPerson(assigneeId);
        email = !(who && who.active && who.assignmentEmails) ? "off" : params.get("quota") === "low" ? "paused" : "sent";
      }
      return withDetail(p, { task: mockPublicTask(t, me, canEdit), email: email });
    }
    if (body.action === "updateTaskStatus") {
      if (["open", "waiting", "done"].indexOf(body.status) === -1) return bad("Status must be open, waiting or done.", "status");
      const t = mockTask(body.id);
      if (!t || (t.parentId && !mockTask(t.parentId))) return TASK_GONE;
      const p = mockProject(t.projectId);
      if (!p) return PROJECT_GONE;
      if (!mockCanOpenProject(p, me)) return NOT_YOURS;
      const canEdit = mockCanEditProject(p, me);
      if (!canEdit && t.assigneeId !== me.id) return { ok: false, error: "forbidden", message: "Only the person it is assigned to, the project owner and elders can change its status." };
      if (p.status === "archived") return bad("This project is archived. Make it active to change its tasks.");
      if (params.get("fail") === "status") return { ok: false, error: "busy", message: "The hub is busy. Please try again in a moment." };
      if (body.status !== t.status) {
        Object.assign(t, { status: body.status, doneAt: body.status === "done" ? now : "", updatedAt: now });
        p.updatedAt = now;
        mockLogAdd(me, "task.status", "task", t.id, p.id, t.assigneeId, { subtask: !!t.parentId, status: body.status, title: t.title });
      }
      return withDetail(p, { task: mockPublicTask(t, me, canEdit) });
    }
    // deleteTask
    const t = mockTask(body.id);
    if (!t) return TASK_GONE;
    const p = mockProject(t.projectId);
    if (!p) return PROJECT_GONE;
    if (!mockCanOpenProject(p, me)) return NOT_YOURS;
    if (!mockCanEditProject(p, me)) return { ok: false, error: "forbidden", message: "Only the project owner and elders can edit or delete tasks. You can change the status of your own tasks." };
    let n = 0;
    mockLiveTasks().forEach(function (x) { if (x.id === t.id || x.parentId === t.id) { x.deletedAt = now; n++; } });
    p.updatedAt = now;
    mockLogAdd(me, "task.delete", "task", t.id, p.id, t.assigneeId, { subtask: !!t.parentId, title: t.title });
    return withDetail(p, { deleted: n });
  }

  /* ---- Part 2: Community Groups fixtures (placeholder groups and families only; same rules as gas/Code.gs) ---- */
  // Membership is explicit (mockCgMembers) and never follows from roles: Lead Elder (default persona) is in no group.
  const mockCgGroups = (MOCK_EMPTY ? [] : [
    ["mock-group-1", "Northside", "Tuesdays, 7 pm", "North end"],
    ["mock-group-2", "Riverside", "Wednesdays, 6:30 pm", "Downtown"],
    ["mock-group-3", "Hillcrest", "Thursdays, 7 pm", "East side"]
  ]).map(function (g, i) { return { id: g[0], name: g[1], meets: g[2], area: g[3], order: i + 1, archivedAt: "" }; });
  const mockCgMembers = (MOCK_EMPTY ? [] : [
    ["mock-cgm-1", "mock-group-1", "mock-person-7", "leader"],
    ["mock-cgm-2", "mock-group-1", "mock-person-5", "connector"],
    ["mock-cgm-3", "mock-group-2", "mock-person-2", "leader"]
  ]).map(function (m) { return { id: m[0], groupId: m[1], personId: m[2], teamRole: m[3], removedAt: "" }; });
  const mockCgHouseholds = [
    { id: "mock-hh-1", kind: "family", lastName: "Sample", people: [
      { name: "Alex Sample", phone: "555-0101", email: "alex.sample@example.org" },
      { name: "Jordan Sample", phone: "555-0102", email: "" }, { name: "Casey Sample", child: true, age: "8" }] },
    { id: "mock-hh-2", kind: "family", lastName: "Example", people: [
      { name: "Riley Example", phone: "555-0103", email: "riley@example.org" }, { name: "Sky Example", child: true, age: "5" },
      { name: "Lee Example", child: true, age: "3" }] },
    { id: "mock-hh-3", kind: "person", status: "visitor", people: [{ name: "Pat Placeholder", phone: "", email: "pat@example.org" }] },
    { id: "mock-hh-4", kind: "family", lastName: "Demo", people: [
      { name: "Drew Demo", phone: "555-0104", email: "" }, { name: "Quinn Demo", phone: "555-0105", email: "" }] },
    { id: "mock-hh-5", kind: "person", status: "member", people: [{ name: "Robin Mockup", phone: "555-0106", email: "" }] },
    { id: "mock-hh-6", kind: "family", lastName: "Model", people: [
      { name: "Avery Model", phone: "", email: "avery@example.org" }, { name: "Blake Model", child: true, age: "11" }] }
  ];
  const mockCgPlacements = (MOCK_EMPTY ? [] : [
    ["mock-pl-1", "mock-hh-1", "mock-group-1", "committed"], ["mock-pl-2", "mock-hh-2", "mock-group-1", "reached"],
    ["mock-pl-3", "mock-hh-3", "mock-group-1", "notnow"], ["mock-pl-4", "mock-hh-4", "mock-group-2", "committed"]
  ]).map(function (p, i) { return { id: p[0], householdId: p[1], groupId: p[2], status: p[3], addedBy: "mock-person-7", createdAt: mockIso(20 - i), removedAt: "" }; });
  const mockCgGuests = (MOCK_EMPTY ? [] : [
    { id: "mock-gu-1", groupId: "mock-group-1", name: "Taylor Guest", contact: "555-0107", area: "North end", sunday: mockYmd(-3),
      usher: "Sam", note: "Has two kids. Asked about a group near the school.", status: "new" },
    { id: "mock-gu-2", groupId: "mock-group-1", name: "Morgan Visitor", contact: "morgan@example.org", area: "", sunday: mockYmd(-10),
      usher: "", note: "", status: "reached" },
    { id: "mock-gu-3", groupId: "mock-group-2", name: "Jamie Newcomer", contact: "", area: "Downtown", sunday: mockYmd(-3),
      usher: "Kim", note: "", status: "new" }
  ]).map(function (x, i) { return Object.assign({ loggedBy: "mock-person-1", createdAt: mockIso(3 + i), updatedAt: mockIso(1), deletedAt: "" }, x); });
  const mockCgGuide = [
    { id: "mock-guide-1", kind: "page", title: "Starting a group", subtitle: "Read this first", order: 1,
      body: "## Why groups\nGroups are where the church becomes a **family**. Keep it simple: eat, read, pray.\n\n" +
        "## Your first night\n- Start and end on time\n- Learn every name\n- Ask one good question\n\n" +
        "> Hospitality is the work. Everything else follows.\n\n! Text new people within two days.\n\n" +
        "More help: [leader handbook](https://drive.google.com/file/d/example-handbook/view)" },
    { id: "mock-guide-2", kind: "page", title: "Hosting well", subtitle: "Space, food and time", order: 2,
      body: "## The room\nChairs in a circle. Kids’ space nearby.\n\n| Time | What |\n|---|---|\n| 7:00 | Food |\n| 7:45 | Discussion |\n| 8:30 | Prayer |" },
    { id: "mock-guide-3", kind: "page", title: "Following up with guests", subtitle: "", order: 3,
      body: "When a guest is handed to your group:\n\n1. Reach out within two days\n2. Invite them personally\n3. Mark them *Reached out* in the app" },
    { id: "mock-guide-4", kind: "link", title: "Leader handbook", note: "PDF in the shared Drive", featured: true,
      url: "https://drive.google.com/file/d/example-handbook/view" },
    { id: "mock-guide-5", kind: "link", title: "Sign-up sheet template", note: "", featured: false,
      url: "https://docs.google.com/spreadsheets/d/example-signup/edit" },
    { id: "mock-guide-6", kind: "link", title: "Welcome night slides", note: "Uploaded file in the old app", featured: false, url: "" }
  ].map(function (r, i) { return Object.assign({ createdAt: mockIso(30 - i), updatedAt: mockIso(10 - i), deletedAt: "" }, r); });
  const MOCK_CG_RANK = { leader: 0, support: 1, connector: 2, member: 3 };

  function mockCg(body) {
    const me = mockAuth(body);
    if (!me) return { ok: false, error: "signed-out", message: "Please sign in again." };
    if (!mockHas(me.roles, ["elder", "group_leader"])) {
      return { ok: false, error: "forbidden", message: "Community Groups is for elders and group leaders." };
    }
    const elder = mockHas(me.roles, ["elder"]);
    const now = new Date().toISOString();
    const bad = function (message, field) { return { ok: false, error: "validation-error", message: message, field: field }; };
    const ADMIN_ONLY = { ok: false, error: "forbidden", message: "Only elders can do that in Community Groups." };
    const NOT_YOURS = { ok: false, error: "forbidden", message: "You can only open the groups you belong to." };
    const GROUP_GONE = { ok: false, error: "not-found", message: "That group was not found. It may have been removed." };
    const live = function (id) { return mockCgGroups.filter(function (g) { return g.id === id && !g.archivedAt; })[0] || null; };
    const liveGroups = function () { return mockCgGroups.filter(function (g) { return !g.archivedAt; }).sort(function (a, b) { return a.order - b.order; }); };
    const members = function () { return mockCgMembers.filter(function (m) { return !m.removedAt && !!live(m.groupId); }); };
    const mine = {};
    members().forEach(function (m) {
      if (m.personId === me.id && (!mine[m.groupId] || MOCK_CG_RANK[m.teamRole] < MOCK_CG_RANK[mine[m.groupId]])) mine[m.groupId] = m.teamRole;
    });
    const canSee = function (gid) { return elder || !!mine[gid]; };
    const placements = function () { return mockCgPlacements.filter(function (p) { return !p.removedAt && !!live(p.groupId); }); };
    const guests = function () { return mockCgGuests.filter(function (x) { return !x.deletedAt && !!live(x.groupId); }); };
    const areaRole = function (p) { return !!p && mockHas(p.roles, ["elder", "group_leader"]); };
    function summary(g) {
      const counts = { committed: 0, reached: 0, notnow: 0, newGuests: 0 };
      placements().forEach(function (p) { if (p.groupId === g.id) counts[p.status]++; });
      guests().forEach(function (x) { if (x.groupId === g.id && x.status === "new") counts.newGuests++; });
      const isMine = !g.archivedAt && !!mine[g.id];
      const team = g.archivedAt ? [] : members().filter(function (m) { return m.groupId === g.id; }).map(function (m) {
        const r = mockRef(m.personId);
        return { id: m.id, personId: m.personId, name: r.name, active: r.active, teamRole: m.teamRole };
      }).sort(function (a, b) { return (MOCK_CG_RANK[a.teamRole] - MOCK_CG_RANK[b.teamRole]) || a.name.localeCompare(b.name); });
      return { id: g.id, name: g.name, meets: g.meets, area: g.area, order: g.order, archived: !!g.archivedAt, archivedAt: g.archivedAt,
        team: team, counts: counts, mine: isMine, myTeamRole: isMine ? mine[g.id] : "",
        canEditDetails: !g.archivedAt && (elder || mine[g.id] === "leader"), label: isMine ? "My group" : g.name };
    }
    function household(h, withContact) {
      const people = h.people.map(function (x) {
        const o = { name: x.name, child: !!x.child, age: x.age || "" };
        if (withContact) { o.phone = x.phone || ""; o.email = x.email || ""; }
        return o;
      });
      let sub;
      if (h.kind === "family") {
        const adults = people.filter(function (x) { return !x.child; }).map(function (x) { return x.name.split(" ")[0]; });
        const kids = people.filter(function (x) { return x.child; }).length;
        sub = adults.join(" & ") + (kids ? " · " + kids + (kids > 1 ? " kids" : " kid") : "");
      } else sub = h.status === "member" ? "Member" : h.status === "visitor" ? "Visitor" : "Attender";
      return { id: h.id, kind: h.kind, name: h.kind === "family" ? h.lastName + " family" : people[0].name, sub: sub, people: people };
    }
    function guest(x) {
      const g = live(x.groupId);
      return Object.assign(mockClone(x), { groupName: g ? g.name : "", loggedByName: mockRef(x.loggedBy).name });
    }
    function detail(g, extra) {
      const pls = placements().filter(function (p) { return p.groupId === g.id; }).map(function (p) {
        const h = mockCgHouseholds.filter(function (x) { return x.id === p.householdId; })[0];
        return { id: p.id, householdId: p.householdId, status: p.status, addedByName: mockRef(p.addedBy).name, addedAt: p.createdAt,
          household: household(h, true) };
      }).sort(function (a, b) { return a.household.name.localeCompare(b.household.name); });
      const gs = guests().filter(function (x) { return x.groupId === g.id; }).map(guest)
        .sort(function (a, b) { return a.sunday < b.sunday ? 1 : a.sunday > b.sunday ? -1 : 0; });
      return Object.assign({ ok: true, group: summary(g), placements: pls, guests: gs, isAdmin: elder }, extra || {});
    }
    function publicGuide(r) {
      const o = { id: r.id, kind: r.kind, title: r.title, subtitle: r.subtitle || "", note: r.note || "", order: r.order || 0,
        featured: r.kind === "link" && !!r.featured, createdAt: r.createdAt, updatedAt: r.updatedAt };
      if (r.kind === "page") o.body = r.body;
      else { o.url = r.url; o.needsLink = !r.url; }
      return o;
    }
    const liveGuide = function () { return mockCgGuide.filter(function (r) { return !r.deletedAt; }); };
    const txt = function (v, max) { return String(v == null ? "" : v).replace(/[<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max); };

    switch (body.action) {
      case "cgOverview": {
        const all = liveGroups().map(summary);
        const my = all.filter(function (g) { return g.mine; });
        const featured = liveGuide().filter(function (r) { return r.kind === "link" && r.featured && r.url; })[0];
        return { ok: true, isAdmin: elder, myGroups: my, groups: elder ? all : my, featured: featured ? publicGuide(featured) : null,
          guidePages: liveGuide().filter(function (r) { return r.kind === "page"; }).length };
      }
      case "cgGetGroup": {
        const g = live(body.groupId);
        if (!g) return GROUP_GONE;
        if (!canSee(g.id)) return NOT_YOURS;
        return detail(g);
      }
      case "cgListHouseholds": {
        const g = live(body.groupId);
        if (!g) return GROUP_GONE;
        if (!canSee(g.id)) return NOT_YOURS;
        const placed = {};
        placements().forEach(function (p) { placed[p.householdId] = p; });
        const list = mockCgHouseholds.map(function (h) {
          const o = household(h, false);
          const p = placed[h.id];
          o.placement = p ? { placementId: p.groupId === g.id ? p.id : "", groupId: p.groupId, groupName: live(p.groupId).name,
            here: p.groupId === g.id, status: p.status } : null;
          return o;
        }).sort(function (a, b) { return (!!a.placement - !!b.placement) || a.name.localeCompare(b.name); });
        return { ok: true, groupId: g.id, groupName: g.name, households: list, total: list.length,
          available: list.filter(function (x) { return !x.placement; }).length };
      }
      case "cgPlace": {
        const g = live(body.groupId);
        if (!g) return GROUP_GONE;
        if (!canSee(g.id)) return NOT_YOURS;
        const cur = placements().filter(function (p) { return p.householdId === body.householdId; })[0];
        if (cur && cur.groupId !== g.id) return bad("Already in " + live(cur.groupId).name + ".", "householdId");
        let id = cur ? cur.id : "";
        if (!cur) {
          id = "mock-pl-" + (++mockSeq);
          mockCgPlacements.push({ id: id, householdId: body.householdId, groupId: g.id, status: "reached", addedBy: me.id, createdAt: now, removedAt: "" });
        }
        return detail(g, { placementId: id });
      }
      case "cgUpdatePlacement": {
        const p = placements().filter(function (x) { return x.id === body.id; })[0];
        if (!p) return { ok: false, error: "not-found", message: "That person or family is no longer in this group." };
        if (!canSee(p.groupId)) return NOT_YOURS;
        if (body.remove === true) p.removedAt = now;
        else if (["committed", "reached", "notnow"].indexOf(body.status) === -1) return bad("Status must be committed, reached or notnow.", "status");
        else p.status = body.status;
        return detail(live(p.groupId));
      }
      case "cgSaveGuest": {
        const name = txt(body.name, 80);
        if (!name) return bad("Add their name.", "name");
        if (body.sunday && !MOCK_YMD_RE.test(body.sunday)) return bad("Pick the Sunday they visited, or leave it blank.", "sunday");
        const fields = { name: name, contact: txt(body.contact, 120), area: txt(body.area, 80), usher: txt(body.usher, 80),
          note: String(body.note || "").trim().slice(0, 500), sunday: body.sunday || "", updatedAt: now };
        if (body.status) fields.status = body.status;
        let x;
        if (!body.id) {
          const g = live(body.groupId);
          if (!g) return GROUP_GONE;
          if (!canSee(g.id)) return NOT_YOURS;
          x = Object.assign({ id: "mock-gu-" + (++mockSeq), groupId: g.id, status: "new", loggedBy: me.id, createdAt: now, deletedAt: "" }, fields);
          mockCgGuests.push(x);
        } else {
          x = guests().filter(function (y) { return y.id === body.id; })[0];
          if (!x) return { ok: false, error: "not-found", message: "That guest was not found. They may have been deleted." };
          if (!canSee(x.groupId)) return NOT_YOURS;
          const target = body.groupId || x.groupId;
          if (!live(target)) return GROUP_GONE;
          if (target !== x.groupId && !elder) return { ok: false, error: "forbidden", message: "Only elders can hand a guest to another group." };
          Object.assign(x, fields, { groupId: target });
        }
        return detail(live(x.groupId), { guest: guest(x) });
      }
      case "cgDeleteGuest": {
        const x = guests().filter(function (y) { return y.id === body.id; })[0];
        if (!x) return { ok: false, error: "not-found", message: "That guest was not found. They may have been deleted." };
        if (!canSee(x.groupId)) return NOT_YOURS;
        x.deletedAt = now;
        return detail(live(x.groupId), { id: x.id });
      }
      case "cgSaveGroup": {
        if (!body.id && !elder) return { ok: false, error: "forbidden", message: "Only elders can add groups." };
        const name = txt(body.name, 60);
        if (!name) return bad("Give the group a name.", "name");
        if (liveGroups().some(function (g) { return g.id !== body.id && g.name.toLowerCase() === name.toLowerCase(); })) {
          return bad("Another group already has that name.", "name");
        }
        let g;
        if (!body.id) {
          g = { id: "mock-group-" + (++mockSeq), name: name, meets: txt(body.meets, 80), area: txt(body.area, 80),
            order: mockCgGroups.reduce(function (m, x) { return Math.max(m, x.order); }, 0) + 1, archivedAt: "" };
          mockCgGroups.push(g);   // starts empty: no membership for the creator
        } else {
          g = live(body.id);
          if (!g) return GROUP_GONE;
          if (!(elder || mine[g.id] === "leader")) return { ok: false, error: "forbidden", message: "Only elders and the group’s leader can change the group’s name and meeting details." };
          Object.assign(g, { name: name, meets: txt(body.meets, 80), area: txt(body.area, 80) });
        }
        return { ok: true, group: summary(g) };
      }
      case "cgArchiveGroup": {
        if (!elder) return ADMIN_ONLY;
        const g = mockCgGroups.filter(function (x) { return x.id === body.id; })[0];
        if (!g) return GROUP_GONE;
        let released = 0;
        if (body.archived === true) g.archivedAt = g.archivedAt || now;
        else if (g.archivedAt) {
          if (liveGroups().some(function (x) { return x.name.toLowerCase() === g.name.toLowerCase(); })) {
            return bad("A live group already has this name. Rename that group first.", "name");
          }
          g.archivedAt = "";
          const elsewhere = {};
          placements().forEach(function (p) { if (p.groupId !== g.id) elsewhere[p.householdId] = true; });
          placements().forEach(function (p) { if (p.groupId === g.id && elsewhere[p.householdId]) { p.removedAt = now; released++; } });
        }
        return { ok: true, group: summary(g), released: released };
      }
      case "cgSaveMember": {
        if (!elder) return ADMIN_ONLY;
        const g = live(body.groupId);
        if (!g) return GROUP_GONE;
        const p = mockPerson(body.personId);
        if (!p || !p.active) return bad("Pick someone who is active on the hub.", "personId");
        if (!MOCK_CG_RANK.hasOwnProperty(body.teamRole)) return bad("Team role must be leader, support, connector or member.", "teamRole");
        let m = members().filter(function (x) { return x.groupId === g.id && x.personId === p.id; })[0];
        if (m) m.teamRole = body.teamRole;
        else {
          m = { id: "mock-cgm-" + (++mockSeq), groupId: g.id, personId: p.id, teamRole: body.teamRole, removedAt: "" };
          mockCgMembers.push(m);
        }
        return { ok: true, member: { id: m.id, groupId: g.id, groupName: g.name, personId: p.id, name: p.name, active: p.active,
          teamRole: m.teamRole, hasAreaRole: areaRole(p) }, hasAreaRole: areaRole(p) };
      }
      case "cgRemoveMember": {
        if (!elder) return ADMIN_ONLY;
        const m = mockCgMembers.filter(function (x) { return x.id === body.id && !x.removedAt; })[0];
        if (!m) return { ok: false, error: "not-found", message: "That assignment was not found. It may have been removed." };
        m.removedAt = now;
        return { ok: true, id: m.id };
      }
      case "cgListGuide": {
        const rows = liveGuide().map(publicGuide);
        return { ok: true, canEdit: elder,
          pages: rows.filter(function (r) { return r.kind === "page"; }).sort(function (a, b) { return a.order - b.order; }),
          links: rows.filter(function (r) { return r.kind === "link" && (elder || !r.needsLink); })
            .sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; }) };
      }
      case "cgSaveGuide": {
        if (!elder) return ADMIN_ONLY;
        const row = body.id ? liveGuide().filter(function (r) { return r.id === body.id; })[0] : null;
        if (body.id && !row) return { ok: false, error: "not-found", message: "That guide item was not found. It may have been deleted." };
        const kind = row ? row.kind : body.kind;
        if (kind !== "page" && kind !== "link") return bad("kind must be page or link.", "kind");
        const title = txt(body.title, 120);
        if (!title) return bad("Add a title.", "title");
        const fields = { title: title, updatedAt: now };
        if (kind === "page") {
          const b = String(body.body || "").trim();
          if (!b) return bad("Add the page text.", "body");
          Object.assign(fields, { subtitle: txt(body.subtitle, 200), body: b.slice(0, 20000) });
          if (body.order) fields.order = Number(body.order);
        } else {
          const url = String(body.url || "").trim();
          if (!/^https:\/\/[^\s<>"'`]+$/i.test(url)) return bad("Paste a link that starts with https:// (for a file, share it from Google Drive and paste that link).", "url");
          Object.assign(fields, { url: url, note: txt(body.note, 200), featured: body.featured === true });
        }
        let r = row;
        if (!r) {
          r = Object.assign({ id: "mock-guide-" + (++mockSeq), kind: kind, createdAt: now, deletedAt: "",
            order: liveGuide().filter(function (x) { return x.kind === "page"; }).length + 1 }, fields);
          mockCgGuide.push(r);
        } else Object.assign(r, fields);
        return { ok: true, item: publicGuide(r) };
      }
      case "cgDeleteGuide": {
        if (!elder) return ADMIN_ONLY;
        const r = liveGuide().filter(function (x) { return x.id === body.id; })[0];
        if (!r) return { ok: false, error: "not-found", message: "That guide item was not found. It may have been deleted." };
        r.deletedAt = now;
        return { ok: true, id: r.id };
      }
      case "cgAdmin": {
        if (!elder) return ADMIN_ONLY;
        const all = liveGroups().map(summary).concat(mockCgGroups.filter(function (g) { return !!g.archivedAt; }).map(summary));
        const assigned = {};
        members().forEach(function (m) { assigned[m.personId] = true; });
        const people = mockPeople.filter(function (p) { return p.active; }).map(function (p) {
          return { id: p.id, name: p.name, groupLeader: p.roles.indexOf("group_leader") !== -1, elder: p.roles.indexOf("elder") !== -1 };
        }).sort(function (a, b) { return a.name.localeCompare(b.name); });
        const placedIds = {};
        placements().forEach(function (p) { placedIds[p.householdId] = true; });
        return { ok: true, groups: all,
          members: members().map(function (m) {
            const p = mockPerson(m.personId);
            return { id: m.id, groupId: m.groupId, groupName: live(m.groupId).name, personId: m.personId, name: p ? p.name : "Unknown",
              active: !!(p && p.active), teamRole: m.teamRole, hasAreaRole: areaRole(p) };
          }),
          people: people, unassignedLeaders: people.filter(function (x) { return x.groupLeader && !assigned[x.id]; }),
          guests: guests().map(guest).sort(function (a, b) { return a.sunday < b.sunday ? 1 : -1; }),
          households: { total: mockCgHouseholds.length, unplaced: mockCgHouseholds.filter(function (h) { return !placedIds[h.id]; }).length } };
      }
      default:
        return { ok: false, error: "validation-error", message: "Unknown action." };
    }
  }

  function mockApi(body) {
    const delay = /^(getHome|listPeopleAdmin|listDesignRequests|listEvents|listProjects|getProject|getUpdates|cgOverview|cgGetGroup|cgListGuide|cgAdmin|cgListHouseholds)$/.test(body.action) ? 700 : 450;
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(mockHandle(body)); }, delay);
    });
  }

  /* ---------------- DOM helpers ---------------- */

  const $ = function (id) { return document.getElementById(id); };
  const views = ["viewLoading", "viewError", "viewSignIn", "viewHome", "viewProjects", "viewProject", "viewUpdates", "viewMe",
    "viewPeople", "viewDesign", "viewCalendar", "viewGroups", "viewGroup", "viewGuide", "viewGuidePage", "viewGroupsAdmin"];
  // Views that belong to the signed-in app: they get the bottom tab bar. Only Home keeps the brand top bar.
  const TAB_VIEWS = { viewHome: true, viewProjects: true, viewProject: true, viewUpdates: true, viewMe: true, viewPeople: true,
    viewDesign: true, viewCalendar: true, viewGroups: true, viewGroup: true, viewGuide: true, viewGuidePage: true,
    viewGroupsAdmin: true };

  function show(viewId) {
    views.forEach(function (v) { $(v).hidden = v !== viewId; });
    const inApp = !!TAB_VIEWS[viewId];
    $("tabbar").hidden = !inApp;
    document.body.classList.toggle("tabs", inApp);
    $("topBar").hidden = inApp && viewId !== "viewHome";
    updateNetBanner(); // the full-screen error view has its own Try again, so the banner steps aside there
    window.scrollTo(0, 0);
  }

  /* ---------------- offline / can't-reach banner (Step 4) ---------------- */

  // netFailed: the last API call couldn't reach the hub (fetch threw). Cleared by the next call that gets any reply,
  // or when the phone comes back online. The banner shows while offline or netFailed (never over the error view).
  let netFailed = false;
  const NET_TEXT = {
    offline: "You’re offline. Changes won’t save until you’re back online.",
    unreachable: "Can’t reach the hub right now. Check your connection, then tap Retry."
  };

  function noteNetwork(res) {
    const failed = !!res && res.error === "network";
    if (failed === netFailed) return;
    netFailed = failed;
    updateNetBanner();
  }

  function updateNetBanner() {
    const offline = navigator.onLine === false;
    $("netText").textContent = offline ? NET_TEXT.offline : NET_TEXT.unreachable;
    $("netBanner").hidden = !(offline || netFailed) || !$("viewError").hidden;
  }

  window.addEventListener("offline", updateNetBanner);
  window.addEventListener("online", function () {
    netFailed = false;
    updateNetBanner();
    if (!$("viewError").hidden && token()) boot(); // the app couldn't start: try again by itself
  });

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
    calView: MOCK && params.get("view") === "week" ? "week" : "month", calDay: null,
    // Step 3: listProjects result, Mine/All/Done filter, open project (getProject result), expanded task ids,
    // the owner picker directory for new projects, and the getUpdates result.
    projects: null, projFilter: "mine", project: null, expanded: {}, directory: null, updates: null,
    // Part 2: Community Groups — cgOverview, the open group (cgGetGroup), its People/New guests filter, the guide
    // (cgListGuide), the elder admin (cgAdmin) and its Groups/Leaders/Guests filter, and the "Add people" picker list.
    cg: null, cgGroup: null, cgFilter: "people", cgGuide: null, cgAdmin: null, cgAdmFilter: "groups", cgPick: null };
  const HOME_STALE_MS = 60 * 1000;
  let projSeq = 0;
  let projDetailSeq = 0;
  let updSeq = 0;
  let homeSeq = 0;
  let peopleSeq = 0;
  let designSeq = 0;
  let calSeq = 0;
  let cgSeq = 0;      // every Community Groups load (overview, group, guide, admin, picker) shares one counter
  let calPending = {}; // "from|to" windows being fetched by ensureCalRange()

  function token() { return store.get(TOKEN_KEY) || ""; }
  function hasRole(r) { return !!(state.me && Array.isArray(state.me.roles) && state.me.roles.indexOf(r) !== -1); }
  function isElder() { return hasRole("elder"); } // elders manage People and roles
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
    state.projects = null;
    state.projFilter = "mine";
    state.project = null;
    state.expanded = {};
    state.directory = null;
    state.updates = null;
    state.cg = null;
    state.cgGroup = null;
    state.cgFilter = "people";
    state.cgGuide = null;
    state.cgAdmin = null;
    state.cgAdmFilter = "groups";
    state.cgPick = null;
    cgSeq++;
    calPending = {};
    projSeq++;
    projDetailSeq++;
    updSeq++;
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
    state.projects = null;
    state.project = null;
    state.directory = null;
    state.updates = null;
    state.cg = null;
    state.cgGroup = null;
    state.cgGuide = null;
    state.cgAdmin = null;
    state.cgPick = null;
    applySession(res);
    route();
  }

  /* ---------------- router (#home, #projects, #project/{id}, #updates, #me, #people, #design, #calendar) ---------------- */

  // Part 2 adds #groups, #group/{id}, #guide, #guide/{id} (route "guidepage") and #groups-admin.
  const ROUTES = { home: "viewHome", projects: "viewProjects", project: "viewProject", updates: "viewUpdates", me: "viewMe",
    people: "viewPeople", design: "viewDesign", calendar: "viewCalendar", groups: "viewGroups", group: "viewGroup",
    guide: "viewGuide", guidepage: "viewGuidePage", "groups-admin": "viewGroupsAdmin" };
  // Routes that need an area from the server's list (the server refuses the data anyway).
  const ROUTE_AREAS = { projects: "projects", project: "projects", updates: "updates", design: "design_requests", calendar: "calendar",
    groups: "community_groups", group: "community_groups", guide: "community_groups", guidepage: "community_groups",
    "groups-admin": "community_groups" };
  // Which tab is highlighted for each route (area screens are reached from Home).
  const ROUTE_TABS = { people: "me", design: "home", calendar: "home", project: "projects", groups: "home", group: "home",
    guide: "home", guidepage: "home", "groups-admin": "home" };

  function currentRoute() {
    const h = location.hash.replace(/^#\/?/, "").split("/")[0];
    if (h === "project" && !routeParam()) return "projects";
    if (h === "group" && !routeParam("group")) return "groups";
    if (h === "guide" && routeParam("guide")) return "guidepage";
    if (h === "guidepage") return "guide";
    return ROUTES[h] ? h : "home";
  }

  /** The {id} in #project/{id} (or #<kind>/{id}); "" if none or malformed. The hash survives sign-in, so links deep-link. */
  function routeParam(kind) {
    const parts = location.hash.replace(/^#\/?/, "").split("/");
    if (parts[0] !== (kind || "project") || !parts[1]) return "";
    try { return decodeURIComponent(parts[1]).slice(0, 100); } catch (e) { return ""; }
  }

  function setHash(name) {
    try { history.replaceState(null, "", "#" + name); } catch (e) { location.hash = "#" + name; }
  }

  function route() {
    if (!state.me) return;
    let name = currentRoute();
    if (name === "people" && !isElder()) { setHash("me"); name = "me"; } // route guard (server refuses too)
    if (ROUTE_AREAS[name] && !hasArea(ROUTE_AREAS[name])) { setHash("home"); name = "home"; }
    if (name === "groups-admin" && !isElder()) { setHash("groups"); name = "groups"; } // elders only (server too)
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
    else if (name === "projects") loadProjects();
    else if (name === "project") loadProject(routeParam());
    else if (name === "updates") loadUpdates();
    else if (name === "groups") loadGroups();
    else if (name === "group") loadGroup(routeParam("group"));
    else if (name === "guide") loadGuide();
    else if (name === "guidepage") loadGuidePage(routeParam("guide"));
    else if (name === "groups-admin") loadCgAdmin();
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
  const AREA_ROUTES = { projects: "#projects", design_requests: "#design", calendar: "#calendar", community_groups: "#groups" };
  const AREA_SUBS = { design_requests: "Requests and files", calendar: "What’s coming up", community_groups: "Groups, guests and guide" };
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
    renderWeekTasks(wk);

    const tp = h.topProject;
    $("weekProject").hidden = !tp;
    $("weekEmpty").hidden = !!tp;
    if (tp) {
      $("weekProject").href = "#project/" + encodeURIComponent(tp.id);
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
    $("areasHint").hidden = isElder() && tiles > 0;
    $("areasHintText").textContent = tiles
      ? "You see the areas for your teams. New areas show up here when an elder adds you to a team."
      : "No areas yet. Projects shows up here once someone adds you to a project, and team areas appear when an elder adds you to a team.";
    $("homeSkel").hidden = true;
    $("homeBody").hidden = false;
  }

  /** This week card: the caller's due/overdue tasks and subtasks (getHome thisWeek.tasks, max 5), each opening its project. */
  function renderWeekTasks(wk) {
    const box = $("weekTasks");
    box.textContent = "";
    const tasks = Array.isArray(wk.tasks) ? wk.tasks : [];
    const today = YMD_RE.test(String(wk.today || "")) ? wk.today : localYmd();
    tasks.forEach(function (t) {
      const a = el("a", "week-task");
      a.href = "#project/" + encodeURIComponent(t.projectId);
      const txt = el("span", "grow");
      txt.appendChild(el("span", "name", t.title));
      txt.appendChild(el("span", "sub", (t.parentTitle ? t.parentTitle + " · " : "") + t.projectTitle));
      a.appendChild(txt);
      const when = t.overdue ? "Overdue" : dayHeading(t.dueDate, today);
      a.appendChild(el("span", "week-due" + (t.overdue ? " late" : ""), when));
      box.appendChild(a);
    });
    const more = (Number(wk.dueThisWeek) || 0) - tasks.length;
    if (more > 0) {
      const m = el("a", "week-more", "+" + more + " more in Projects");
      m.href = "#projects";
      box.appendChild(m);
    }
    box.hidden = !tasks.length;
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
    $("peopleLink").hidden = !isElder();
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

  /* ---------------- People and roles (elders only) ---------------- */

  let editing = null; // person being edited in the sheet (null = adding)

  function leaveAdmin(res) {
    // The server no longer sees this person as an elder: drop the role locally and leave.
    if (state.me && Array.isArray(state.me.roles)) {
      state.me = Object.assign({}, state.me, { roles: state.me.roles.filter(function (r) { return r !== "elder"; }) });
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
    const isE = p.active && Array.isArray(p.roles) && p.roles.indexOf("elder") !== -1;
    const ini = el("span", "ini" + (isE ? " brand" : ""), initials(p.name));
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
      if (!isElder()) { state.people = null; location.hash = "#me"; return; }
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
      const editable = canEdit && !isSyncedEvent(e);
      const row = el(editable ? "button" : "div", "event");
      if (editable) {
        row.type = "button";
        row.addEventListener("click", function () { openEventSheet(e); });
      }
      const t = el("span", "ev-time");
      t.appendChild(el("b", "", dayHeading(e.date, today)));
      const mid = el("span", "grow");
      mid.appendChild(el("span", "name", e.title));
      mid.appendChild(el("span", "sub", fmtEventTime(e) + (e.location ? " · " + e.location : "")));
      if (isSyncedEvent(e)) mid.appendChild(pcBadge());
      row.appendChild(t);
      row.appendChild(mid);
      if (editable) row.appendChild(icon("chev", "chev"));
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

  /** Planning Center feed: synced events are read-only here (edited in Planning Center) and carry a small badge. */
  function isSyncedEvent(e) { return !!e && e.source === "planningcenter"; }
  function pcBadge() { return el("span", "ev-src", "Planning Center"); }

  function eventRow(e, canEdit) {
    const editable = canEdit && !isSyncedEvent(e);
    const row = el(editable ? "button" : "div", "event");
    if (editable) {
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
    if (isSyncedEvent(e)) mid.appendChild(pcBadge());
    row.appendChild(t);
    row.appendChild(mid);
    if (editable) row.appendChild(icon("chev", "chev"));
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
    if (isSyncedEvent(e)) return; // Planning Center events are edited in Planning Center (the server refuses too)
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

  /* ---------------- Projects (#projects, #project/{id}) — Step 3 ---------------- */

  const TASK_STATUS_LABEL = { open: "Open", waiting: "Waiting", done: "Done" };
  const statusPending = {};   // task id → status being saved (optimistic check toggles in flight)
  let taskEditing = null;     // task sheet: {mode: "new"|"newSub"|"edit", task, parent, statusOnly}
  let projectEditing = null;  // project sheet: project being edited (null = new)

  function projToday() {
    const t = (state.project && state.project.today) || (state.projects && state.projects.today) || "";
    return YMD_RE.test(String(t)) ? t : localYmd();
  }

  function isOverdue(t, today) { return t.status !== "done" && YMD_RE.test(String(t.dueDate || "")) && t.dueDate < today; }

  function dueText(t, today) {
    if (!YMD_RE.test(String(t.dueDate || ""))) return "";
    if (isOverdue(t, today)) return "Overdue · " + fmtDay(t.dueDate);
    if (t.dueDate === today) return "Due today";
    return "Due " + fmtDay(t.dueDate);
  }

  function personName(id, name, active) {
    if (state.me && id === state.me.id) return "You";
    return (name || "Unknown") + (active === false ? " (inactive)" : "");
  }

  function setBar(wrap, bar, progress, label) {
    const pct = Math.max(0, Math.min(1, Number(progress) || 0));
    wrap.setAttribute("aria-valuenow", String(Math.round(pct * 100)));
    wrap.setAttribute("aria-label", label);
    bar.style.transform = "scaleX(" + pct + ")";
  }

  /* ---- list ---- */

  async function loadProjects() {
    const seq = ++projSeq;
    if (state.projects) renderProjects();
    else {
      $("projSkel").hidden = false;
      $("projList").hidden = true;
      $("projSeg").hidden = true;
    }
    const res = await api("listProjects", { token: token() });
    if (seq !== projSeq) return;
    if (res.ok) {
      state.projects = res;
      if (!$("viewProjects").hidden) renderProjects();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.projects) showListError($("projSkel"), $("projList"), res, loadProjects);
    else toast(messageFor(res));
  }

  function renderProjects() {
    const d = state.projects || {};
    const all = Array.isArray(d.projects) ? d.projects : [];
    if (state.projFilter === "all" && !d.seesAll) state.projFilter = "mine";
    const f = state.projFilter;
    $("addProjectBtn").hidden = !d.canCreate;
    const seg = $("projSeg");
    Array.prototype.forEach.call(seg.querySelectorAll("button"), function (b) {
      b.hidden = b.dataset.v === "all" && !d.seesAll;        // All is for elders (spec Part 6)
      b.setAttribute("aria-pressed", b.dataset.v === f ? "true" : "false");
    });
    seg.hidden = false;
    const shown = all.filter(function (p) {
      if (f === "done") return p.status === "done";
      return p.status === "active" && (f === "all" || p.mine);
    });
    const list = $("projList");
    list.textContent = "";
    if (!shown.length) {
      let title;
      let text;
      if (!all.length) {
        title = "No projects yet";
        text = d.canCreate ? "Tap + to start one and break it into tasks." : "Projects you’re part of show up here.";
      } else if (f === "done") {
        title = "Nothing done yet";
        text = "Finished projects show up here.";
      } else if (f === "mine") {
        title = "Nothing of yours right now";
        text = d.seesAll ? "Projects you own or have tasks in show up here. See All for the rest." : "Projects you own or have tasks in show up here.";
      } else {
        title = "No active projects";
        text = d.canCreate ? "Tap + to start one." : "Active projects show up here.";
      }
      list.appendChild(emptyState("projects", title, text));
    }
    const today = YMD_RE.test(String(d.today || "")) ? d.today : localYmd();
    shown.forEach(function (p) { list.appendChild(projectCard(p, today)); });
    $("projSkel").hidden = true;
    list.hidden = false;
  }

  function projectCard(p, today) {
    const a = el("a", "proj");
    a.href = "#project/" + encodeURIComponent(p.id);
    const top = el("span", "proj-top");
    const txt = el("span", "grow");
    txt.appendChild(el("span", "proj-title", p.title));
    const bits = [];
    if (p.dueDate) bits.push("Due " + fmtDay(p.dueDate));
    bits.push(personName(p.ownerId, p.ownerName, p.ownerActive));
    txt.appendChild(el("span", "proj-sub", bits.join(" · ")));
    top.appendChild(txt);
    let pill = null;
    if (p.status === "done") pill = el("span", "pill ok", "Done");
    else if (p.dueDate && p.dueDate < today) pill = el("span", "pill amber", "Overdue");
    else if (p.dueDate && p.dueDate <= addDaysYmd(today, 7)) pill = el("span", "pill amber", "This week");
    if (pill) top.appendChild(pill);
    a.appendChild(top);
    const wrap = el("span", "bar light");
    wrap.setAttribute("role", "progressbar");
    wrap.setAttribute("aria-valuemin", "0");
    wrap.setAttribute("aria-valuemax", "100");
    const bar = el("i");
    wrap.appendChild(bar);
    setBar(wrap, bar, p.progress, "Progress: " + p.title);
    a.appendChild(wrap);
    const foot = el("span", "proj-foot");
    foot.appendChild(avatarStack(p.people));
    foot.appendChild(el("span", "proj-count", p.total ? p.done + " of " + p.total : "No tasks yet"));
    a.appendChild(foot);
    return a;
  }

  /** Overlapping initials: distinct {owner} ∪ {task/subtask assignees}, owner first (server order). */
  function avatarStack(people) {
    const list = Array.isArray(people) ? people : [];
    const box = el("span", "ava-stack");
    box.setAttribute("role", "img");
    box.setAttribute("aria-label", list.map(function (x) { return x.name; }).join(", ") || "No people yet");
    list.slice(0, 4).forEach(function (x, i) {
      box.appendChild(el("span", "ini xs" + (i % 2 === 0 ? " brand" : ""), initials(x.name)));
    });
    if (list.length > 4) box.appendChild(el("span", "ini xs", "+" + (list.length - 4)));
    return box;
  }

  $("projSeg").addEventListener("click", function (ev) {
    const b = ev.target.closest("button[data-v]");
    if (!b) return;
    state.projFilter = b.dataset.v;
    renderProjects();
  });

  /** Keeps the cached list in step with a project returned by a write (archived projects leave the list). */
  function upsertProjectCard(p) {
    if (!state.projects || !p) return;
    const list = (Array.isArray(state.projects.projects) ? state.projects.projects : []).filter(function (x) { return x.id !== p.id; });
    if (p.status !== "archived") list.push(p);
    list.sort(function (a, b) {
      if (a.dueDate !== b.dueDate) return !a.dueDate ? 1 : !b.dueDate ? -1 : a.dueDate < b.dueDate ? -1 : 1;
      return String(a.updatedAt) < String(b.updatedAt) ? 1 : -1;
    });
    state.projects.projects = list;
  }

  /** After any project/task write: Home's This week and counts are stale. */
  function projectChanged() { state.homeAt = 0; }

  /* ---- detail ---- */

  async function loadProject(id) {
    const seq = ++projDetailSeq;
    $("projDetailMsg").hidden = true;
    if (!id) { location.hash = "#projects"; return; }
    const have = !!(state.project && state.project.project && state.project.project.id === id);
    if (have) renderProject();
    else {
      state.project = null;
      state.expanded = {};
      const card = state.projects && Array.isArray(state.projects.projects)
        ? state.projects.projects.filter(function (x) { return x.id === id; })[0] : null;
      $("projTitle").textContent = card ? card.title : "Project";
      $("projDetailSkel").hidden = false;
      $("projDetail").hidden = true;
    }
    const res = await api("getProject", { token: token(), id: id });
    if (seq !== projDetailSeq) return;
    if (res.ok && res.project) {
      state.project = res;
      reapplyPending();
      upsertProjectCard(res.project);
      if (!$("viewProject").hidden && routeParam() === id) renderProject();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "not-found" || res.error === "forbidden" || res.error === "validation-error") {
      // Deleted, archived, or no longer shared with this person: say so, and drop it from the cached list.
      if (state.projects && Array.isArray(state.projects.projects)) {
        state.projects.projects = state.projects.projects.filter(function (x) { return x.id !== id; });
      }
      state.project = null;
      showProjectMsg("This project isn’t available", messageFor(res), null);
      return;
    }
    if (have) toast(messageFor(res));
    else showProjectMsg("Couldn’t load this project", messageFor(res), function () { loadProject(id); });
  }

  function showProjectMsg(title, text, retry) {
    $("projTitle").textContent = "Project";
    $("projDetailSkel").hidden = true;
    $("projDetail").hidden = true;
    const box = $("projDetailMsg");
    box.textContent = "";
    const e = emptyState("projects", title, text);
    if (retry) {
      const b = el("button", "btn sage sm", "Try again");
      b.type = "button";
      b.addEventListener("click", retry);
      e.appendChild(b);
    } else {
      const a = el("a", "btn sage sm", "Back to Projects");
      a.href = "#projects";
      e.appendChild(a);
    }
    box.appendChild(e);
    box.hidden = false;
  }

  function renderProject() {
    const d = state.project;
    if (!d || !d.project) return;
    const p = d.project;
    const today = projToday();
    const archived = p.status === "archived";
    $("projTitle").textContent = p.title;
    let eb = "Project";
    if (p.status === "done") eb += " · done";
    else if (archived) eb += " · archived";
    if (p.dueDate) eb += " · due " + fmtDay(p.dueDate);
    $("phEyebrow").textContent = eb;
    $("phTitle").textContent = p.title;
    const people = Array.isArray(p.people) ? p.people.length : 0;
    const mine = !!(state.me && p.ownerId === state.me.id);
    $("phSub").textContent = (mine ? "You own this" : "Owner " + personName(p.ownerId, p.ownerName, p.ownerActive)) +
      " · " + plural(people, "person", "people");
    $("phNotes").textContent = p.notes || "";
    $("phNotes").hidden = !p.notes;
    setBar($("phBarWrap"), $("phBar"), p.progress, "Progress: " + p.title);
    $("phCount").textContent = p.total ? p.done + " of " + p.total + " tasks done" : "No tasks yet";
    $("phEdit").hidden = !p.canEdit;
    $("phArchived").hidden = !archived;
    $("addTaskBtn").hidden = !p.canEdit || archived;
    const list = $("taskList");
    list.textContent = "";
    const tasks = Array.isArray(d.tasks) ? d.tasks : [];
    if (!tasks.length) {
      list.appendChild(emptyState("projects", "No tasks yet",
        p.canEdit && !archived ? "Tap Add task to break this project into steps." : "Tasks show up here once they’re added."));
    }
    tasks.forEach(function (t) { list.appendChild(taskCard(t, p, today, archived)); });
    $("projDetailSkel").hidden = true;
    $("projDetailMsg").hidden = true;
    $("projDetail").hidden = false;
  }

  function taskCard(t, p, today, frozen) {
    const open = !!state.expanded[t.id];
    const card = el("div", "task" + (t.status === "done" ? " done" : "") + (open ? " open" : ""));
    const row = el("div", "task-row");
    row.appendChild(checkBtn(t, frozen, false));
    const main = el("button", "task-main");
    main.type = "button";
    main.setAttribute("aria-expanded", open ? "true" : "false");
    main.appendChild(el("span", "task-title", t.title));
    const bits = [];
    const due = dueText(t, today);
    if (due) bits.push(due);
    if (t.totalSubtasks) bits.push(t.doneSubtasks + " of " + t.totalSubtasks);
    if (!open && t.assigneeId) bits.push(personName(t.assigneeId, t.assigneeName, t.assigneeActive));
    if (bits.length) main.appendChild(el("span", "task-sub" + (isOverdue(t, today) ? " late" : ""), bits.join(" · ")));
    main.addEventListener("click", function () {
      state.expanded[t.id] = !open;
      renderProject();
      const esc = window.CSS && CSS.escape ? CSS.escape(t.id) : String(t.id).replace(/["\\]/g, "");
      const again = $("taskList").querySelector('[data-task="' + esc + '"] .task-main');
      if (again) again.focus();
    });
    row.appendChild(main);
    if (t.status === "waiting") row.appendChild(el("span", "pill amber", "Waiting"));
    else if (t.assigneeId) {
      const ini = el("span", "ini xs", initials(t.assigneeName));
      ini.setAttribute("aria-hidden", "true");
      row.appendChild(ini);
    }
    card.dataset.task = t.id;
    card.appendChild(row);
    if (open) card.appendChild(taskBody(t, today, frozen));
    return card;
  }

  function taskBody(t, today, frozen) {
    const body = el("div", "task-body");
    const subs = Array.isArray(t.subtasks) ? t.subtasks : [];
    if (subs.length) {
      const box = el("div", "subs");
      subs.forEach(function (s) { box.appendChild(subtaskRow(s, t, today, frozen)); });
      body.appendChild(box);
    }
    if (t.notes) body.appendChild(el("p", "task-notes", t.notes));
    const chips = el("div", "task-chips");
    if (t.assigneeId) {
      const chip = el("span", "chip");
      const ini = el("span", "ini brand", initials(t.assigneeName));
      ini.setAttribute("aria-hidden", "true");
      chip.appendChild(ini);
      chip.appendChild(el("span", "ellip", personName(t.assigneeId, t.assigneeName, t.assigneeActive)));
      chips.appendChild(chip);
    } else {
      chips.appendChild(el("span", "chip none", "Not assigned"));
    }
    if (t.status === "waiting") chips.appendChild(el("span", "pill amber", "Waiting"));
    body.appendChild(chips);
    const acts = el("div", "req-actions");
    acts.appendChild(actionBtn("btn ghost sm", t.canEdit && !frozen ? "Edit task" : "Details", function () {
      openTaskSheet({ mode: "edit", task: t });
    }));
    if (t.canAddSubtask && !frozen) {
      acts.appendChild(actionBtn("btn sage sm", "Add subtask", function () { openTaskSheet({ mode: "newSub", parent: t }); }));
    }
    body.appendChild(acts);
    return body;
  }

  function subtaskRow(s, parent, today, frozen) {
    const row = el("div", "sub-row" + (s.status === "done" ? " done" : ""));
    row.appendChild(checkBtn(s, frozen, true));
    const b = el("button", "sub-main");
    b.type = "button";
    b.appendChild(el("span", "sub-title", s.title));
    const bits = [];
    const due = dueText(s, today);
    if (due) bits.push(due);
    if (s.assigneeId) bits.push(personName(s.assigneeId, s.assigneeName, s.assigneeActive));
    if (s.status === "waiting") bits.push("Waiting");
    if (bits.length) b.appendChild(el("span", "task-sub" + (isOverdue(s, today) ? " late" : ""), bits.join(" · ")));
    b.addEventListener("click", function () { openTaskSheet({ mode: "edit", task: s, parent: parent }); });
    row.appendChild(b);
    return row;
  }

  /** Round check. Tappable for the assignee, owner and elders (canStatus); otherwise shown but inert. */
  function checkBtn(t, frozen, small) {
    const done = t.status === "done";
    const b = el("button", "tcheck" + (small ? " sm" : "") + (done ? " on" : ""));
    b.type = "button";
    const dot = el("span", "tdot");
    dot.appendChild(icon("check"));
    b.appendChild(dot);
    if (!t.canStatus || frozen) {
      b.disabled = true;
      b.setAttribute("aria-label", t.title + (done ? ": done" : ": not done"));
      return b;
    }
    b.setAttribute("aria-pressed", done ? "true" : "false");
    b.setAttribute("aria-label", "Done: " + t.title);
    if (statusPending[t.id]) b.classList.add("pending");
    b.addEventListener("click", function () { toggleTask(t); });
    return b;
  }

  function findTask(id) {
    const tasks = state.project && Array.isArray(state.project.tasks) ? state.project.tasks : [];
    for (let i = 0; i < tasks.length; i++) {
      if (tasks[i].id === id) return tasks[i];
      const subs = Array.isArray(tasks[i].subtasks) ? tasks[i].subtasks : [];
      for (let j = 0; j < subs.length; j++) if (subs[j].id === id) return subs[j];
    }
    return null;
  }

  /** Recomputes progress and subtask counters locally (same rules as the server) after an optimistic change. */
  function recount() {
    const d = state.project;
    if (!d || !d.project) return;
    const tasks = Array.isArray(d.tasks) ? d.tasks : [];
    tasks.forEach(function (t) {
      const subs = Array.isArray(t.subtasks) ? t.subtasks : [];
      t.totalSubtasks = subs.length;
      t.doneSubtasks = subs.filter(function (s) { return s.status === "done"; }).length;
    });
    const done = tasks.filter(function (t) { return t.status === "done"; }).length;
    d.project.done = done;
    d.project.total = tasks.length;
    d.project.progress = tasks.length ? done / tasks.length : 0;
  }

  /** Re-applies optimistic statuses still in flight on top of a fresh server copy. */
  function reapplyPending() {
    Object.keys(statusPending).forEach(function (id) {
      const t = findTask(id);
      if (t) t.status = statusPending[id];
    });
    recount();
  }

  /** Puts a write's {project, tasks} into the open project (keeps directory/today from getProject). */
  function applyProjectResult(res) {
    if (state.project && state.project.project && res.project && state.project.project.id === res.project.id) {
      state.project.project = res.project;
      state.project.tasks = Array.isArray(res.tasks) ? res.tasks : [];
      reapplyPending();
    }
    upsertProjectCard(res.project);
    projectChanged();
  }

  // Optimistic check: flip now, save in the background, revert + toast if the server says no (spec Part 6).
  async function toggleTask(t) {
    if (statusPending[t.id] || !state.project) return;
    const pid = state.project.project.id;
    const was = t.status;
    const want = was === "done" ? "open" : "done";
    statusPending[t.id] = want;
    t.status = want;
    recount();
    renderProject();
    const res = await api("updateTaskStatus", { token: token(), id: t.id, status: want });
    delete statusPending[t.id];
    const here = !!(state.project && state.project.project.id === pid);
    if (res.ok && res.project) {
      applyProjectResult(res);
      if (here && !$("viewProject").hidden) renderProject();
      return;
    }
    if (here) {
      const cur = findTask(t.id);
      if (cur) cur.status = was;
      recount();
      if (!$("viewProject").hidden) renderProject();
    }
    if (handleSignedOut(res)) return;
    toast(messageFor(res));
    if (here && (res.error === "not-found" || res.error === "forbidden")) loadProject(pid);
  }

  $("phEdit").addEventListener("click", function () {
    if (state.project && state.project.project) openProjectSheet(state.project.project);
  });
  $("addTaskBtn").addEventListener("click", function () { openTaskSheet({ mode: "new" }); });
  $("addProjectBtn").addEventListener("click", function () { openProjectSheet(null); });

  /* ---- task sheet: add / edit task or subtask; status-only for non-editor assignees ---- */

  function openTaskSheet(o) {
    const d = state.project;
    if (!d || !d.project) return;
    const p = d.project;
    const me = state.me || {};
    const t = o.mode === "edit" ? o.task : null;
    const parent = o.parent || (t && t.parentId ? findTask(t.parentId) : null);
    const frozen = p.status === "archived";
    // Owner/elders edit everything; a non-editor may only add subtasks under their own task (self or unassigned)
    // and change the status of tasks assigned to them (spec Part 4). The server enforces the same rules.
    const full = !frozen && (t ? !!t.canEdit : o.mode === "new" ? !!p.canEdit : !!(parent && parent.canAddSubtask));
    const statusOnly = !full && !!t && !!t.canStatus && !frozen;
    const selfOnly = !t && o.mode === "newSub" && !p.canEdit;
    taskEditing = { mode: o.mode, task: t, parent: parent, statusOnly: statusOnly };

    const sub = t ? !!t.parentId : o.mode === "newSub";
    $("taskSheetTitle").textContent = t ? (full ? (sub ? "Edit subtask" : "Edit task") : (sub ? "Subtask" : "Task"))
      : (sub ? "New subtask" : "New task");
    $("tkContext").textContent = parent ? "Subtask of “" + parent.title + "” · " + p.title : p.title;

    $("tkReadonly").hidden = full || !t;
    if (!full && t) {
      $("tkReadTitle").textContent = t.title;
      const meta = [t.assigneeId ? personName(t.assigneeId, t.assigneeName, t.assigneeActive) : "Not assigned"];
      const due = dueText(t, projToday());
      if (due) meta.push(due);
      meta.push(TASK_STATUS_LABEL[t.status] || t.status);
      $("tkReadMeta").textContent = meta.join(" · ");
      $("tkReadNotes").textContent = t.notes || "";
      $("tkReadNotes").hidden = !t.notes;
    }
    $("taskForm").hidden = !full && !statusOnly;
    $("tkFull").hidden = !full;
    $("tkNotesField").hidden = !full;
    if (full) {
      $("tkTitle").value = t ? t.title : "";
      $("tkDue").value = t && t.dueDate ? t.dueDate : "";
      $("tkNotes").value = t ? (t.notes || "") : "";
      fillTaskAssignees(t ? t.assigneeId : (selfOnly ? me.id : ""), t ? t.assigneeName : "", selfOnly);
      $("tkAssigneeHint").textContent = selfOnly
        ? "You can give subtasks to yourself or leave them unassigned."
        : "They get an email about it, unless they’ve turned assignment emails off.";
    }
    $("tkStatus").value = t ? t.status : "open";
    $("tkSave").querySelector(".btn-label").textContent = t ? (statusOnly ? "Update status" : "Save changes")
      : (sub ? "Add subtask" : "Add task");
    $("tkSubWrap").hidden = !(t && !t.parentId && t.canAddSubtask && !frozen);
    $("tkDeleteWrap").hidden = !(t && t.canEdit && !frozen);
    $("tkDelete").querySelector(".btn-label").textContent = sub ? "Delete subtask" : "Delete task";
    setError($("tkErr"), "");
    openSheet($("taskSheet"), full && !t ? $("tkTitle") : $("taskSheet"));
  }

  /** Assignee picker from getProject's directory (active {id, name} only). selfOnly: "Not assigned" + you. */
  function fillTaskAssignees(selected, selectedName, selfOnly) {
    const sel = $("tkAssignee");
    sel.textContent = "";
    const me = state.me || {};
    const none = el("option", "", "Not assigned");
    none.value = "";
    sel.appendChild(none);
    let people = state.project && Array.isArray(state.project.directory) ? state.project.directory.slice() : [];
    if (selfOnly) people = [{ id: me.id, name: me.name || "Me" }];
    people.forEach(function (x) {
      const o = el("option", "", x.name + (x.id === me.id ? " (you)" : ""));
      o.value = x.id;
      sel.appendChild(o);
    });
    // An inactive current assignee isn't in the directory; keep them selectable so an edit doesn't silently unassign.
    if (selected && !people.some(function (x) { return x.id === selected; })) {
      const o = el("option", "", (selectedName || "Unknown") + " (inactive)");
      o.value = selected;
      sel.appendChild(o);
    }
    sel.value = selected || "";
  }

  $("tkAddSub").addEventListener("click", function () {
    const te = taskEditing;
    if (!te || !te.task) return;
    const parent = te.task;
    closeSheet($("taskSheet"));
    openTaskSheet({ mode: "newSub", parent: parent });
  });

  function taskSavedMessage(te, res) {
    const base = te.statusOnly ? "Status updated." : te.task ? "Saved." : te.parent ? "Subtask added." : "Task added.";
    const who = res.task && res.task.assigneeName ? firstName(res.task.assigneeName) : "them";
    const extra = {
      sent: " We emailed " + who + " about it.",
      off: " " + who + " has assignment emails turned off, so let them know.",
      paused: " Assignment emails are paused for today (daily email limit), so let " + who + " know.",
      failed: " The assignment email didn’t send, so let " + who + " know."
    }[res.email] || "";
    return base + extra;
  }

  $("taskForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const te = taskEditing;
    const d = state.project;
    if (!te || !d || !d.project) return;
    const pid = d.project.id;
    const btn = $("tkSave");
    let res;
    if (te.statusOnly) {
      setBusy(btn, true);
      setError($("tkErr"), "");
      res = await api("updateTaskStatus", { token: token(), id: te.task.id, status: $("tkStatus").value });
    } else {
      const title = $("tkTitle").value.replace(/\s+/g, " ").trim();
      if (!title) { setError($("tkErr"), "Please give the task a title."); $("tkTitle").focus(); return; }
      const due = $("tkDue").value.trim();
      if (due && !YMD_RE.test(due)) { setError($("tkErr"), "Pick a due date, or leave it blank."); $("tkDue").focus(); return; }
      const payload = { token: token(), title: title, notes: $("tkNotes").value, assigneeId: $("tkAssignee").value,
        dueDate: due, status: $("tkStatus").value };
      if (te.task) payload.id = te.task.id;
      else {
        payload.projectId = pid;
        if (te.parent) payload.parentId = te.parent.id;
      }
      setBusy(btn, true);
      setError($("tkErr"), "");
      res = await api("saveTask", payload);
    }
    setBusy(btn, false);
    if (res.ok && res.project) {
      applyProjectResult(res);
      if (te.parent && !te.task) state.expanded[te.parent.id] = true; // show the new subtask
      closeAllSheets();
      if (!$("viewProject").hidden) renderProject();
      toast(taskSavedMessage(te, res));
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "not-found" || res.error === "forbidden") {
      closeAllSheets();
      toast(messageFor(res));
      loadProject(pid);
      return;
    }
    setError($("tkErr"), messageFor(res));
    const f = { title: "tkTitle", dueDate: "tkDue", assigneeId: "tkAssignee", status: "tkStatus", notes: "tkNotes" }[res.field];
    if (f && !$(f).closest("[hidden]")) $(f).focus();
  });

  $("tkDelete").addEventListener("click", function () {
    const te = taskEditing;
    if (!te || !te.task || !state.project) return;
    const t = te.task;
    const pid = state.project.project.id;
    const n = Array.isArray(t.subtasks) ? t.subtasks.length : 0;
    openConfirm({
      title: t.parentId ? "Delete this subtask?" : "Delete this task?",
      text: "“" + t.title + "”" + (n ? " and its " + plural(n, "subtask", "subtasks") + " disappear" : " disappears") +
        " for everyone, and progress is recounted without " + (n ? "them" : "it") + ".",
      okLabel: t.parentId ? "Delete subtask" : "Delete task",
      run: async function () {
        const res = await api("deleteTask", { token: token(), id: t.id });
        if (res.ok && res.project) {
          applyProjectResult(res);
          closeAllSheets();
          if (!$("viewProject").hidden) renderProject();
          toast(t.parentId ? "Subtask deleted." : "Task deleted.");
          return null;
        }
        if (handleSignedOut(res)) return null;
        if (res.error === "not-found") { closeAllSheets(); toast(messageFor(res)); loadProject(pid); return null; }
        return messageFor(res);
      }
    });
  });

  /* ---- project sheet: new (elders) / edit (owner, elders) ---- */

  async function openProjectSheet(p) {
    projectEditing = p || null;
    $("projectSheetTitle").textContent = p ? "Edit project" : "New project";
    $("pjTitle").value = p ? p.title : "";
    $("pjDue").value = p && p.dueDate ? p.dueDate : "";
    $("pjNotes").value = p ? (p.notes || "") : "";
    $("pjStatusField").hidden = !p;
    $("pjStatus").value = p ? p.status : "active";
    $("pjSave").querySelector(".btn-label").textContent = p ? "Save changes" : "Create project";
    setError($("pjErr"), "");
    const dir = p ? (state.project && state.project.directory) : state.directory;
    fillOwners(Array.isArray(dir) ? dir : [], p ? p.ownerId : (state.me && state.me.id), p ? p.ownerName : "");
    openSheet($("projectSheet"), p ? $("projectSheet") : $("pjTitle"));
    if (!p && !state.directory) {
      // The owner picker needs the directory; a new project has no getProject yet.
      const res = await api("listDirectory", { token: token() });
      if (res.ok && Array.isArray(res.people)) {
        state.directory = res.people;
        if (!$("projectSheet").hidden && !projectEditing) fillOwners(res.people, $("pjOwner").value, "");
      } else {
        handleSignedOut(res);
      }
    }
  }

  function fillOwners(people, selected, selectedName) {
    const sel = $("pjOwner");
    sel.textContent = "";
    const me = state.me || {};
    const list = people.slice();
    if (me.id && !list.some(function (x) { return x.id === me.id; })) list.unshift({ id: me.id, name: me.name || "Me" });
    list.forEach(function (x) {
      const o = el("option", "", x.name + (x.id === me.id ? " (you)" : ""));
      o.value = x.id;
      sel.appendChild(o);
    });
    if (selected && !list.some(function (x) { return x.id === selected; })) {
      const o = el("option", "", (selectedName || "Unknown") + " (inactive)");
      o.value = selected;
      sel.appendChild(o);
    }
    sel.value = selected || me.id || "";
  }

  $("projectForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const title = $("pjTitle").value.replace(/\s+/g, " ").trim();
    if (!title) { setError($("pjErr"), "Please give the project a title."); $("pjTitle").focus(); return; }
    const due = $("pjDue").value.trim();
    if (due && !YMD_RE.test(due)) { setError($("pjErr"), "Pick a due date, or leave it blank."); $("pjDue").focus(); return; }
    const was = projectEditing;
    const payload = { token: token(), title: title, notes: $("pjNotes").value, dueDate: due, ownerId: $("pjOwner").value };
    if (was) { payload.id = was.id; payload.status = $("pjStatus").value; }
    const btn = $("pjSave");
    setBusy(btn, true);
    setError($("pjErr"), "");
    const res = await api("saveProject", payload);
    setBusy(btn, false);
    if (res.ok && res.project) {
      closeAllSheets();
      if (was) {
        applyProjectResult(res);
        if (!$("viewProject").hidden) renderProject();
        toast(res.project.status === "archived" ? "Project archived. It’s hidden from lists and Updates now." : "Saved.");
      } else {
        upsertProjectCard(res.project);
        projectChanged();
        state.project = { ok: true, project: res.project, tasks: Array.isArray(res.tasks) ? res.tasks : [],
          directory: state.directory || [], today: projToday() };
        state.expanded = {};
        location.hash = "#project/" + encodeURIComponent(res.project.id);
        toast("Project created. Add its first task.");
      }
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "not-found" || (res.error === "forbidden" && was)) {
      closeAllSheets();
      toast(messageFor(res));
      if (was) loadProject(was.id);
      return;
    }
    setError($("pjErr"), messageFor(res));
    const f = { title: "pjTitle", dueDate: "pjDue", ownerId: "pjOwner", status: "pjStatus", notes: "pjNotes" }[res.field];
    if (f) $(f).focus();
  });

  /* ---------------- Updates (#updates) — Step 3 ---------------- */

  async function loadUpdates() {
    const seq = ++updSeq;
    if (state.updates) renderUpdates();
    else {
      $("updSkel").hidden = false;
      $("updList").hidden = true;
    }
    const res = await api("getUpdates", { token: token() });
    if (seq !== updSeq) return;
    if (res.ok) {
      state.updates = res;
      if (!$("viewUpdates").hidden) renderUpdates();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.updates) showListError($("updSkel"), $("updList"), res, loadUpdates);
    else toast(messageFor(res));
  }

  function localDayOf(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  }

  function fmtClock(iso) {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }

  function renderUpdates() {
    const list = $("updList");
    list.textContent = "";
    const items = state.updates && Array.isArray(state.updates.updates) ? state.updates.updates : [];
    if (!items.length) {
      list.appendChild(emptyState("updates", "No updates yet",
        "When someone adds, assigns or finishes a task in one of your projects, it shows up here."));
    }
    // Grouped by the phone's calendar day: Today, Yesterday, then dates.
    const today = localYmd();
    let card = null;
    let day = null;
    items.forEach(function (u) {
      const d = localDayOf(u.at);
      if (d !== day || !card) {
        day = d;
        list.appendChild(el("p", "label", d ? dayHeading(d, today) : "Earlier"));
        card = el("div", "card list-card");
        list.appendChild(card);
      }
      card.appendChild(updateRow(u));
    });
    $("updSkel").hidden = true;
    list.hidden = false;
  }

  /** "Sample Elder assigned Print programs to you" (actor in bold). Text only; names and titles via textContent. */
  function updateRow(u) {
    const me = state.me || {};
    const a = el("a", "upd");
    a.href = "#project/" + encodeURIComponent(u.projectId);
    const ini = el("span", "ini" + (u.actorId === me.id ? " brand" : ""), initials(u.actorName));
    ini.setAttribute("aria-hidden", "true");
    a.appendChild(ini);
    const txt = el("span", "grow");
    const line = el("span", "upd-text");
    line.appendChild(el("b", "", u.actorId === me.id ? "You" : u.actorName));
    line.appendChild(document.createTextNode(" " + updateVerb(u, me)));
    txt.appendChild(line);
    txt.appendChild(el("span", "sub", u.projectTitle + " · " + fmtClock(u.at)));
    a.appendChild(txt);
    if (u.action === "task.status" && u.status === "done") a.appendChild(el("span", "pill ok sm", "Done"));
    else if (u.status === "waiting") a.appendChild(el("span", "pill amber sm", "Waiting"));
    return a;
  }

  function updateVerb(u, me) {
    const who = u.personId === me.id ? "you" : (u.personName || "someone");
    const what = (u.subtask ? "subtask " : "") + "“" + u.title + "”";
    switch (u.action) {
      case "project.add":
        return "started the project" + (u.ownerChanged ? " for " + who : "");
      case "project.update":
        if (u.status === "done") return "marked the project done";
        if (u.status === "archived") return "archived the project";
        if (u.status === "active") return "reopened the project";
        if (u.ownerChanged) return "made " + who + " the project owner";
        return "updated the project";
      case "task.add":
        return "added " + what + (u.assigned ? " for " + who : "");
      case "task.update":
        if (u.assigned) return "assigned " + what + " to " + who;
        if (u.unassigned) return "unassigned " + what;
        if (u.status === "done") return "completed " + what;
        if (u.status) return "set " + what + " to " + (TASK_STATUS_LABEL[u.status] || u.status).toLowerCase();
        return "edited " + what;
      case "task.status":
        if (u.status === "done") return "completed " + what;
        if (u.status === "waiting") return "set " + what + " to waiting";
        return "reopened " + what;
      case "task.delete":
        return "deleted " + what;
      default:
        return "changed " + what;
    }
  }

  /* ---------------- Part 2: Community Groups (#groups, #group/{id}, #guide, #guide/{id}, #groups-admin) ---------------- */
  // Every value from the server is drawn with textContent / createElement (never innerHTML), including guide pages,
  // which go through the small safe Markdown subset in cgMarkdown(). "My group" comes only from the server's
  // explicit membership flags (group.mine); an elder browsing another group sees "Admin view" and the group's name.

  const CG_ROLE_LABELS = { leader: "Leader", support: "Support", connector: "Connector", member: "Member" };
  const CG_STATUS = {
    committed: { label: "Committed", cls: "pill ok" },
    reached: { label: "Reached out", cls: "pill amber" },
    notnow: { label: "Not now", cls: "pill" }
  };
  const CG_GUEST_STATUS = {
    new: { label: "New", cls: "pill amber" },
    reached: { label: "Reached out", cls: "pill" },
    came: { label: "Came to group", cls: "pill ok" }
  };
  const HTTPS_RE = /^https:\/\/[^\s<>"'`]+$/i;
  const MAILTO_RE = /^[^\s@?&#<>"']+@[^\s@?&#<>"']+\.[^\s@?&#<>"']+$/;
  let cgPickSeq = 0;
  let cgGroupEditing = null;   // group in cgGroupSheet (null = new)
  let cgMemberEditing = null;  // assignment in cgMemberSheet (null = new)
  let cgGuestEditing = null;   // guest in cgGuestSheet (null = new)
  let cgGuestGroupId = "";     // group a new guest is logged for (from the group screen)
  let cgGuideEditing = null;   // guide item in cgGuideSheet (null = new)
  let cgGuideKind = "page";

  function cgWhere(g) { return [g.meets, g.area].filter(Boolean).join(" · "); }

  function cgCountLine(c) {
    c = c || {};
    const parts = [];
    if (c.committed) parts.push(c.committed + " committed");
    if (c.reached) parts.push(c.reached + " reached out");
    if (c.notnow) parts.push(c.notnow + " not now");
    if (c.newGuests) parts.push(plural(c.newGuests, "new guest", "new guests"));
    return parts.length ? parts.join(" · ") : "No one added yet";
  }

  function cgRoleLine(role) { return role && role !== "member" ? " · " + (CG_ROLE_LABELS[role] || "") : ""; }

  function cgLeaders(g) {
    const names = (g.team || []).filter(function (m) { return m.teamRole === "leader"; }).map(function (m) { return m.name; });
    return names.length ? "Led by " + names.join(" & ") : "No leader assigned yet";
  }

  function cgHint(text, warn) {
    const box = el("div", "hintcard" + (warn ? " warn" : ""));
    box.appendChild(icon(warn ? "warn" : "info"));
    box.appendChild(el("span", "", text));
    return box;
  }

  function cgLiveGroups() {
    const src = state.cgAdmin && Array.isArray(state.cgAdmin.groups) ? state.cgAdmin.groups
      : state.cg && Array.isArray(state.cg.groups) ? state.cg.groups : [];
    return src.filter(function (g) { return !g.archived; });
  }

  /* ---- overview (#groups) ---- */

  async function loadGroups() {
    const seq = ++cgSeq;
    if (state.cg) renderGroups();
    else {
      $("cgOvSkel").hidden = false;
      $("cgOvBody").hidden = true;
      $("cgAdminLink").hidden = !isElder();
    }
    const res = await api("cgOverview", { token: token() });
    if (seq !== cgSeq) return;
    if (res.ok) {
      state.cg = res;
      if (!$("viewGroups").hidden) renderGroups();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.cg) showListError($("cgOvSkel"), $("cgOvBody"), res, loadGroups);
    else toast(messageFor(res));
  }

  function renderGroups() {
    const d = state.cg || {};
    const body = $("cgOvBody");
    body.textContent = "";
    $("cgAdminLink").hidden = !d.isAdmin;
    const mine = Array.isArray(d.myGroups) ? d.myGroups : [];
    mine.forEach(function (g) { body.appendChild(cgMyCard(g)); });
    if (!mine.length) {
      body.appendChild(cgHint(d.isAdmin
        ? "You’re not in a group, so there’s no My group. As an elder you can open every group below (admin view)."
        : "You haven’t been assigned to a group yet. An elder can assign you in Groups admin.", false));
    }

    const guide = el("a", "card linkrow");
    guide.href = "#guide";
    const tile = el("span", "tile sm");
    tile.appendChild(icon("info"));
    guide.appendChild(tile);
    const gt = el("span", "grow");
    gt.appendChild(el("span", "name", "Guide"));
    gt.appendChild(el("span", "sub", d.guidePages ? plural(d.guidePages, "page", "pages") + " and materials" : "Materials and how-tos"));
    guide.appendChild(gt);
    guide.appendChild(icon("chev", "chev"));
    body.appendChild(guide);

    const f = d.featured;
    if (f && HTTPS_RE.test(String(f.url || ""))) {
      const card = el("div", "card cg-featured");
      card.appendChild(el("p", "eyebrow accent", "Featured"));
      const a = el("a", "linkchip");
      a.href = f.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.appendChild(icon("link"));
      a.appendChild(el("span", "ellip", f.title));
      card.appendChild(a);
      if (f.note) card.appendChild(el("p", "small muted", f.note));
      body.appendChild(card);
    }

    if (d.isAdmin) {
      body.appendChild(el("p", "label", "All groups"));
      const list = el("div", "stack-sm");
      const groups = Array.isArray(d.groups) ? d.groups : [];
      if (!groups.length) list.appendChild(emptyState("community_groups", "No groups yet", "Tap Admin, then + to add the first group."));
      groups.forEach(function (g) { list.appendChild(cgGroupCard(g)); });
      body.appendChild(list);
    }
    $("cgOvSkel").hidden = true;
    body.hidden = false;
  }

  /** Dark card for a group the caller belongs to (explicit membership only). */
  function cgMyCard(g) {
    const a = el("a", "card brand cg-mine");
    a.href = "#group/" + encodeURIComponent(g.id);
    const top = el("div", "row between ph-top");
    top.appendChild(el("p", "eyebrow", "My group" + cgRoleLine(g.myTeamRole)));
    top.appendChild(icon("chev", "chev"));
    a.appendChild(top);
    a.appendChild(el("h2", "", g.name));
    a.appendChild(el("p", "ph-sub", cgWhere(g) || "No meeting details yet"));
    a.appendChild(el("p", "week-sub", cgCountLine(g.counts)));
    return a;
  }

  function cgGroupCard(g) {
    const a = el("a", "proj");
    a.href = "#group/" + encodeURIComponent(g.id);
    const top = el("div", "proj-top");
    const t = el("span", "grow");
    t.appendChild(el("span", "proj-title", g.name));
    t.appendChild(el("span", "proj-sub", cgWhere(g) || "No meeting details yet"));
    top.appendChild(t);
    if (g.mine) top.appendChild(el("span", "pill ok sm", "My group"));
    a.appendChild(top);
    const foot = el("div", "proj-foot");
    foot.appendChild(el("span", "proj-sub ellip", cgLeaders(g)));
    foot.appendChild(el("span", "proj-count", cgCountLine(g.counts)));
    a.appendChild(foot);
    return a;
  }

  /* ---- one group (#group/{id}) ---- */

  async function loadGroup(id) {
    const seq = ++cgSeq;
    const cur = state.cgGroup && state.cgGroup.group && state.cgGroup.group.id === id ? state.cgGroup : null;
    $("cgGrMsg").hidden = true;
    if (cur) renderGroup();
    else {
      state.cgGroup = null;
      state.cgFilter = "people";
      $("cgGrTitle").textContent = "Group";
      $("cgGrSkel").hidden = false;
      $("cgGrBody").hidden = true;
    }
    if (!id) { cgGroupMsg({ error: "not-found", message: "That group was not found." }); return; }
    const res = await api("cgGetGroup", { token: token(), groupId: id });
    if (seq !== cgSeq) return;
    if (res.ok) {
      state.cgGroup = res;
      if (!$("viewGroup").hidden) renderGroup();
      return;
    }
    if (handleSignedOut(res)) return;
    if (cur && res.error !== "not-found" && res.error !== "forbidden") { toast(messageFor(res)); return; }
    state.cgGroup = null;
    cgGroupMsg(res);
  }

  function cgGroupMsg(res) {
    $("cgGrSkel").hidden = true;
    $("cgGrBody").hidden = true;
    const box = $("cgGrMsg");
    box.textContent = "";
    const gone = res.error === "not-found" || res.error === "forbidden";
    const title = res.error === "forbidden" ? "Not one of your groups" : res.error === "not-found" ? "Group not found" : "Couldn’t load the group";
    const empty = emptyState("community_groups", title, messageFor(res));
    if (gone) {
      const a = el("a", "btn sage sm", "Back to Community Groups");
      a.href = "#groups";
      empty.appendChild(a);
    } else {
      const b = el("button", "btn ghost sm", "Try again");
      b.type = "button";
      b.addEventListener("click", function () { loadGroup(routeParam("group")); });
      empty.appendChild(b);
    }
    box.appendChild(empty);
    box.hidden = false;
  }

  function renderGroup() {
    const d = state.cgGroup;
    if (!d || !d.group) return;
    const g = d.group;
    $("cgGrTitle").textContent = g.name;
    $("cgGrEyebrow").textContent = g.mine ? "My group" + cgRoleLine(g.myTeamRole) : "Admin view";
    $("cgGrName").textContent = g.name;
    $("cgGrSub").textContent = cgWhere(g) || "No meeting details yet";
    $("cgGrEdit").hidden = !g.canEditDetails;
    const team = $("cgGrTeam");
    team.textContent = "";
    (g.team || []).forEach(function (m) {
      const chip = el("span", "chip");
      const ini = el("span", "ini", initials(m.name));
      ini.setAttribute("aria-hidden", "true");
      chip.appendChild(ini);
      chip.appendChild(el("span", "ellip", (state.me && m.personId === state.me.id ? "You" : m.name) + " · " +
        (CG_ROLE_LABELS[m.teamRole] || "Member") + (m.active ? "" : " (inactive)")));
      team.appendChild(chip);
    });
    if (!(g.team || []).length) team.appendChild(el("p", "week-sub", "No leaders assigned yet."));
    $("cgGrCounts").textContent = cgCountLine(g.counts);

    const placements = Array.isArray(d.placements) ? d.placements : [];
    const guests = Array.isArray(d.guests) ? d.guests : [];
    Array.prototype.forEach.call($("cgGrSeg").querySelectorAll("button"), function (b) {
      const v = b.dataset.v;
      b.setAttribute("aria-pressed", v === state.cgFilter ? "true" : "false");
      const n = v === "people" ? placements.length : guests.length;
      b.textContent = (v === "people" ? "People" : "New guests") + (n ? " · " + n : "");
    });
    const list = $("cgGrList");
    list.textContent = "";
    if (state.cgFilter === "guests") {
      if (!guests.length) list.appendChild(emptyState("community_groups", "No new guests", "When a visitor is handed to this group, log them here so someone reaches out."));
      guests.forEach(function (x) { list.appendChild(cgGuestCard(x, false)); });
    } else {
      if (!placements.length) list.appendChild(emptyState("community_groups", "No one in this group yet", "Tap Add people to add families from the church list."));
      ["committed", "reached", "notnow"].forEach(function (st) {
        const rows = placements.filter(function (p) { return p.status === st; });
        if (!rows.length) return;
        list.appendChild(el("p", "label" + (st === "notnow" ? " grey" : ""), CG_STATUS[st].label + " · " + rows.length));
        const box = el("div", "stack-sm");
        rows.forEach(function (p) { box.appendChild(cgPlacementCard(p)); });
        list.appendChild(box);
      });
    }
    $("cgGrAdd").querySelector(".btn-label").textContent = state.cgFilter === "guests" ? "Add guest" : "Add people";
    $("cgGrSkel").hidden = true;
    $("cgGrMsg").hidden = true;
    $("cgGrBody").hidden = false;
  }

  function cgContact(x) {
    const box = el("span", "cg-contact");
    if (x.phone) {
      const a = el("a", "", x.phone);
      a.href = "tel:" + String(x.phone).replace(/[^\d+]/g, "");
      box.appendChild(a);
    }
    if (x.email && MAILTO_RE.test(x.email)) {
      const a = el("a", "", x.email);
      a.href = "mailto:" + x.email;
      box.appendChild(a);
    }
    return box.childNodes.length ? box : null;
  }

  function cgPlacementCard(p) {
    const h = p.household || { name: "Unknown", people: [] };
    const st = CG_STATUS[p.status] || CG_STATUS.reached;
    const card = el("article", "card req cg-hh");
    const top = el("div", "row between req-top");
    top.appendChild(el("span", st.cls, st.label));
    top.appendChild(el("span", "req-due", h.kind === "family" ? "Family" : "Person"));
    card.appendChild(top);
    card.appendChild(el("h3", "", h.name));
    if (h.sub) card.appendChild(el("p", "req-sub", h.sub));
    const ul = el("ul", "cg-people");
    (h.people || []).forEach(function (x) {
      const li = el("li");
      li.appendChild(el("span", "name", x.name + (x.child ? (x.age ? " (" + x.age + ")" : " (child)") : "")));
      const c = cgContact(x);
      if (c) li.appendChild(c);
      ul.appendChild(li);
    });
    card.appendChild(ul);
    if (p.addedByName) card.appendChild(el("p", "tiny muted cg-added", "Added by " + p.addedByName + (p.addedAt ? " · " + fmtDate(p.addedAt) : "")));
    const acts = el("div", "req-actions cg-acts");
    const sel = el("select", "input cg-status");
    sel.setAttribute("aria-label", "Status for " + h.name);
    Object.keys(CG_STATUS).forEach(function (k) {
      const o = el("option", "", CG_STATUS[k].label);
      o.value = k;
      sel.appendChild(o);
    });
    sel.value = p.status;
    sel.addEventListener("change", async function () {
      sel.disabled = true;
      const err = await cgPlacementCall(p, { status: sel.value }, "Status saved.");
      sel.disabled = false;
      if (err) { sel.value = p.status; toast(err); }
    });
    acts.appendChild(sel);
    acts.appendChild(actionBtn("btn ghost sm", "Remove", function () {
      openConfirm({
        title: "Remove " + h.name + " from this group?",
        text: "They go back to the list of people not in a group. Nothing else is deleted.",
        okLabel: "Remove",
        run: function () { return cgPlacementCall(p, { remove: true }, h.name + " removed from the group."); }
      });
    }));
    card.appendChild(acts);
    return card;
  }

  /** cgUpdatePlacement; returns null on success (state + screen updated) or an error message. */
  async function cgPlacementCall(p, patch, okMsg) {
    const res = await api("cgUpdatePlacement", Object.assign({ token: token(), id: p.id }, patch));
    if (res.ok) {
      state.cgGroup = res;
      if (!$("viewGroup").hidden) renderGroup();
      toast(okMsg);
      return null;
    }
    if (handleSignedOut(res)) return null;
    if (res.error === "not-found") { closeAllSheets(); toast(messageFor(res)); loadGroup(routeParam("group")); return null; }
    return messageFor(res);
  }

  function cgGuestCard(x, showGroup) {
    const st = CG_GUEST_STATUS[x.status] || CG_GUEST_STATUS.new;
    const card = el("article", "card req cg-guest");
    const top = el("div", "row between req-top");
    top.appendChild(el("span", st.cls, st.label));
    if (x.sunday) top.appendChild(el("span", "req-due", "Visited " + fmtDay(x.sunday)));
    card.appendChild(top);
    card.appendChild(el("h3", "", x.name));
    const sub = [showGroup ? x.groupName : "", x.usher ? "Usher: " + x.usher : "", x.area].filter(Boolean).join(" · ");
    if (sub) card.appendChild(el("p", "req-sub", sub));
    if (x.contact) card.appendChild(el("p", "cg-guest-contact", x.contact));
    if (x.note) card.appendChild(el("p", "req-details", x.note));
    if (x.loggedByName) card.appendChild(el("p", "tiny muted cg-added", "Logged by " + x.loggedByName + " · " + fmtDate(x.createdAt)));
    const acts = el("div", "req-actions");
    if (x.status === "new") acts.appendChild(actionBtn("btn primary sm", "Reached out", function (b) { cgGuestQuick(x, "reached", b); }));
    if (x.status === "reached") acts.appendChild(actionBtn("btn sage sm", "Came to group", function (b) { cgGuestQuick(x, "came", b); }));
    acts.appendChild(actionBtn("btn ghost sm", "Edit", function () { openGuestSheet(x, x.groupId); }));
    card.appendChild(acts);
    return card;
  }

  function cgGuestPayload(x) {
    return { token: token(), id: x.id, groupId: x.groupId, name: x.name, contact: x.contact || "", area: x.area || "",
      sunday: x.sunday || "", usher: x.usher || "", note: x.note || "", status: x.status };
  }

  async function cgGuestQuick(x, status, btn) {
    setBusy(btn, true);
    const res = await api("cgSaveGuest", Object.assign(cgGuestPayload(x), { status: status }));
    setBusy(btn, false);
    if (res.ok) { cgAfterGuest(res); toast(status === "came" ? "Marked as came to group." : "Marked as reached out."); return; }
    if (handleSignedOut(res)) return;
    toast(messageFor(res));
    if (res.error === "not-found") cgRefreshGuestViews();
  }

  /** After a guest save/delete: the response is the guest's group detail. */
  function cgAfterGuest(res) {
    if (!$("viewGroup").hidden && state.cgGroup && state.cgGroup.group) {
      if (res.group && res.group.id === state.cgGroup.group.id) { state.cgGroup = res; renderGroup(); }
      else loadGroup(state.cgGroup.group.id);   // the guest moved to another group
    }
    if (!$("viewGroupsAdmin").hidden) loadCgAdmin();
  }

  function cgRefreshGuestViews() {
    if (!$("viewGroup").hidden) loadGroup(routeParam("group"));
    if (!$("viewGroupsAdmin").hidden) loadCgAdmin();
  }

  $("cgGrSeg").addEventListener("click", function (ev) {
    const b = ev.target.closest("button[data-v]");
    if (!b) return;
    state.cgFilter = b.dataset.v;
    renderGroup();
  });

  $("cgGrAdd").addEventListener("click", function () {
    const d = state.cgGroup;
    if (!d || !d.group) return;
    if (state.cgFilter === "guests") openGuestSheet(null, d.group.id);
    else openPicker();
  });

  $("cgGrEdit").addEventListener("click", function () {
    if (state.cgGroup && state.cgGroup.group) openGroupSheet(state.cgGroup.group);
  });

  /* ---- "Add people" picker: families / people from the church list (names only, grouped by household) ---- */

  async function openPicker() {
    const d = state.cgGroup;
    if (!d || !d.group) return;
    $("cgpContext").textContent = "Adding to " + d.group.name + ". A family can be in one group at a time.";
    $("cgpSearch").value = "";
    const list = $("cgpList");
    list.textContent = "";
    list.appendChild(el("p", "list-empty", "Loading…"));
    state.cgPick = null;
    openSheet($("cgPickerSheet"), $("cgpSearch"));
    const seq = ++cgPickSeq;
    const res = await api("cgListHouseholds", { token: token(), groupId: d.group.id });
    if (seq !== cgPickSeq || $("cgPickerSheet").hidden) return;
    if (res.ok) { state.cgPick = res; renderPicker(); return; }
    if (handleSignedOut(res)) return;
    list.textContent = "";
    list.appendChild(el("p", "list-empty", messageFor(res)));
  }

  function renderPicker() {
    const p = state.cgPick;
    const list = $("cgpList");
    list.textContent = "";
    if (!p) return;
    const q = $("cgpSearch").value.trim().toLowerCase();
    const rows = (p.households || []).filter(function (h) {
      if (!q) return true;
      const hay = [h.name, h.sub].concat((h.people || []).map(function (x) { return x.name; })).join(" ").toLowerCase();
      return hay.indexOf(q) !== -1;
    });
    if (!(p.households || []).length) {
      list.appendChild(el("p", "list-empty", "The church list is empty. An elder runs the import to fill it (see the handoff notes)."));
      return;
    }
    if (!rows.length) { list.appendChild(el("p", "list-empty", "No one matches “" + $("cgpSearch").value.trim() + "”.")); return; }
    rows.slice(0, 200).forEach(function (h) {
      const row = el("div", "person cg-pick-row");
      const ini = el("span", "ini", initials(h.name));
      ini.setAttribute("aria-hidden", "true");
      row.appendChild(ini);
      const t = el("span", "grow");
      t.appendChild(el("span", "name", h.name));
      t.appendChild(el("span", "sub", h.sub || ""));
      row.appendChild(t);
      if (!h.placement) {
        row.appendChild(actionBtn("btn sage sm", "Add", function (b) { cgPlace(h, b); }));
      } else if (h.placement.here) {
        row.appendChild(el("span", "pill ok sm", "In this group"));
      } else {
        row.appendChild(el("span", "pill sm cg-taken", "In " + h.placement.groupName));
      }
      list.appendChild(row);
    });
    if (rows.length > 200) list.appendChild(el("p", "list-empty", "Showing 200 of " + rows.length + ". Search to narrow it down."));
  }

  $("cgpSearch").addEventListener("input", renderPicker);

  async function cgPlace(h, btn) {
    const p = state.cgPick;
    if (!p) return;
    setBusy(btn, true);
    const res = await api("cgPlace", { token: token(), groupId: p.groupId, householdId: h.id });
    setBusy(btn, false);
    if (res.ok) {
      state.cgGroup = res;
      state.cgFilter = "people";
      if (!$("viewGroup").hidden) renderGroup();
      h.placement = { placementId: res.placementId || "", groupId: p.groupId, groupName: p.groupName, here: true, status: "reached" };
      renderPicker();
      toast(h.name + " added.");
      return;
    }
    if (handleSignedOut(res)) return;
    toast(messageFor(res));
  }

  /* ---- group sheet (elders add / edit / remove; a group's own leader edits details) ---- */

  function openGroupSheet(g) {
    cgGroupEditing = g || null;
    $("cgGroupSheetTitle").textContent = g ? "Edit group" : "New group";
    $("cgfName").value = g ? g.name : "";
    $("cgfMeets").value = g ? g.meets : "";
    $("cgfArea").value = g ? g.area : "";
    $("cgfNewHint").hidden = !!g;
    $("cgfSave").querySelector(".btn-label").textContent = g ? "Save changes" : "Add group";
    $("cgfArchiveWrap").hidden = !(g && isElder());
    setError($("cgfErr"), "");
    openSheet($("cgGroupSheet"), g ? $("cgGroupSheet") : $("cgfName"));
  }

  $("cgGroupForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const name = $("cgfName").value.replace(/\s+/g, " ").trim();
    if (!name) { setError($("cgfErr"), "Give the group a name."); $("cgfName").focus(); return; }
    const was = cgGroupEditing;
    const payload = { token: token(), name: name, meets: $("cgfMeets").value, area: $("cgfArea").value };
    if (was) payload.id = was.id;
    const btn = $("cgfSave");
    setBusy(btn, true);
    setError($("cgfErr"), "");
    const res = await api("cgSaveGroup", payload);
    setBusy(btn, false);
    if (res.ok && res.group) {
      closeAllSheets();
      toast(was ? "Saved." : "Group added. Assign its leaders under Leaders.");
      if (!$("viewGroup").hidden && state.cgGroup && state.cgGroup.group && state.cgGroup.group.id === res.group.id) {
        state.cgGroup.group = res.group;
        renderGroup();
      }
      if (!$("viewGroupsAdmin").hidden) loadCgAdmin();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "not-found") { closeAllSheets(); toast(messageFor(res)); location.hash = "#groups"; return; }
    setError($("cgfErr"), messageFor(res));
    const focus = { name: "cgfName", meets: "cgfMeets", area: "cgfArea" }[res.field];
    if (focus) $(focus).focus();
  });

  $("cgfArchive").addEventListener("click", function () {
    const g = cgGroupEditing;
    if (!g) return;
    const c = g.counts || {};
    const people = (Number(c.committed) || 0) + (Number(c.reached) || 0) + (Number(c.notnow) || 0);
    const items = [];
    if ((g.team || []).length) items.push(plural(g.team.length, "team assignment is", "team assignments are") + " kept but hidden");
    if (people) items.push(plural(people, "family or person becomes", "families and people become") + " free to add to another group");
    openConfirm({
      title: "Remove " + g.name + "?",
      text: "The group is archived: it leaves every list and stops being anyone’s My group. Nobody is deleted, and you can restore it from Groups admin.",
      items: items,
      okLabel: "Remove group",
      run: async function () {
        const res = await api("cgArchiveGroup", { token: token(), id: g.id, archived: true });
        if (res.ok) {
          closeAllSheets();
          toast(g.name + " removed. Restore it from Groups admin.");
          state.cgGroup = null;
          if (!$("viewGroupsAdmin").hidden) loadCgAdmin();
          else location.hash = "#groups-admin";
          return null;
        }
        if (handleSignedOut(res)) return null;
        return messageFor(res);
      }
    });
  });

  /* ---- guest sheet (log / edit a new guest; elders can hand a guest to another group) ---- */

  function openGuestSheet(x, groupId) {
    cgGuestEditing = x || null;
    cgGuestGroupId = x ? x.groupId : (groupId || "");
    $("cgGuestSheetTitle").textContent = x ? "Edit guest" : "New guest";
    $("cggName").value = x ? x.name : "";
    $("cggContact").value = x ? x.contact : "";
    $("cggSunday").value = x && x.sunday ? x.sunday : "";
    $("cggUsher").value = x ? x.usher : "";
    $("cggArea").value = x ? x.area : "";
    $("cggNote").value = x ? x.note : "";
    const groups = cgLiveGroups();
    const pickGroup = isElder() && (!!x || !groupId) && groups.length > 0;
    const sel = $("cggGroup");
    sel.textContent = "";
    groups.forEach(function (g) {
      const o = el("option", "", g.name);
      o.value = g.id;
      sel.appendChild(o);
    });
    if (pickGroup) sel.value = groups.some(function (g) { return g.id === cgGuestGroupId; }) ? cgGuestGroupId : groups[0].id;
    $("cggGroupField").hidden = !pickGroup;
    $("cggStatusField").hidden = !x;
    $("cggStatus").value = x ? x.status : "new";
    $("cggSave").querySelector(".btn-label").textContent = x ? "Save changes" : "Add guest";
    $("cggDeleteWrap").hidden = !x;
    setError($("cggErr"), "");
    openSheet($("cgGuestSheet"), x ? $("cgGuestSheet") : $("cggName"));
  }

  $("cgGuestForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const name = $("cggName").value.replace(/\s+/g, " ").trim();
    if (!name) { setError($("cggErr"), "Add their name."); $("cggName").focus(); return; }
    const sunday = $("cggSunday").value.trim();
    if (sunday && !YMD_RE.test(sunday)) { setError($("cggErr"), "Pick the Sunday they visited, or leave it blank."); $("cggSunday").focus(); return; }
    const was = cgGuestEditing;
    const groupId = $("cggGroupField").hidden ? cgGuestGroupId : $("cggGroup").value;
    if (!groupId) { setError($("cggErr"), "Add a group first."); return; }
    const payload = { token: token(), groupId: groupId, name: name, contact: $("cggContact").value, area: $("cggArea").value,
      sunday: sunday, usher: $("cggUsher").value, note: $("cggNote").value };
    if (was) { payload.id = was.id; payload.status = $("cggStatus").value; }
    const btn = $("cggSave");
    setBusy(btn, true);
    setError($("cggErr"), "");
    const res = await api("cgSaveGuest", payload);
    setBusy(btn, false);
    if (res.ok) {
      closeAllSheets();
      state.cgFilter = "guests";
      cgAfterGuest(res);
      toast(was ? "Saved." : "Guest added.");
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "not-found") { closeAllSheets(); toast(messageFor(res)); cgRefreshGuestViews(); return; }
    setError($("cggErr"), messageFor(res));
    const focus = { name: "cggName", contact: "cggContact", sunday: "cggSunday", usher: "cggUsher", area: "cggArea",
      note: "cggNote", groupId: "cggGroup", status: "cggStatus" }[res.field];
    if (focus && !$(focus).closest("[hidden]")) $(focus).focus();
  });

  $("cggDelete").addEventListener("click", function () {
    const x = cgGuestEditing;
    if (!x) return;
    openConfirm({
      title: "Delete " + x.name + "?",
      text: "They disappear from the new-guests list for everyone.",
      okLabel: "Delete guest",
      run: async function () {
        const res = await api("cgDeleteGuest", { token: token(), id: x.id });
        if (res.ok) { closeAllSheets(); cgAfterGuest(res); toast("Guest deleted."); return null; }
        if (handleSignedOut(res)) return null;
        if (res.error === "not-found") { closeAllSheets(); toast(messageFor(res)); cgRefreshGuestViews(); return null; }
        return messageFor(res);
      }
    });
  });

  /* ---- guide library + materials (#guide, #guide/{id}): read-only for leaders, elders edit ---- */

  async function fetchGuide(onDone) {
    const seq = ++cgSeq;
    const res = await api("cgListGuide", { token: token() });
    if (seq !== cgSeq) return;
    if (res.ok) { state.cgGuide = res; onDone(); return; }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    onDone(res);
  }

  function loadGuide() {
    if (state.cgGuide) renderGuide();
    else { $("cgGuideSkel").hidden = false; $("cgGuideBody").hidden = true; }
    fetchGuide(function (err) {
      if (!err) { if (!$("viewGuide").hidden) renderGuide(); return; }
      if (!state.cgGuide) showListError($("cgGuideSkel"), $("cgGuideBody"), err, loadGuide);
      else toast(messageFor(err));
    });
  }

  function renderGuide() {
    const d = state.cgGuide || {};
    const body = $("cgGuideBody");
    body.textContent = "";
    if (d.canEdit) {
      const row = el("div", "row cg-guide-add");
      row.appendChild(actionBtn("btn sage sm", "Add page", function () { openGuideSheet(null, "page"); }));
      row.appendChild(actionBtn("btn sage sm", "Add material", function () { openGuideSheet(null, "link"); }));
      body.appendChild(row);
    }
    const pages = Array.isArray(d.pages) ? d.pages : [];
    body.appendChild(el("p", "label", "Guide pages"));
    const pl = el("div", "card list-card");
    if (!pages.length) pl.appendChild(el("p", "list-empty", d.canEdit ? "No guide pages yet. Tap Add page." : "No guide pages yet."));
    pages.forEach(function (p, i) {
      const a = el("a", "person");
      a.href = "#guide/" + encodeURIComponent(p.id);
      const n = el("span", "ini", String(i + 1));
      n.setAttribute("aria-hidden", "true");
      a.appendChild(n);
      const t = el("span", "grow");
      t.appendChild(el("span", "name", p.title));
      if (p.subtitle) t.appendChild(el("span", "sub", p.subtitle));
      a.appendChild(t);
      a.appendChild(icon("chev", "chev"));
      pl.appendChild(a);
    });
    body.appendChild(pl);

    const links = Array.isArray(d.links) ? d.links : [];
    body.appendChild(el("p", "label", "Materials"));
    const ml = el("div", "card list-card");
    if (!links.length) ml.appendChild(el("p", "list-empty", d.canEdit ? "No materials yet. Tap Add material." : "No materials yet."));
    links.forEach(function (m) {
      const row = el("div", "person cg-mat");
      const t = el("span", "grow");
      t.appendChild(el("span", "name", m.title));
      if (m.note) t.appendChild(el("span", "sub", m.note));
      const chips = el("span", "cg-mat-chips");
      if (m.url && HTTPS_RE.test(m.url)) {
        const a = el("a", "linkchip");
        a.href = m.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.appendChild(icon("link"));
        a.appendChild(el("span", "ellip", linkLabel(m.url)));
        a.setAttribute("aria-label", "Open " + m.title);
        chips.appendChild(a);
      } else {
        chips.appendChild(el("span", "pill amber sm", "Needs a link"));
      }
      if (m.featured) chips.appendChild(el("span", "pill ok sm", "Featured"));
      t.appendChild(chips);
      row.appendChild(t);
      if (d.canEdit) row.appendChild(actionBtn("btn ghost sm", "Edit", function () { openGuideSheet(m, "link"); }));
      ml.appendChild(row);
    });
    body.appendChild(ml);
    if (d.canEdit && links.some(function (m) { return m.needsLink; })) {
      body.appendChild(cgHint("“Needs a link” items were uploaded files in the old app. Share each file from Google Drive, then tap Edit and paste the link. Only elders see these until then.", true));
    }
    $("cgGuideSkel").hidden = true;
    body.hidden = false;
  }

  function loadGuidePage(id) {
    const draw = function () { if (!$("viewGuidePage").hidden) renderGuidePage(id); };
    if (state.cgGuide) draw();
    else { $("cgPageTitle").textContent = "Guide"; $("cgPageEdit").hidden = true; $("cgPageSkel").hidden = false; $("cgPageBody").hidden = true; }
    fetchGuide(function (err) {
      if (!err) { draw(); return; }
      if (state.cgGuide) { toast(messageFor(err)); return; }
      const body = $("cgPageBody");
      body.textContent = "";
      body.appendChild(el("p", "list-empty", messageFor(err)));
      $("cgPageSkel").hidden = true;
      body.hidden = false;
    });
  }

  function renderGuidePage(id) {
    const d = state.cgGuide || {};
    const page = (Array.isArray(d.pages) ? d.pages : []).filter(function (p) { return p.id === id; })[0];
    const body = $("cgPageBody");
    body.textContent = "";
    $("cgPageSkel").hidden = true;
    body.hidden = false;
    if (!page) {
      $("cgPageTitle").textContent = "Guide";
      $("cgPageEdit").hidden = true;
      body.appendChild(el("p", "empty-title", "Page not found"));
      body.appendChild(el("p", "small muted", "It may have been deleted."));
      const a = el("a", "btn sage sm cg-back", "Back to the Guide");
      a.href = "#guide";
      body.appendChild(a);
      return;
    }
    $("cgPageTitle").textContent = page.title;
    $("cgPageEdit").hidden = !d.canEdit;
    body.appendChild(el("h1", "cg-page-title", page.title));
    if (page.subtitle) body.appendChild(el("p", "cg-page-sub", page.subtitle));
    const content = el("div", "cg-md");
    content.appendChild(cgMarkdown(page.body));
    body.appendChild(content);
  }

  $("cgPageEdit").addEventListener("click", function () {
    const id = routeParam("guide");
    const page = state.cgGuide && (state.cgGuide.pages || []).filter(function (p) { return p.id === id; })[0];
    if (page) openGuideSheet(page, "page");
  });

  /** **bold**, *italic* and [text](https://link) inside one line, as DOM nodes. */
  function cgInline(parent, text) {
    const re = /\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|\[([^\]]+)\]\((https:\/\/[^\s)<>"'`]+)\)/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1] !== undefined) parent.appendChild(el("strong", "", m[1]));
      else if (m[2] !== undefined) parent.appendChild(el("em", "", m[2]));
      else {
        const a = el("a", "", m[3]);
        a.href = m[4];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        parent.appendChild(a);
      }
      last = re.lastIndex;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  const CG_BLOCK_RE = /^(#{1,3}\s|[-*]\s|\d+[.)]\s|>|!\s|\|)/;

  /** Small, safe Markdown subset for guide pages: # / ## / ### headings, - lists, 1. lists, > quotes, ! tips,
      | tables |, paragraphs, and the inline marks above. Built with createElement only (no HTML is ever parsed). */
  function cgMarkdown(src) {
    const frag = document.createDocumentFragment();
    const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
    let i = 0;
    const take = function (re) {
      const out = [];
      while (i < lines.length && re.test(lines[i].trim())) { out.push(lines[i].trim()); i++; }
      return out;
    };
    while (i < lines.length) {
      const t = lines[i].trim();
      let m;
      if (!t) { i++; continue; }
      if ((m = /^(#{1,3})\s+(.*)$/.exec(t))) {
        const h = el(m[1].length === 3 ? "h4" : "h3");
        cgInline(h, m[2]);
        frag.appendChild(h);
        i++;
      } else if (/^[-*]\s+/.test(t)) {
        const ul = el("ul");
        take(/^[-*]\s+/).forEach(function (s) { const li = el("li"); cgInline(li, s.replace(/^[-*]\s+/, "")); ul.appendChild(li); });
        frag.appendChild(ul);
      } else if (/^\d+[.)]\s+/.test(t)) {
        const ol = el("ol");
        take(/^\d+[.)]\s+/).forEach(function (s) { const li = el("li"); cgInline(li, s.replace(/^\d+[.)]\s+/, "")); ol.appendChild(li); });
        frag.appendChild(ol);
      } else if (/^>/.test(t)) {
        const q = el("blockquote");
        const p = el("p");
        cgInline(p, take(/^>/).map(function (s) { return s.replace(/^>\s?/, ""); }).join(" "));
        q.appendChild(p);
        frag.appendChild(q);
      } else if (/^!\s+/.test(t)) {
        const box = el("div", "hintcard cg-tip");
        box.appendChild(icon("info"));
        const s = el("span");
        cgInline(s, t.replace(/^!\s+/, ""));
        box.appendChild(s);
        frag.appendChild(box);
        i++;
      } else if (/^\|.*\|$/.test(t)) {
        const rows = take(/^\|.*\|$/).filter(function (s) { return !/^\|[\s:|-]+\|$/.test(s); }).map(function (s) {
          return s.replace(/^\|/, "").replace(/\|$/, "").split("|").map(function (c) { return c.trim(); });
        });
        const wrap = el("div", "cg-table");
        const table = el("table");
        rows.forEach(function (cells, r) {
          const tr = el("tr");
          cells.forEach(function (c) { const td = el(r === 0 ? "th" : "td"); cgInline(td, c); tr.appendChild(td); });
          if (r === 0) { const th = el("thead"); th.appendChild(tr); table.appendChild(th); }
          else {
            let tb = table.querySelector("tbody");
            if (!tb) { tb = el("tbody"); table.appendChild(tb); }
            tb.appendChild(tr);
          }
        });
        wrap.appendChild(table);
        frag.appendChild(wrap);
      } else {
        const parts = [t];
        i++;
        while (i < lines.length && lines[i].trim() && !CG_BLOCK_RE.test(lines[i].trim())) { parts.push(lines[i].trim()); i++; }
        const p = el("p");
        cgInline(p, parts.join(" "));
        frag.appendChild(p);
      }
    }
    return frag;
  }

  function openGuideSheet(item, kind) {
    cgGuideEditing = item || null;
    cgGuideKind = item ? item.kind : kind;
    const page = cgGuideKind === "page";
    $("cgGuideSheetTitle").textContent = item ? (page ? "Edit guide page" : "Edit material") : (page ? "New guide page" : "New material");
    $("cgdPageFields").hidden = !page;
    $("cgdLinkFields").hidden = page;
    $("cgdTitle").value = item ? item.title : "";
    $("cgdSub").value = item && page ? item.subtitle : "";
    $("cgdBody").value = item && page ? item.body : "";
    $("cgdOrder").value = item && page && item.order ? String(item.order) : "";
    $("cgdUrl").value = item && !page ? item.url : "";
    $("cgdNote").value = item && !page ? item.note : "";
    $("cgdFeatured").checked = !!(item && !page && item.featured);
    $("cgdSave").querySelector(".btn-label").textContent = item ? "Save changes" : (page ? "Add page" : "Add material");
    $("cgdDelete").querySelector(".btn-label").textContent = page ? "Delete page" : "Delete material";
    $("cgdDeleteWrap").hidden = !item;
    setError($("cgdErr"), "");
    openSheet($("cgGuideSheet"), item ? $("cgGuideSheet") : $("cgdTitle"));
  }

  function cgGuideRefresh() {
    if (!$("viewGuide").hidden) renderGuide();
    if (!$("viewGuidePage").hidden) renderGuidePage(routeParam("guide"));
  }

  $("cgGuideForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const page = cgGuideKind === "page";
    const title = $("cgdTitle").value.replace(/\s+/g, " ").trim();
    if (!title) { setError($("cgdErr"), "Add a title."); $("cgdTitle").focus(); return; }
    const payload = { token: token(), title: title };
    if (page) {
      if (!$("cgdBody").value.trim()) { setError($("cgdErr"), "Add the page text."); $("cgdBody").focus(); return; }
      payload.subtitle = $("cgdSub").value;
      payload.body = $("cgdBody").value;
      const order = $("cgdOrder").value.trim();
      if (order) {
        if (!/^\d{1,4}$/.test(order) || Number(order) < 1) { setError($("cgdErr"), "Order must be a whole number from 1 to 9999."); $("cgdOrder").focus(); return; }
        payload.order = Number(order);
      }
    } else {
      const url = $("cgdUrl").value.trim();
      if (!HTTPS_RE.test(url)) { setError($("cgdErr"), "Paste a link that starts with https:// (share files from Google Drive)."); $("cgdUrl").focus(); return; }
      payload.url = url;
      payload.note = $("cgdNote").value;
      payload.featured = $("cgdFeatured").checked;
    }
    const was = cgGuideEditing;
    if (was) payload.id = was.id;
    else payload.kind = cgGuideKind;
    const btn = $("cgdSave");
    setBusy(btn, true);
    setError($("cgdErr"), "");
    const res = await api("cgSaveGuide", payload);
    setBusy(btn, false);
    if (res.ok && res.item) {
      const d = state.cgGuide;
      if (d) {
        const key = res.item.kind === "page" ? "pages" : "links";
        const list = (d[key] || []).filter(function (x) { return x.id !== res.item.id; });
        list.push(res.item);
        if (key === "pages") list.sort(function (a, b) { return (a.order - b.order) || a.title.localeCompare(b.title); });
        else if (!was) { list.pop(); list.unshift(res.item); }
        else list.sort(function (a, b) { return String(a.createdAt) < String(b.createdAt) ? 1 : -1; });
        d[key] = list;
      }
      closeAllSheets();
      cgGuideRefresh();
      toast(was ? "Saved." : "Added to the guide.");
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "not-found") { closeAllSheets(); toast(messageFor(res)); state.cgGuide = null; location.hash = "#guide"; loadGuide(); return; }
    setError($("cgdErr"), messageFor(res));
    const focus = { title: "cgdTitle", subtitle: "cgdSub", body: "cgdBody", order: "cgdOrder", url: "cgdUrl", note: "cgdNote" }[res.field];
    if (focus && !$(focus).closest("[hidden]")) $(focus).focus();
  });

  $("cgdDelete").addEventListener("click", function () {
    const item = cgGuideEditing;
    if (!item) return;
    openConfirm({
      title: "Delete “" + item.title + "”?",
      text: "It disappears from the guide for everyone.",
      okLabel: "Delete",
      run: async function () {
        const res = await api("cgDeleteGuide", { token: token(), id: item.id });
        if (res.ok || res.error === "not-found") {
          if (state.cgGuide) {
            state.cgGuide.pages = (state.cgGuide.pages || []).filter(function (x) { return x.id !== item.id; });
            state.cgGuide.links = (state.cgGuide.links || []).filter(function (x) { return x.id !== item.id; });
          }
          closeAllSheets();
          toast(res.ok ? "Deleted." : messageFor(res));
          if (!$("viewGuidePage").hidden) location.hash = "#guide";
          else cgGuideRefresh();
          return null;
        }
        if (handleSignedOut(res)) return null;
        return messageFor(res);
      }
    });
  });

  /* ---- elder admin (#groups-admin): groups, team assignments, all new guests ---- */

  async function loadCgAdmin() {
    const seq = ++cgSeq;
    if (state.cgAdmin) renderCgAdmin();
    else { $("cgAdmSkel").hidden = false; $("cgAdmBody").hidden = true; }
    const res = await api("cgAdmin", { token: token() });
    if (seq !== cgSeq) return;
    if (res.ok) {
      state.cgAdmin = res;
      if (!$("viewGroupsAdmin").hidden) renderCgAdmin();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { state.cgAdmin = null; toast(messageFor(res)); location.hash = "#groups"; return; }
    if (!state.cgAdmin) showListError($("cgAdmSkel"), $("cgAdmBody"), res, loadCgAdmin);
    else toast(messageFor(res));
  }

  function renderCgAdmin() {
    const d = state.cgAdmin || {};
    const f = state.cgAdmFilter;
    const groups = Array.isArray(d.groups) ? d.groups : [];
    const live = groups.filter(function (g) { return !g.archived; });
    const members = Array.isArray(d.members) ? d.members : [];
    const guests = Array.isArray(d.guests) ? d.guests : [];
    const labels = { groups: ["Groups", live.length], team: ["Leaders", members.length], guests: ["Guests", guests.length] };
    Array.prototype.forEach.call($("cgAdmSeg").querySelectorAll("button"), function (b) {
      const v = b.dataset.v;
      b.setAttribute("aria-pressed", v === f ? "true" : "false");
      b.textContent = labels[v][0] + (labels[v][1] ? " · " + labels[v][1] : "");
    });
    $("cgAdmAdd").setAttribute("aria-label", f === "groups" ? "Add group" : f === "team" ? "Assign someone to a group" : "Add guest");
    $("cgAdmAdd").hidden = f !== "groups" && !live.length;
    const body = $("cgAdmBody");
    body.textContent = "";

    if (f === "groups") {
      const hh = d.households || {};
      body.appendChild(el("p", "small muted", plural(hh.total, "family or person", "families and people") + " in the church list · " +
        (Number(hh.unplaced) || 0) + " not in a group yet."));
      const list = el("div", "stack-sm");
      if (!live.length) list.appendChild(emptyState("community_groups", "No groups yet", "Tap + to add the first group. New groups start empty."));
      live.forEach(function (g) {
        const card = el("div", "proj");
        const top = el("div", "proj-top");
        const t = el("span", "grow");
        t.appendChild(el("span", "proj-title", g.name));
        t.appendChild(el("span", "proj-sub", cgWhere(g) || "No meeting details yet"));
        top.appendChild(t);
        card.appendChild(top);
        const foot = el("div", "proj-foot");
        foot.appendChild(el("span", "proj-sub ellip", cgLeaders(g)));
        foot.appendChild(el("span", "proj-count", cgCountLine(g.counts)));
        card.appendChild(foot);
        const acts = el("div", "req-actions cg-adm-acts");
        const open = el("a", "btn sage sm", "Open");
        open.href = "#group/" + encodeURIComponent(g.id);
        acts.appendChild(open);
        acts.appendChild(actionBtn("btn ghost sm", "Edit", function () { openGroupSheet(g); }));
        card.appendChild(acts);
        list.appendChild(card);
      });
      body.appendChild(list);
      const archived = groups.filter(function (g) { return g.archived; });
      if (archived.length) {
        body.appendChild(el("p", "label grey", "Removed groups"));
        const box = el("div", "card list-card");
        archived.forEach(function (g) {
          const row = el("div", "person");
          const t = el("span", "grow");
          t.appendChild(el("span", "name", g.name));
          t.appendChild(el("span", "sub", "Removed " + fmtDate(g.archivedAt)));
          row.appendChild(t);
          row.appendChild(actionBtn("btn sage sm", "Restore", function (b) { cgRestore(g, b); }));
          box.appendChild(row);
        });
        body.appendChild(box);
      }
    } else if (f === "team") {
      const lonely = Array.isArray(d.unassignedLeaders) ? d.unassignedLeaders : [];
      if (lonely.length) {
        body.appendChild(cgHint("Group leaders with no group yet: " + lonely.map(function (p) { return p.name; }).join(", ") +
          ". Tap + to assign them.", true));
      }
      body.appendChild(el("p", "tiny muted", "Roles open the area; only these assignments put someone in a group. Being an elder or group leader never makes a group someone’s My group."));
      if (!live.length) body.appendChild(emptyState("community_groups", "No groups yet", "Add a group under Groups first."));
      live.forEach(function (g) {
        body.appendChild(el("p", "label", g.name));
        const box = el("div", "card list-card");
        const mine = members.filter(function (m) { return m.groupId === g.id; });
        if (!mine.length) box.appendChild(el("p", "list-empty", "No one assigned yet."));
        mine.forEach(function (m) {
          const row = el("button", "person");
          row.type = "button";
          const ini = el("span", "ini", initials(m.name));
          ini.setAttribute("aria-hidden", "true");
          row.appendChild(ini);
          const t = el("span", "grow");
          t.appendChild(el("span", "name", m.name + (m.active ? "" : " (inactive)")));
          t.appendChild(el("span", "sub", CG_ROLE_LABELS[m.teamRole] || "Member"));
          row.appendChild(t);
          if (!m.hasAreaRole) row.appendChild(el("span", "pill amber sm", "No area role"));
          row.appendChild(icon("chev", "chev"));
          row.addEventListener("click", function () { openMemberSheet(m, m.groupId); });
          box.appendChild(row);
        });
        const add = actionBtn("btn ghost sm cg-assign", "Assign to " + g.name, function () { openMemberSheet(null, g.id); });
        box.appendChild(add);
        body.appendChild(box);
      });
    } else {
      if (!guests.length) body.appendChild(emptyState("community_groups", "No new guests", "Guests logged for any group show up here."));
      guests.forEach(function (x) { body.appendChild(cgGuestCard(x, true)); });
    }
    $("cgAdmSkel").hidden = true;
    body.hidden = false;
  }

  async function cgRestore(g, btn) {
    setBusy(btn, true);
    const res = await api("cgArchiveGroup", { token: token(), id: g.id, archived: false });
    setBusy(btn, false);
    if (res.ok) {
      const n = Number(res.released) || 0;
      toast(g.name + " restored." + (n ? " " + plural(n, "family was", "families were") + " placed in another group meanwhile and stay there." : ""));
      loadCgAdmin();
      return;
    }
    if (handleSignedOut(res)) return;
    toast(messageFor(res));
  }

  $("cgAdmSeg").addEventListener("click", function (ev) {
    const b = ev.target.closest("button[data-v]");
    if (!b) return;
    state.cgAdmFilter = b.dataset.v;
    renderCgAdmin();
  });

  $("cgAdmAdd").addEventListener("click", function () {
    if (state.cgAdmFilter === "team") openMemberSheet(null, "");
    else if (state.cgAdmFilter === "guests") openGuestSheet(null, "");
    else openGroupSheet(null);
  });

  /* ---- assignment sheet (elders: who is in which group, with which team role) ---- */

  function openMemberSheet(m, groupId) {
    const d = state.cgAdmin;
    if (!d) return;
    const live = cgLiveGroups();
    if (!live.length) { toast("Add a group first."); return; }
    cgMemberEditing = m || null;
    $("cgMemberSheetTitle").textContent = m ? "Change role" : "Assign to a group";
    const ps = $("cgmPerson");
    ps.textContent = "";
    const people = Array.isArray(d.people) ? d.people : [];
    if (m) {
      const o = el("option", "", m.name);
      o.value = m.personId;
      ps.appendChild(o);
    } else {
      [["Group leaders", people.filter(function (p) { return p.groupLeader; })],
       ["Elders", people.filter(function (p) { return p.elder && !p.groupLeader; })],
       ["Everyone else (no area role)", people.filter(function (p) { return !p.elder && !p.groupLeader; })]].forEach(function (grp) {
        if (!grp[1].length) return;
        const og = document.createElement("optgroup");
        og.label = grp[0];
        grp[1].forEach(function (p) {
          const o = el("option", "", p.name + (state.me && p.id === state.me.id ? " (you)" : ""));
          o.value = p.id;
          og.appendChild(o);
        });
        ps.appendChild(og);
      });
    }
    ps.disabled = !!m;
    const gs = $("cgmGroup");
    gs.textContent = "";
    live.forEach(function (g) {
      const o = el("option", "", g.name);
      o.value = g.id;
      gs.appendChild(o);
    });
    gs.value = live.some(function (g) { return g.id === groupId; }) ? groupId : live[0].id;
    gs.disabled = !!m;
    $("cgmRole").value = m ? m.teamRole : "leader";
    $("cgmSave").querySelector(".btn-label").textContent = m ? "Save" : "Assign";
    $("cgmRemoveWrap").hidden = !m;
    setError($("cgmErr"), "");
    openSheet($("cgMemberSheet"), m ? $("cgMemberSheet") : ps);
  }

  $("cgMemberForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const personId = $("cgmPerson").value;
    if (!personId) { setError($("cgmErr"), "Pick a person."); return; }
    const btn = $("cgmSave");
    setBusy(btn, true);
    setError($("cgmErr"), "");
    const res = await api("cgSaveMember", { token: token(), groupId: $("cgmGroup").value, personId: personId, teamRole: $("cgmRole").value });
    setBusy(btn, false);
    if (res.ok) {
      closeAllSheets();
      const name = res.member ? res.member.name : "They";
      toast(res.hasAreaRole ? "Saved." : "Saved. " + name + " has no Group leader or Elder role, so they can’t open Community Groups yet. Add the role in Me › People and roles.");
      loadCgAdmin();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { closeAllSheets(); leaveArea(res); return; }
    setError($("cgmErr"), messageFor(res));
  });

  $("cgmRemove").addEventListener("click", function () {
    const m = cgMemberEditing;
    if (!m) return;
    openConfirm({
      title: "Remove " + m.name + " from " + m.groupName + "?",
      text: "Their roles and account stay as they are. The group is no longer their My group.",
      okLabel: "Remove",
      run: async function () {
        const res = await api("cgRemoveMember", { token: token(), id: m.id });
        if (res.ok || res.error === "not-found") {
          closeAllSheets();
          toast(res.ok ? m.name + " removed from " + m.groupName + "." : messageFor(res));
          loadCgAdmin();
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
  const CONTENT_SHEETS = ["personSheet", "designSheet", "eventSheet", "projectSheet", "taskSheet",
    "cgGroupSheet", "cgMemberSheet", "cgGuestSheet", "cgGuideSheet", "cgPickerSheet"];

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

  // Banner Retry: one light call to see whether the hub answers; if it does, the banner clears (api → noteNetwork)
  // and the current screen reloads its data. Sheets sit above the banner, so none is open when this runs.
  $("netRetry").addEventListener("click", async function () {
    const btn = $("netRetry");
    if (btn.disabled) return;
    mockNetDown = false;
    if (navigator.onLine === false) { toast("Still offline. Tap Retry once you’re back online."); return; }
    setBusy(btn, true);
    const res = await api("me", { token: token() });
    setBusy(btn, false);
    if (res.error === "network") { toast(MESSAGES.network); return; }
    if (!state.me) return; // signed out: nothing to reload (the sign-in screen works again)
    if (handleSignedOut(res)) return;
    route();
  });

  /* ---------------- service worker (Step 4: shell-only cache, see sw.js) ---------------- */

  // Live site only: not in ?mock=1 and not over plain http (local testing), so development never runs stale files.
  if (!MOCK && location.protocol === "https:" && "serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      try {
        navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(function () { /* the app works without it */ });
      } catch (e) { /* ignore */ }
    });
  }

  /* ---------------- boot ---------------- */

  if (typeof APP_NAME === "string" && APP_NAME) document.title = APP_NAME;

  async function boot() {
    // ?mock=1&screen=code|home|projects|project|updates|me|people|design|calendar|groups|group|guide|guidepage|groups-admin
    // jumps straight to a screen for visual checks (&screen=project opens the "Christmas Eve service" fixture; &project=<id>
    // picks another; &screen=group opens "Northside" (&group=<id>); &screen=guidepage opens the first guide page (&page=<id>)).
    const screen = MOCK ? params.get("screen") : null;
    if (screen && ROUTES[screen]) {
      store.set(TOKEN_KEY, MOCK_TOKEN);
      let hash = screen;
      if (screen === "project") hash = "project/" + encodeURIComponent(params.get("project") || "mock-project-1");
      else if (screen === "group") hash = "group/" + encodeURIComponent(params.get("group") || "mock-group-1");
      else if (screen === "guidepage") hash = "guide/" + encodeURIComponent(params.get("page") || "mock-guide-1");
      setHash(hash);
    }
    if (screen === "code") {
      store.del(TOKEN_KEY);
      pendingEmail = "lead.elder@example.org";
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
