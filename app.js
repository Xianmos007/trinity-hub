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

  // Placeholder people only (example.org). Extra switches: &as=elder|elder2|leader|cgmember|design|calendar|member picks who you
  // are (&as=pastor is an old alias for elder; see MOCK_AS for the Community Groups personas),
  // &screen=groups|mygroup|all-groups|group|guide|guidepage|groups-admin opens a Community Groups screen (&group=<id>,
  // &page=<id>; groups = Community Groups Home, mygroup = the My group tab, all-groups = the elders' Groups tab),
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
    { key: "shepherding", title: "Shepherding", roles: ["elder"], state: "built" },
    { key: "community_groups", title: "Community Groups", roles: ["elder", "group_leader"], state: "built" },
    { key: "design_requests", title: "Design requests", roles: ["elder", "design"], state: "built" },
    { key: "calendar", title: "Calendar", roles: ["elder", "calendar"], state: "built" },
    { key: "journey_class", title: "Journey Class", roles: ["elder"], state: "built" },
    { key: "preaching", title: "Preaching", roles: ["elder"], state: "built" }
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
      devices: [mockDevice("mock-dev-8", "iPhone · Home Screen app", 15, 1)] },
    // Security batch 1: plain team "member" of Northside (views the group; no contact details, no managing).
    { id: "mock-person-8", name: "Group Member", email: "group.member@example.org", roles: ["group_leader"],
      devices: [mockDevice("mock-dev-9", "Android · browser", 6, 0, false, true)] }
  ].map(function (p) {
    return Object.assign({ active: true, assignmentEmails: true, createdAt: mockIso(100), updatedAt: mockIso(5) }, p);
  });
  // Community Groups personas: elder = elder in NO group (admin view only); elder2 = elder who leads a group;
  // leader = group leader of one group; calendar = has the group_leader role but no group yet;
  // cgmember = plain team "member" of one group (read-only group view, no phones / emails / guest notes).
  const MOCK_AS = { elder: "mock-person-1", pastor: "mock-person-1", design: "mock-person-3", calendar: "mock-person-4",
    member: "mock-person-5", leader: "mock-person-7", elder2: "mock-person-2", cgmember: "mock-person-8" };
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
    { id: "mock-project-5", title: "Elders planning day", notes: "", ownerId: "mock-person-2", dueDate: "", status: "active" },
    // Finished but never closed: past due, every task done ("Mark project done"). The second has a subtask left open.
    { id: "mock-project-6", title: "Fall cookout", notes: "", ownerId: "mock-person-1", dueDate: mockYmd(-6), status: "active" },
    { id: "mock-project-7", title: "Welcome table refresh", notes: "", ownerId: "mock-person-1", dueDate: mockYmd(-3), status: "active" }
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
    ["mock-task-16", "mock-project-5", "", "Budget draft", "mock-person-2", mockYmd(9), "open"],
    ["mock-task-17", "mock-project-6", "", "Book the pavilion", "mock-person-1", mockYmd(-9), "done"],
    ["mock-task-18", "mock-project-6", "", "Food sign-up", "mock-person-5", mockYmd(-7), "done"],
    ["mock-task-19", "mock-project-6", "", "Clean-up crew", "mock-person-2", mockYmd(-6), "done"],
    ["mock-task-20", "mock-project-7", "", "New signs", "mock-person-1", mockYmd(-4), "done"],
    ["mock-task-21", "mock-project-7", "", "Restock guest cards", "mock-person-2", mockYmd(-3), "done"],
    ["mock-task-22", "mock-project-7", "mock-task-21", "Order extra pens", "mock-person-2", "", "open"]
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
    return lines.every(function (s) { return /^https:\/\/[^\s<>"'`]+$/i.test(s); }) && lines.length <= 20 ? lines : null;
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
          questions: mockHas(me.roles, ["elder", "group_leader"]) ? mockQuestions.filter(function (q) { return !q.deletedAt; })
            .sort(function (a, b) { return a.sunday < b.sunday ? 1 : -1; })
            .map(function (q) { return { id: q.id, createdAt: q.createdAt }; })[0] || null : null,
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
        const elder = me.roles.indexOf("elder") !== -1;
        let found = null;
        let owner = null;
        mockPeople.forEach(function (p) {
          p.devices.forEach(function (d) { if (d.id === body.deviceId) { found = d; owner = p; } });
        });
        // Anyone signs out their own devices; elders anyone's. Not-yours and unknown look the same to non-elders.
        if (!elder && (!found || owner.id !== me.id)) {
          return { ok: false, error: "forbidden", message: "You can only sign out your own devices." };
        }
        if (!found) return { ok: false, error: "not-found", message: "That device was not found." };
        found.revoked = true;
        return { ok: true, device: mockClone(found), signedOutSelf: !!found.current && owner.id === me.id };
      }
      case "listMyDevices": {
        const me = mockAuth(body);
        if (!me) return SIGNED_OUT;
        const mine = (me.devices || []).filter(function (d) { return !d.revoked && !d.expired; }).map(mockClone);
        mine.sort(function (a, b) {
          if (!!a.current !== !!b.current) return a.current ? -1 : 1;
          return a.lastSeenAt < b.lastSeenAt ? 1 : -1;
        });
        return { ok: true, devices: mine };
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
          // Same rule as the server (security batch 1): people not involved may only take an open, unassigned request.
          const involved = mockHas(me.roles, ["elder"]) || r.requesterId === me.id || (!!r.assigneeId && r.assigneeId === me.id);
          if (!involved) {
            const selfTake = body.take === true ||
              (body.assigneeId === me.id && (body.status === undefined || body.status === "taken"));
            if (!selfTake) return { ok: false, error: "forbidden", message: "Only the person who asked, the person it is assigned to, and elders can change this request. You can take an open request that nobody has yet." };
            if (r.assigneeId || r.status !== "open") return { ok: false, error: "forbidden", message: "Someone already has this request, or it is not open. Only the person who asked, the person it is assigned to, and elders can reassign it." };
          }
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
        if (body.action === "journeyGet" || /^jc[A-Z]/.test(String(body.action || ""))) return mockJc(body);
        if (/^(shepherdingGet|shSetCare|shSaveNote|shSavePrayer|shSetInvite)$/.test(String(body.action || ""))) return mockSh(body);
        if (body.action === "getPreaching") return mockPreaching(body);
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
    ["mock-cgm-3", "mock-group-2", "mock-person-2", "leader"],
    ["mock-cgm-4", "mock-group-1", "mock-person-8", "member"]
  ]).map(function (m) { return { id: m[0], groupId: m[1], personId: m[2], teamRole: m[3], removedAt: "" }; });
  const mockCgHouseholds = [
    { id: "mock-hh-1", kind: "family", lastName: "Sample", people: [
      { name: "Alex Sample", phone: "555-0101", email: "alex.sample@example.org", personId: "mock-person-8" },   // linked: shows a Member badge
      { name: "Jordan Sample", phone: "555-0102", email: "" }, { name: "Casey Sample", child: true, age: "8" }] },
    { id: "mock-hh-2", kind: "family", lastName: "Example", people: [
      { name: "Riley Example", phone: "555-0103", email: "riley@example.org" }, { name: "Sky Example", child: true, age: "5" },
      { name: "Lee Example", child: true, age: "3" }] },
    { id: "mock-hh-3", kind: "person", status: "visitor", people: [{ name: "Pat Placeholder", phone: "", email: "pat@example.org" }] },
    { id: "mock-hh-4", kind: "family", lastName: "Demo", people: [
      { name: "Drew Demo", phone: "555-0104", email: "" }, { name: "Quinn Demo", phone: "555-0105", email: "member@example.org" }] },
    { id: "mock-hh-5", kind: "person", status: "member", people: [{ name: "Robin Mockup", phone: "555-0106", email: "" }] },
    { id: "mock-hh-6", kind: "family", lastName: "Model", people: [
      { name: "Avery Model", phone: "", email: "avery@example.org" }, { name: "Blake Model", child: true, age: "11" }] }
  ];
  // Each church-list person gets an id and a personId link ("" = not linked), like CgHouseholdPeople on the server.
  mockCgHouseholds.forEach(function (h) {
    h.people.forEach(function (x, i) { x.id = h.id + "-p" + (i + 1); x.householdId = h.id; x.personId = x.personId || ""; });
  });
  function mockCgPerson(id) {
    let out = null;
    mockCgHouseholds.forEach(function (h) { h.people.forEach(function (x) { if (x.id === id) out = x; }); });
    return out;
  }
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
  // Weekly discussion questions (kind "questions"): sunday = the sermon's date, passage + title + body as the elder pasted them.
  const mockSunday = function (weeks) { return mockYmd((7 - new Date().getDay()) % 7 + weeks * 7); };
  const mockQuestions = [
    { weeks: -1, preacher: "Sample Preacher C", title: "Better Together", passage: "Ephesians 4:1-16",
      body: "1. What stood out to you from Sunday?\n2. Paul asks for humility, gentleness and patience. Which one is hardest for you right now?\n3. What gifts do you see in the people in this room?\n4. Who could we encourage this week, and how?" },
    { weeks: -2, preacher: "Sample Preacher B", title: "Joy in Hard Places", passage: "James 1:2-12",
      body: "What is a trial you have come through?\nHow did God use it?\nWhat does James say steadfastness leads to?\nHow can we pray for each other this week?" }
  ].map(function (q, i) {
    return { id: "mock-dq-" + (i + 1), kind: "questions", title: q.title, passage: q.passage, sunday: mockSunday(q.weeks), preacher: q.preacher,
      body: q.body, createdAt: new Date(mockSunday(q.weeks) + "T12:00:00").toISOString(), deletedAt: "" };
  });
  mockQuestions.forEach(function (q) { q.createdAt = new Date(Date.parse(q.createdAt) - 2 * MOCK_DAY).toISOString(); });
  const MOCK_CG_RANK = { leader: 0, support: 1, connector: 2, member: 3 };

  /* ---- Journey Class mock: the same made-up demo people as seedJourneyDemo in Code.gs, and a port of jcBundle_ ---- */

  const MOCK_JC_CURRICULUM = [["1", "Chosen by God"], ["2", "The Gospel"], ["3 & 4", "The Church & Membership"],
    ["5", "Spiritual Gifts"], ["6", "Community"], ["7", "Giving & Serving"], ["8", "Church Leadership"], ["9", ""]];
  const MOCK_JC_MILESTONES = [[1, "Welcome night: hand out the membership questionnaire", true, "Elders"],
    [2, "Childcare volunteers confirmed for the term", false, "Childcare"], [4, "Mid-term attendance check", false, "Elders"],
    [5, "Start booking pastoral interviews", true, "Elders"], ["Q", "Membership questionnaires due", true, "Students"],
    ["last", "Last class: interviews wrap up", true, "Elders"]];
  const MOCK_JC_BG_OK = ["cleared", "not_required"];
  let mockJcDb = null;

  function mockJcId(kind) { return "mock-jc-" + kind + "-" + (++mockSeq); }
  function mockJcWeekStart(ymd) { return addDaysYmd(ymd, -new Date(ymd + "T00:00:00Z").getUTCDay()); }
  function mockJcNewWeek(term, n) {
    const cur = MOCK_JC_CURRICULUM[n - 1] || ["", ""];
    let ms = null;
    MOCK_JC_MILESTONES.forEach(function (m) {
      const w = m[0] === "Q" ? term.questionnaireDueWeek : m[0] === "last" ? term.weeks : m[0];
      if (!ms && w === n) ms = m;
    });
    return { id: mockJcId("week"), termId: term.id, week: n, date: addDaysYmd(term.startDate, 7 * (n - 1)),
      milestone: ms ? ms[1] : "", milestoneCore: ms ? ms[2] : false, milestoneOwner: ms ? ms[3] : "", teacherId: "",
      chapter: cur[0], chapterTitle: cur[1], announcements: "", demo: !!term.demo };
  }
  function mockJcEnsureWeeks(term) {
    for (let n = 1; n <= term.weeks; n++) {
      if (!mockJcDb.weeks.some(function (w) { return w.termId === term.id && w.week === n; })) mockJcDb.weeks.push(mockJcNewWeek(term, n));
    }
  }

  function mockJcSeed() {
    const db = { terms: [], weeks: [], prospects: [], students: [], children: [], att: [], childcare: [], volunteers: [] };
    mockJcDb = db;
    if (MOCK_EMPTY) return;
    const today = mockYmd(0);
    const term = { id: "mock-jc-term-1", name: "Demo term (made-up people)", startDate: addDaysYmd(mockJcWeekStart(today), -38),
      weeks: 8, sessionsRequired: 5, questionnaireDueWeek: 7, classRoom: "Room 3", childcareRoom: "Room 2", status: "active", demo: true };
    db.terms.push(term);
    mockJcEnsureWeeks(term);
    db.weeks[0].announcements = "Pick up a membership questionnaire at the welcome table.";
    db.weeks[5].announcements = "Interview sign-up sheet is at the back.";
    db.weeks[6].announcements = "Questionnaires are due tonight.";
    db.weeks[2].teacherId = "mock-person-1";
    db.weeks[5].teacherId = "mock-person-2";
    const ph = function (i) { return "555-01" + ("0" + i).slice(-2); };
    const em = function (s) { return "demo." + s + "@example.org"; };
    [["Demo Student One", "Demo Household A", "111111", true, -3, "yes"],
      ["Demo Student Two", "Demo Household A", "110111", true, -2, "yes"],
      ["Demo Student Three", "Demo Household B", "101101", true, 4, "undecided"],
      ["Demo Student Four", "Demo Household C", "100100", false, null, ""],
      ["Demo Student Five", "Demo Household D", "111011", true, null, "yes"],
      ["Demo Student Six", "", "111110", true, -1, "no"]].forEach(function (s, i) {
      const st = { id: "mock-jc-student-" + (i + 1), termId: term.id, prospectId: "", name: s[0], phone: i === 3 ? "" : ph(i + 1),
        email: i === 5 ? "" : em("student." + (i + 1)), household: s[1], pcProfile: i % 2 === 0, source: "manual",
        questionnaireReceived: s[3], questionnaireDate: s[3] ? addDaysYmd(today, -7 + i) : "",
        bgStatus: i === 2 ? "pending" : "not_required", bgDate: "", interviewElderId: i === 0 ? "mock-person-2" : "",
        interviewLocation: s[4] === null ? "" : (i % 2 ? "Coffee shop" : "Church office"),
        interviewDate: s[4] === null ? "" : addDaysYmd(today, s[4]), interviewTime: s[4] === null ? "" : "18:30",
        joining: s[5], notes: "", demo: true, pattern: s[2] };
      db.students.push(st);
    });
    [["Demo Prospect One", "Demo Household E", 14, "going_to_reach_out", "Demo Elder One"],
      ["Demo Prospect Two", "Demo Household F", 9, "reached_out", "Demo Elder Two"],
      ["Demo Prospect Three", "", 7, "", ""],
      ["Demo Prospect Four", "Demo Household G", 22, "", ""],
      ["Demo Prospect Five", "", 11, "not_now", "Demo Elder One"],
      ["Demo Prospect Six", "Demo Household H", 8, "committed", "Demo Elder Two"],
      ["Demo Prospect Seven", "Demo Household I", 6, "going_to_reach_out", ""],
      ["Demo Prospect Eight", "", 30, "reached_out", "Demo Elder One"]].forEach(function (s, i) {
      db.prospects.push({ id: "mock-jc-prospect-" + (i + 1), name: s[0], phone: ph(20 + i), email: i === 2 ? "" : em("prospect." + (i + 1)),
        household: s[1], notes: i === 1 ? "Said to check back after the holidays." : "", firstSeen: addDaysYmd(today, -Math.round(s[2] * 30.5)),
        source: "manual", status: s[3], statusBy: "", statusAt: s[3] ? mockIso(3) : "", claimedBy: "", claimedByName: s[4],
        claimedAt: s[4] ? mockIso(3) : "", studentId: "", demo: true, createdAt: mockIso(20) });
    });
    const p6 = db.prospects[5];
    const s7 = { id: "mock-jc-student-7", termId: term.id, prospectId: p6.id, name: p6.name, phone: p6.phone, email: p6.email,
      household: p6.household, pcProfile: false, source: "prospect", questionnaireReceived: false, questionnaireDate: "",
      bgStatus: "", bgDate: "", interviewElderId: "", interviewLocation: "", interviewDate: "", interviewTime: "", joining: "",
      notes: "", demo: true, pattern: "001111" };
    p6.studentId = s7.id;
    db.students.push(s7);
    db.children.push({ id: "mock-jc-child-1", studentId: "mock-jc-student-1", name: "Demo Child One", age: "4", demo: true },
      { id: "mock-jc-child-2", studentId: "mock-jc-student-1", name: "Demo Child Two", age: "7", demo: true },
      { id: "mock-jc-child-3", studentId: "mock-jc-student-3", name: "Demo Child Three", age: "2", demo: true });
    db.students.forEach(function (st) {
      for (let k = 0; k < 6; k++) if (st.pattern.charAt(k) === "1") db.att.push({ termId: term.id, week: k + 1, type: "student", personId: st.id, present: true });
      delete st.pattern;
    });
    ["110111", "111101", "011110"].forEach(function (pat, i) {
      for (let k = 0; k < 6; k++) if (pat.charAt(k) === "1") db.att.push({ termId: term.id, week: k + 1, type: "child", personId: db.children[i].id, present: true });
    });
    [["Demo Volunteer One", "cleared", -200], ["Demo Volunteer Two", "pending", -10], ["Demo Volunteer Three", "cleared", -400]].forEach(function (v, i) {
      db.volunteers.push({ id: "mock-jc-volunteer-" + (i + 1), name: v[0], phone: ph(40 + i), email: em("volunteer." + (i + 1)),
        bgStatus: v[1], bgDate: addDaysYmd(today, v[2]), demo: true });
    });
    for (let wk = 1; wk <= 7; wk++) {
      const names = wk < 7 ? ["Demo Volunteer One", "Demo Volunteer Three"] : ["Demo Volunteer One", "Demo Volunteer Two", "Demo Helper Nine"];
      db.childcare.push({ id: mockJcId("cc"), termId: term.id, week: wk, room: "", volunteers: names, confirmed: wk < 7,
        notes: wk === 7 ? "Snack: crackers, no nuts." : "", demo: true });
    }
  }

  function mockJcKey(v) { return String(v || "").replace(/\s+/g, " ").trim().toLowerCase(); }
  function mockJcByName(a, b) { const x = mockJcKey(a.name), y = mockJcKey(b.name); return x < y ? -1 : x > y ? 1 : 0; }
  function mockJcLive(list) { return list.filter(function (r) { return !r.deletedAt; }); }
  function mockJcPub(t) {
    return { id: t.id, name: t.name, startDate: t.startDate, endDate: addDaysYmd(t.startDate, 7 * (t.weeks - 1)), weeks: t.weeks,
      sessionsRequired: t.sessionsRequired, questionnaireDueWeek: t.questionnaireDueWeek, classRoom: t.classRoom,
      childcareRoom: t.childcareRoom, status: t.status, demo: !!t.demo };
  }
  function mockJcCurrent(today) {
    const live = mockJcDb.terms.filter(function (t) { return t.status === "active"; }).map(mockJcPub);
    const running = live.filter(function (t) { return t.startDate <= today && today <= addDaysYmd(t.endDate, 6); })
      .sort(function (a, b) { return a.startDate < b.startDate ? 1 : -1; });
    if (running.length) return running[0];
    const next = live.filter(function (t) { return t.startDate > today; }).sort(function (a, b) { return a.startDate < b.startDate ? -1 : 1; });
    if (next.length) return next[0];
    return live.sort(function (a, b) { return a.startDate < b.startDate ? 1 : -1; })[0] || null;
  }
  function mockJcMonths(ymd, today) {
    if (!ymd || ymd > today) return 0;
    const a = ymd.split("-").map(Number), b = today.split("-").map(Number);
    let m = (b[0] - a[0]) * 12 + (b[1] - a[1]);
    if (b[2] < a[2]) m--;
    return Math.max(0, m);
  }
  function mockJcInterview(s, eligible, today) {
    if (s.joining === "no") return ["not_joining", "Not joining"];
    if (!s.questionnaireReceived) return ["needs_questionnaire", "Needs questionnaire"];
    if (!s.interviewDate) return ["needs_interview_date", "Needs interview date"];
    if (s.interviewDate > today) return ["scheduled", "Interview scheduled"];
    if (s.joining !== "yes") return ["undecided", "Undecided"];
    if (!eligible) return ["needs_sessions", "Needs sessions"];
    return ["ready", "Ready"];
  }

  /** The journeyGet bundle (same shape as jcBundle_; the mock persona is an elder, so every capability is on). */
  function mockJcBundle(me, termId) {
    const db = mockJcDb;
    const today = mockYmd(0);
    const name = function (id) { const p = id ? mockPerson(id) : null; return p ? p.name : ""; };
    const current = mockJcCurrent(today);
    const termRow = termId ? db.terms.filter(function (t) { return t.id === termId; })[0] : (current && db.terms.filter(function (t) { return t.id === current.id; })[0]);
    const can = {};
    ["terms", "schedule", "attendance", "invite", "claimsAdmin", "students", "contact", "interviews", "childcare"].forEach(function (k) { can[k] = true; });
    const anyDemo = ["terms", "weeks", "prospects", "students", "children", "childcare", "volunteers"].some(function (k) {
      return db[k].some(function (r) { return !!r.demo; });
    });
    const out = { ok: true, today: today, can: can, demo: anyDemo, pcSync: false,
      terms: db.terms.map(function (t) { const x = mockJcPub(t); x.current = !!current && current.id === t.id; return x; })
        .sort(function (a, b) { return a.startDate < b.startDate ? 1 : a.startDate > b.startDate ? -1 : 0; }),
      elders: mockPeople.filter(function (p) { return p.active && p.roles.indexOf("elder") !== -1; })
        .map(function (p) { return { id: p.id, name: p.name }; }).sort(mockJcByName),
      term: null, weeks: [], currentWeek: 0, students: [], children: [], attendance: { student: {}, child: {} },
      childcare: [], volunteers: [], prospects: [], dashboard: null };
    out.prospects = mockJcLive(db.prospects).map(function (r) {
      return { id: r.id, name: r.name, phone: r.phone, email: r.email, household: r.household, notes: r.notes, firstSeen: r.firstSeen,
        monthsAt: r.firstSeen ? mockJcMonths(r.firstSeen, today) : null, source: r.source, status: r.status,
        statusByName: name(r.statusBy), statusAt: r.statusAt, claimedBy: r.claimedBy, claimedByName: name(r.claimedBy) || r.claimedByName,
        claimedAt: r.claimedAt, mine: !!r.claimedBy && r.claimedBy === me.id, studentId: r.studentId, demo: !!r.demo, createdAt: r.createdAt };
    }).sort(mockJcByName);
    if (!termRow) return out;
    const T = mockJcPub(termRow);
    out.term = T;
    const nW = T.weeks;
    const students = mockJcLive(db.students).filter(function (s) { return s.termId === termRow.id; }).sort(mockJcByName);
    const sIds = {};
    students.forEach(function (s) { sIds[s.id] = s; });
    const children = mockJcLive(db.children).filter(function (c) { return !!sIds[c.studentId]; }).sort(mockJcByName);
    const cIds = {};
    children.forEach(function (c) { cIds[c.id] = c; });
    const att = { student: {}, child: {} };
    db.att.forEach(function (a) {
      if (a.termId !== termRow.id || !a.present || a.week < 1 || a.week > nW) return;
      if (!(a.type === "child" ? cIds : sIds)[a.personId]) return;
      (att[a.type][a.week] = att[a.type][a.week] || {})[a.personId] = true;
    });
    const countIn = function (m) { return m ? Object.keys(m).length : 0; };
    const enrolled = students.length;
    const ws = mockJcWeekStart(today);
    let held = 0, heldPresent = 0, thisWeek = 0, lastHeld = 0;
    for (let n = 1; n <= nW; n++) {
      const w = db.weeks.filter(function (x) { return x.termId === termRow.id && x.week === n; })[0] || {};
      const date = w.date || addDaysYmd(T.startDate, 7 * (n - 1));
      const status = date < ws ? "done" : date <= addDaysYmd(ws, 6) ? "this_week" : "upcoming";
      const isHeld = date <= today;
      const present = countIn(att.student[n]);
      if (isHeld) { held++; heldPresent += present; lastHeld = n; }
      if (status === "this_week" && !thisWeek) thisWeek = n;
      out.weeks.push({ id: w.id || "", week: n, date: date, status: status, held: isHeld, milestone: w.milestone || "",
        milestoneCore: !!w.milestoneCore, milestoneOwner: w.milestoneOwner || "", teacherId: w.teacherId || "",
        teacherName: name(w.teacherId), chapter: w.chapter || "", chapterTitle: w.chapterTitle || "",
        announcements: w.announcements || "", presentCount: present,
        attendancePct: enrolled && (isHeld || present) ? Math.round(100 * present / enrolled) : null,
        questionnaireDue: n === T.questionnaireDueWeek });
    }
    out.currentWeek = thisWeek || lastHeld || 1;
    Object.keys(att.student).forEach(function (k) { out.attendance.student[k] = Object.keys(att.student[k]); });
    Object.keys(att.child).forEach(function (k) { out.attendance.child[k] = Object.keys(att.child[k]); });
    const remaining = nW - held;
    const dash = { enrolled: enrolled, weeksDone: held, weeksTotal: nW,
      avgAttendance: enrolled && held ? Math.round(100 * heldPresent / (enrolled * held)) : null,
      metRequirement: 0, belowPace: 0, questionnairesIn: 0, questionnairesOut: 0, interviewsScheduled: 0, ready: 0,
      joining: { yes: 0, undecided: 0, no: 0 }, incompleteContact: 0,
      childcare: { unstaffed: [], notCleared: [], unconfirmed: [] }, eligibility: [] };
    out.students = students.map(function (s) {
      let attended = 0;
      for (let k = 1; k <= nW; k++) if (att.student[k] && att.student[k][s.id]) attended++;
      const eligible = attended >= T.sessionsRequired;
      const pace = eligible ? "met" : attended + remaining < T.sessionsRequired ? "below"
        : attended + remaining === T.sessionsRequired ? "at_risk" : "on_track";
      const st = mockJcInterview(s, eligible, today);
      const o = { id: s.id, name: s.name, source: s.source, prospectId: s.prospectId, pcProfile: !!s.pcProfile, demo: !!s.demo,
        complete: !!(s.phone && s.email), attended: attended, rate: held ? Math.round(100 * attended / held) : null,
        eligible: eligible, pace: pace, phone: s.phone, email: s.email, household: s.household,
        missing: [s.phone ? "" : "phone", s.email ? "" : "email"].filter(Boolean),
        children: children.filter(function (c) { return c.studentId === s.id; }).map(function (c) { return { id: c.id, name: c.name, age: c.age }; }),
        questionnaireReceived: !!s.questionnaireReceived, questionnaireDate: s.questionnaireDate, bgStatus: s.bgStatus, bgDate: s.bgDate,
        interviewElderId: s.interviewElderId, interviewElderName: name(s.interviewElderId), interviewLocation: s.interviewLocation,
        interviewDate: s.interviewDate, interviewTime: s.interviewTime, joining: s.joining, notes: s.notes,
        interviewStatus: st[0], interviewStatusLabel: st[1],
        daysOut: s.interviewDate ? Math.round((new Date(s.interviewDate + "T00:00:00Z") - new Date(today + "T00:00:00Z")) / MOCK_DAY) : null };
      if (eligible) dash.metRequirement++;
      if (pace === "below") dash.belowPace++;
      if (!o.complete) dash.incompleteContact++;
      dash.eligibility.push({ studentId: s.id, name: s.name, attended: attended, required: T.sessionsRequired, eligible: eligible, pace: pace });
      if (o.questionnaireReceived) dash.questionnairesIn++; else dash.questionnairesOut++;
      if (o.interviewDate) dash.interviewsScheduled++;
      if (st[0] === "ready") dash.ready++;
      dash.joining[o.joining === "yes" ? "yes" : o.joining === "no" ? "no" : "undecided"]++;
      return o;
    });
    const vols = mockJcLive(db.volunteers).sort(mockJcByName);
    const volByKey = {};
    vols.forEach(function (v) { volByKey[mockJcKey(v.name)] = v; });
    out.volunteers = vols.map(function (v) {
      return { id: v.id, name: v.name, bgStatus: v.bgStatus, bgDate: v.bgDate, cleared: MOCK_JC_BG_OK.indexOf(v.bgStatus) !== -1,
        demo: !!v.demo, phone: v.phone, email: v.email };
    });
    out.children = children.map(function (c) {
      const s = sIds[c.studentId];
      return { id: c.id, studentId: c.studentId, name: c.name, age: c.age, household: s.household, parentName: s.name, demo: !!c.demo };
    });
    out.childcare = out.weeks.map(function (wk) {
      const r = db.childcare.filter(function (x) { return x.termId === termRow.id && x.week === wk.week; })[0] || { volunteers: [] };
      const volunteers = r.volunteers.filter(Boolean).map(function (nm) {
        const v = volByKey[mockJcKey(nm)];
        return { name: nm, volunteerId: v ? v.id : "", bgStatus: v ? v.bgStatus : "",
          match: !v ? "unmatched" : MOCK_JC_BG_OK.indexOf(v.bgStatus) !== -1 ? "cleared" : "not_cleared" };
      });
      const c = { week: wk.week, date: wk.date, status: wk.status, room: r.room || T.childcareRoom, volunteers: volunteers,
        confirmed: !!r.confirmed, notes: r.notes || "", kidsIn: countIn(att.child[wk.week]), warnings: [] };
      if (wk.status !== "done") {
        if (!volunteers.length) { c.warnings.push("unstaffed"); dash.childcare.unstaffed.push(wk.week); }
        volunteers.forEach(function (v) {
          if (v.match !== "cleared") { c.warnings.push(v.match); dash.childcare.notCleared.push({ week: wk.week, name: v.name, match: v.match }); }
        });
        if (volunteers.length && !c.confirmed) dash.childcare.unconfirmed.push(wk.week);
      }
      return c;
    });
    out.dashboard = dash;
    return out;
  }

  /** Journey Class actions (elder personas only, like the server). Validation mirrors the server's main rules. */
  function mockJc(body) {
    const me = mockAuth(body);
    if (!me) return { ok: false, error: "signed-out", message: "Please sign in again." };
    if (!mockHas(me.roles, ["elder"])) return { ok: false, error: "forbidden", message: "Journey Class is for elders." };
    if (!mockJcDb) mockJcSeed();
    const db = mockJcDb;
    const today = mockYmd(0);
    const now = new Date().toISOString();
    const bad = function (message, field) { return { ok: false, error: "validation-error", message: message, field: field }; };
    const gone = function (message) { return { ok: false, error: "not-found", message: message }; };
    const str = function (v) { return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""; };
    const find = function (list, id) { return mockJcLive(list).filter(function (r) { return r.id === id; })[0] || null; };
    const termOf = function (id) { return db.terms.filter(function (t) { return t.id === id; })[0] || null; };
    const viewTerm = typeof body.termId === "string" && termOf(body.termId) ? body.termId : "";
    const ARCHIVED = "This term is archived. Restore it (Edit term › Active) to make changes.";
    const reply = function (termId, extra) { return Object.assign(mockJcBundle(me, termId), extra || {}); };
    const a = body.action;
    if (a === "journeyGet") {
      if (body.termId && !termOf(body.termId)) return gone("That term was not found.");
      return mockJcBundle(me, body.termId || "");
    }
    if (a === "jcSaveTerm") {
      const isNew = !body.id;
      const t = isNew ? { id: mockJcId("term"), status: "active", demo: false, classRoom: "", childcareRoom: "" } : termOf(body.id);
      if (!t) return gone("That term was not found.");
      if (isNew || body.name !== undefined) { if (!str(body.name)) return bad("Give the term a name, like “Spring 2027”.", "name"); }
      if ((isNew || body.startDate !== undefined) && !YMD_RE.test(String(body.startDate || ""))) return bad("Pick the date of the first class.", "startDate");
      const weeks = body.weeks || t.weeks || 8;
      if (weeks < 1 || weeks > 16) return bad("Weeks must be a whole number from 1 to 16.", "weeks");
      const req = body.sessionsRequired || Math.min(t.sessionsRequired || 5, weeks);
      const q = body.questionnaireDueWeek || Math.min(t.questionnaireDueWeek || 7, weeks);
      if (req > weeks) return bad("Sessions required can’t be more than the weeks in the term.", "sessionsRequired");
      if (q > weeks) return bad("The questionnaire due week must be one of the term’s weeks.", "questionnaireDueWeek");
      const oldStart = t.startDate;
      if (body.name !== undefined) t.name = str(body.name);
      if (body.startDate !== undefined) t.startDate = body.startDate;
      t.weeks = weeks; t.sessionsRequired = req; t.questionnaireDueWeek = q;
      if (body.classRoom !== undefined) t.classRoom = str(body.classRoom);
      if (body.childcareRoom !== undefined) t.childcareRoom = str(body.childcareRoom);
      if (body.status === "active" || body.status === "archived") t.status = body.status;
      if (isNew) db.terms.push(t);
      else if (oldStart && oldStart !== t.startDate) {
        db.weeks.forEach(function (w) {
          if (w.termId === t.id && w.date === addDaysYmd(oldStart, 7 * (w.week - 1))) w.date = addDaysYmd(t.startDate, 7 * (w.week - 1));
        });
      }
      mockJcEnsureWeeks(t);
      return reply(t.id);
    }
    if (a === "jcSaveWeek") {
      const w = db.weeks.filter(function (x) { return x.id === body.id; })[0];
      const t = w ? termOf(w.termId) : null;
      if (!w || !t) return gone("That week was not found.");
      if (t.status === "archived") return bad(ARCHIVED);
      if (body.date !== undefined && !YMD_RE.test(String(body.date || ""))) return bad("Pick the class date.", "date");
      ["date", "milestone", "milestoneOwner", "chapter", "chapterTitle", "teacherId"].forEach(function (k) { if (body[k] !== undefined) w[k] = str(body[k]); });
      if (body.announcements !== undefined) w.announcements = String(body.announcements || "").trim().slice(0, 1000);
      if (typeof body.milestoneCore === "boolean") w.milestoneCore = body.milestoneCore;
      return reply(t.id);
    }
    if (a === "jcSaveProspect") {
      const isNew = !body.id;
      const r = isNew ? { id: mockJcId("prospect"), source: "manual", status: "", statusBy: "", statusAt: "", claimedBy: "",
        claimedByName: "", claimedAt: "", studentId: "", demo: false, createdAt: now, phone: "", email: "", household: "", notes: "", firstSeen: "" }
        : find(db.prospects, body.id);
      if (!r) return gone("That person was not found. They may have been removed.");
      if (isNew || body.name !== undefined) {
        const nm = str(body.name);
        if (!nm) return bad("Add their name.", "name");
        if (mockJcLive(db.prospects).some(function (x) { return x !== r && mockJcKey(x.name) === mockJcKey(nm); })) return bad("Someone with that name is already on the list.", "name");
        r.name = nm;
      }
      if (body.email && !EMAIL_RE.test(str(body.email))) return bad("That email doesn’t look right.", "email");
      if (body.firstSeen && body.firstSeen > today) return bad("That date is in the future.", "firstSeen");
      ["phone", "email", "household", "firstSeen"].forEach(function (k) { if (body[k] !== undefined) r[k] = str(body[k]); });
      if (body.notes !== undefined) r.notes = String(body.notes || "").trim().slice(0, 300);
      if (isNew) db.prospects.push(r);
      return reply(viewTerm, { prospectId: r.id });
    }
    if (a === "jcClaimProspect") {
      const r = find(db.prospects, body.id);
      if (!r) return gone("That person was not found. They may have been removed.");
      const held = !!r.claimedBy || !!r.claimedByName;
      const holder = (r.claimedBy && mockRef(r.claimedBy).name) || r.claimedByName || "someone";
      if (body.op === "claim") {
        if (r.claimedBy === me.id) return reply(viewTerm);
        if (held) return bad("Already claimed by " + holder + ".", "id");
        r.claimedBy = me.id; r.claimedByName = ""; r.claimedAt = now;
      } else if (body.op === "unclaim") {
        r.claimedBy = ""; r.claimedByName = ""; r.claimedAt = "";
      } else if (body.op === "assign") {
        const p = mockPerson(body.personId);
        if (!p || !p.active || p.roles.indexOf("elder") === -1) return bad("Pick an active elder.", "personId");
        r.claimedBy = p.id; r.claimedByName = ""; r.claimedAt = now;
      } else return bad("op must be claim, unclaim or assign.", "op");
      return reply(viewTerm);
    }
    if (a === "jcSetProspectStatus") {
      const r = find(db.prospects, body.id);
      if (!r) return gone("That person was not found. They may have been removed.");
      if (["", "going_to_reach_out", "reached_out", "committed", "not_now"].indexOf(body.status) === -1) return bad("Unknown status.", "status");
      if (r.status === body.status) return reply(viewTerm, { prospectId: r.id });
      const extra = { prospectId: r.id };
      let linked = r.studentId ? find(db.students, r.studentId) : null;
      let termId = "";
      if (body.status === "committed") {
        const cur = mockJcCurrent(today);
        const t = viewTerm ? termOf(viewTerm) : cur ? termOf(cur.id) : null;
        if (!t) return bad("Add a Journey Class term first (Schedule › New term).", "termId");
        if (t.status === "archived") return bad(ARCHIVED, "termId");
        termId = t.id;
        if (!linked || linked.termId !== t.id) {
          linked = { id: mockJcId("student"), termId: t.id, prospectId: r.id, name: r.name, phone: r.phone, email: r.email,
            household: r.household, pcProfile: false, source: "prospect", questionnaireReceived: false, questionnaireDate: "",
            bgStatus: "", bgDate: "", interviewElderId: "", interviewLocation: "", interviewDate: "", interviewTime: "",
            joining: "", notes: "", demo: !!r.demo };
          db.students.push(linked);
        }
        r.studentId = linked.id;
        extra.studentId = linked.id;
      } else if (r.status === "committed" && linked) {
        termId = linked.termId;
        const marked = db.att.some(function (x) { return x.type === "student" && x.personId === linked.id && x.present; });
        if (!marked && !linked.questionnaireReceived && !linked.interviewDate) {
          linked.deletedAt = now;
          r.studentId = "";
          extra.studentRemoved = true;
        } else extra.studentKept = true;
      }
      r.status = body.status; r.statusBy = me.id; r.statusAt = now;
      return reply(viewTerm || termId, extra);
    }
    if (a === "jcSaveStudent") {
      const isNew = !body.id;
      const r = isNew ? { id: mockJcId("student"), termId: body.termId, prospectId: "", source: "manual", phone: "", email: "", household: "",
        pcProfile: false, questionnaireReceived: false, questionnaireDate: "", bgStatus: "", bgDate: "", interviewElderId: "",
        interviewLocation: "", interviewDate: "", interviewTime: "", joining: "", notes: "", demo: false } : find(db.students, body.id);
      if (!r) return gone("That student was not found. They may have been removed.");
      const t = termOf(r.termId);
      if (!t) return gone("That term was not found.");
      if (t.status === "archived") return bad(ARCHIVED);
      if (isNew || body.name !== undefined) {
        const nm = str(body.name);
        if (!nm) return bad("Add the student’s name.", "name");
        if (mockJcLive(db.students).some(function (x) { return x !== r && x.termId === t.id && mockJcKey(x.name) === mockJcKey(nm); })) return bad("That name is already on this term’s list.", "name");
        r.name = nm;
      }
      if (body.email && !EMAIL_RE.test(str(body.email))) return bad("That email doesn’t look right.", "email");
      ["phone", "email", "household"].forEach(function (k) { if (body[k] !== undefined) r[k] = str(body[k]); });
      if (typeof body.pcProfile === "boolean") r.pcProfile = body.pcProfile;
      if (isNew) db.students.push(r);
      return reply(t.id, { studentId: r.id });
    }
    if (a === "jcSaveInterview") {
      const r = find(db.students, body.id);
      const t = r ? termOf(r.termId) : null;
      if (!r || !t) return gone("That student was not found. They may have been removed.");
      if (t.status === "archived") return bad(ARCHIVED);
      if (body.interviewTime && !/^\d{2}:\d{2}$/.test(body.interviewTime)) return bad("Pick the interview time, or leave it blank.", "interviewTime");
      ["questionnaireDate", "bgStatus", "bgDate", "interviewElderId", "interviewLocation", "interviewDate", "interviewTime", "joining"].forEach(function (k) {
        if (body[k] !== undefined) r[k] = str(body[k]);
      });
      if (body.notes !== undefined) r.notes = String(body.notes || "").trim().slice(0, 300);
      if (typeof body.questionnaireReceived === "boolean") {
        r.questionnaireReceived = body.questionnaireReceived;
        if (r.questionnaireReceived && !r.questionnaireDate) r.questionnaireDate = today;
        if (!r.questionnaireReceived) r.questionnaireDate = "";
      }
      return reply(t.id, { studentId: r.id });
    }
    if (a === "jcSaveChild") {
      const isNew = !body.id;
      const r = isNew ? { id: mockJcId("child"), studentId: body.studentId, demo: false, age: "" } : find(db.children, body.id);
      if (!r) return gone("That child was not found.");
      const s = find(db.students, r.studentId);
      const t = s ? termOf(s.termId) : null;
      if (!s || !t) return gone("That student was not found. They may have been removed.");
      if (t.status === "archived") return bad(ARCHIVED);
      if (isNew || body.name !== undefined) { if (!str(body.name)) return bad("Add the child’s name.", "name"); r.name = str(body.name); }
      if (body.age !== undefined) r.age = str(body.age).slice(0, 12);
      if (isNew) db.children.push(r);
      return reply(t.id, { childId: r.id });
    }
    if (a === "jcSaveVolunteer") {
      const isNew = !body.id;
      const r = isNew ? { id: mockJcId("volunteer"), phone: "", email: "", bgStatus: "not_started", bgDate: "", demo: false } : find(db.volunteers, body.id);
      if (!r) return gone("That volunteer was not found.");
      if (isNew || body.name !== undefined) {
        const nm = str(body.name);
        if (!nm) return bad("Add the volunteer’s name.", "name");
        if (mockJcLive(db.volunteers).some(function (x) { return x !== r && mockJcKey(x.name) === mockJcKey(nm); })) return bad("A volunteer with that name is already on the list.", "name");
        r.name = nm;
      }
      if (body.email && !EMAIL_RE.test(str(body.email))) return bad("That email doesn’t look right.", "email");
      ["phone", "email", "bgStatus", "bgDate"].forEach(function (k) { if (body[k] !== undefined) r[k] = str(body[k]); });
      if (isNew) db.volunteers.push(r);
      return reply(viewTerm, { volunteerId: r.id });
    }
    if (a === "jcSaveChildcare") {
      const t = termOf(body.termId);
      if (!t) return gone("That term was not found.");
      if (t.status === "archived") return bad(ARCHIVED);
      if (!(body.week >= 1 && body.week <= t.weeks)) return bad("Unknown week.", "week");
      if (body.volunteers !== undefined && (!Array.isArray(body.volunteers) || body.volunteers.length > 3)) return bad("Up to 3 volunteer names.", "volunteers");
      let r = db.childcare.filter(function (x) { return x.termId === t.id && x.week === body.week; })[0];
      if (!r) { r = { id: mockJcId("cc"), termId: t.id, week: body.week, room: "", volunteers: [], confirmed: false, notes: "", demo: false }; db.childcare.push(r); }
      if (body.room !== undefined) r.room = str(body.room);
      if (body.volunteers !== undefined) r.volunteers = body.volunteers.map(str).filter(Boolean);
      if (typeof body.confirmed === "boolean") r.confirmed = body.confirmed;
      if (body.notes !== undefined) r.notes = String(body.notes || "").trim().slice(0, 300);
      return reply(t.id);
    }
    if (a === "jcSetAttendance") {
      const type = body.personType === "child" ? "child" : body.personType === "student" ? "student" : "";
      if (!type) return bad("personType must be student or child.", "personType");
      const t = termOf(body.termId);
      if (!t) return gone("That term was not found.");
      if (t.status === "archived") return bad(ARCHIVED);
      if (!(body.week >= 1 && body.week <= t.weeks)) return bad("Unknown week.", "week");
      if (typeof body.present !== "boolean") return bad("present must be true or false.", "present");
      const students = mockJcLive(db.students).filter(function (s) { return s.termId === t.id; });
      const members = type === "student" ? students : mockJcLive(db.children).filter(function (c) {
        return students.some(function (s) { return s.id === c.studentId; });
      });
      if (!members.some(function (m) { return m.id === body.personId; })) return gone(type === "child" ? "That child isn’t in this term." : "That student isn’t in this term.");
      let r = db.att.filter(function (x) { return x.termId === t.id && x.week === body.week && x.type === type && x.personId === body.personId; })[0];
      if (!r) { r = { termId: t.id, week: body.week, type: type, personId: body.personId }; db.att.push(r); }
      r.present = body.present;
      const ids = {};
      members.forEach(function (m) { ids[m.id] = true; });
      const count = db.att.filter(function (x) { return x.termId === t.id && x.week === body.week && x.type === type && x.present && ids[x.personId]; }).length;
      return { ok: true, termId: t.id, week: body.week, personType: type, personId: body.personId, present: body.present,
        presentCount: count, total: members.length };
    }
    if (a === "jcDelete") {
      const list = { prospect: db.prospects, student: db.students, child: db.children, volunteer: db.volunteers }[body.kind];
      if (!list) return bad("kind must be prospect, student, child or volunteer.", "kind");
      const r = find(list, body.id);
      if (!r) return gone("That was not found. It may already have been removed.");
      let termId = viewTerm;
      if (body.kind === "student" || body.kind === "child") {
        const s = body.kind === "student" ? r : find(db.students, r.studentId);
        const t = s ? termOf(s.termId) : null;
        if (t && t.status === "archived") return bad(ARCHIVED);
        if (t) termId = t.id;
      }
      r.deletedAt = now;
      return reply(termId, { id: r.id });
    }
    return { ok: false, error: "validation-error", message: "Unknown action." };
  }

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
    // Same rule as the server (security batch 1): a plain team "member" views the group but cannot manage it.
    const canManage = function (gid) { return elder || ["leader", "support", "connector"].indexOf(mine[gid] || "") !== -1; };
    const MANAGE_ONLY = { ok: false, error: "forbidden",
      message: "Only the group’s leaders, support leaders and connectors (and elders) can change who is in the group or its guests." };
    const manageErr = function (gid) { return !canSee(gid) ? NOT_YOURS : !canManage(gid) ? MANAGE_ONLY : null; };
    // Giving roles from the family list: elders, or the group's own leader (never support / connector).
    const canAssign = function (gid) { return elder || mine[gid] === "leader"; };
    const forbid = function (message) { return { ok: false, error: "forbidden", message: message }; };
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
        canEditDetails: !g.archivedAt && (elder || mine[g.id] === "leader"), canManage: !g.archivedAt && canManage(g.id),
        canAssignRoles: !g.archivedAt && canAssign(g.id),
        label: isMine ? "My group" : g.name };
    }
    // Team badge: linked + active account + live membership in THIS group (never from the link or the placement alone).
    function teamBadge(x, gid) {
      const acct = x.personId ? mockPerson(x.personId) : null;
      if (!acct || !acct.active) return "";
      const m = members().filter(function (y) { return y.groupId === gid && y.personId === acct.id; })
        .sort(function (a, b) { return MOCK_CG_RANK[a.teamRole] - MOCK_CG_RANK[b.teamRole]; })[0];
      return m ? m.teamRole : "";
    }
    function household(h, withContact, gid) {
      const people = h.people.map(function (x) {
        const o = { name: x.name, child: !!x.child, age: x.age || "" };
        if (withContact) { o.phone = x.phone || ""; o.email = x.email || ""; }
        if (gid) o.teamRole = teamBadge(x, gid);                                   // group screen only
        if (withContact) { o.id = x.id; o.linked = !!(x.personId && mockPerson(x.personId)); }   // managers only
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
      const manage = canManage(g.id);
      const pls = placements().filter(function (p) { return p.groupId === g.id; }).map(function (p) {
        const h = mockCgHouseholds.filter(function (x) { return x.id === p.householdId; })[0];
        return { id: p.id, householdId: p.householdId, status: p.status, addedByName: mockRef(p.addedBy).name, addedAt: p.createdAt,
          household: household(h, manage, g.id) };
      }).sort(function (a, b) { return a.household.name.localeCompare(b.household.name); });
      const gs = guests().filter(function (x) { return x.groupId === g.id; }).map(function (x) {
        const o = guest(x);
        if (!manage) { o.contact = ""; o.note = ""; }
        return o;
      }).sort(function (a, b) { return a.sunday < b.sunday ? 1 : a.sunday > b.sunday ? -1 : 0; });
      return Object.assign({ ok: true, group: summary(g), placements: pls, guests: gs, isAdmin: elder, canManage: manage }, extra || {});
    }
    function publicGuide(r) {
      const o = { id: r.id, kind: r.kind, title: r.title, subtitle: r.subtitle || "", note: r.note || "", order: r.order || 0,
        featured: r.kind === "link" && !!r.featured, createdAt: r.createdAt, updatedAt: r.updatedAt };
      if (r.kind === "page") o.body = r.body;
      else { o.url = r.url; o.needsLink = !r.url; }
      return o;
    }
    const questionLeaders = function () { return members().filter(function (m) { return m.teamRole === "leader" || m.teamRole === "support"; }); };
    const liveQuestions = function () {
      return mockQuestions.filter(function (q) { return !q.deletedAt; }).sort(function (a, b) { return a.sunday < b.sunday ? 1 : -1; });
    };
    const liveGuide = function () { return mockCgGuide.filter(function (r) { return !r.deletedAt; }); };
    const txt = function (v, max) { return String(v == null ? "" : v).replace(/[<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max); };

    switch (body.action) {
      case "cgOverview": {
        const all = liveGroups().map(summary);
        const my = all.filter(function (g) { return g.mine; });
        const featured = liveGuide().filter(function (r) { return r.kind === "link" && r.featured && r.url; })[0];
        const dq = liveQuestions()[0];
        return { ok: true, isAdmin: elder, myGroups: my, groups: elder ? all : my, featured: featured ? publicGuide(featured) : null,
          questions: dq ? { id: dq.id, title: dq.title, passage: dq.passage, sunday: dq.sunday, createdAt: dq.createdAt } : null,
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
        const deniedL = manageErr(g.id);
        if (deniedL) return deniedL;
        const placed = {};
        placements().forEach(function (p) { placed[p.householdId] = p; });
        const list = mockCgHouseholds.map(function (h) {
          const o = household(h, false);
          const p = placed[h.id];
          // Another group's placement: only that group's name (no status, no placement id).
          o.placement = !p ? null : p.groupId === g.id
            ? { placementId: p.id, groupId: p.groupId, groupName: g.name, here: true, status: p.status }
            : { placementId: "", groupId: p.groupId, groupName: live(p.groupId).name, here: false };
          return o;
        }).sort(function (a, b) { return (!!a.placement - !!b.placement) || a.name.localeCompare(b.name); });
        return { ok: true, groupId: g.id, groupName: g.name, households: list, total: list.length,
          available: list.filter(function (x) { return !x.placement; }).length };
      }
      case "cgPlace": {
        const g = live(body.groupId);
        if (!g) return GROUP_GONE;
        const deniedP = manageErr(g.id);
        if (deniedP) return deniedP;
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
        const deniedU = manageErr(p.groupId);
        if (deniedU) return deniedU;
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
          const deniedN = manageErr(g.id);
          if (deniedN) return deniedN;
          x = Object.assign({ id: "mock-gu-" + (++mockSeq), groupId: g.id, status: "new", loggedBy: me.id, createdAt: now, deletedAt: "" }, fields);
          mockCgGuests.push(x);
        } else {
          x = guests().filter(function (y) { return y.id === body.id; })[0];
          if (!x) return { ok: false, error: "not-found", message: "That guest was not found. They may have been deleted." };
          const deniedE = manageErr(x.groupId);
          if (deniedE) return deniedE;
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
        const deniedD = manageErr(x.groupId);
        if (deniedD) return deniedD;
        x.deletedAt = now;
        return detail(live(x.groupId), { id: x.id });
      }
      case "cgSaveGroup": {
        if (!body.id && !elder) return { ok: false, error: "forbidden", message: "Only elders can add groups." };
        const name = txt(body.name, 60);
        if (!name) return bad("Give the group a name.", "name");
        // Existence and permission before the name check (security batch 1), like the server.
        let g = null;
        if (body.id) {
          g = live(body.id);
          if (!g) return GROUP_GONE;
          if (!(elder || mine[g.id] === "leader")) return { ok: false, error: "forbidden", message: "Only elders and the group’s leader can change the group’s name and meeting details." };
        }
        if (liveGroups().some(function (x) { return x.id !== body.id && x.name.toLowerCase() === name.toLowerCase(); })) {
          return bad("Another group already has that name.", "name");
        }
        if (!g) {
          g = { id: "mock-group-" + (++mockSeq), name: name, meets: txt(body.meets, 80), area: txt(body.area, 80),
            order: mockCgGroups.reduce(function (m, x) { return Math.max(m, x.order); }, 0) + 1, archivedAt: "" };
          mockCgGroups.push(g);   // starts empty: no membership for the creator
        } else {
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
      case "cgLinkHouseholdPerson": {
        if (!elder) return ADMIN_ONLY;
        const hp = mockCgPerson(body.householdPersonId);
        if (!hp) return { ok: false, error: "not-found", message: "That person was not found on the church list." };
        if (!body.personId) { hp.personId = ""; return { ok: true, householdPersonId: hp.id, linked: false }; }
        if (hp.child || parseInt(hp.age, 10) < 18) return bad("Children don’t get hub accounts or roles.", "householdPersonId");
        const acct = mockPerson(body.personId);
        if (!acct) return { ok: false, error: "not-found", message: "That hub account was not found." };
        if (!acct.active) return bad("Their hub account is turned off. An elder can turn it back on in Admin.", "personId");
        hp.personId = acct.id;
        return { ok: true, householdPersonId: hp.id, linked: true };
      }
      case "cgSetFamilyRole": {
        const g = live(body.groupId);
        if (!g) return GROUP_GONE;
        if (["leader", "support", "connector", "member", "none"].indexOf(body.teamRole) === -1) {
          return bad("Role must be leader, support, connector, member or none.", "teamRole");
        }
        const role = body.teamRole;
        const denied = manageErr(g.id);
        if (denied) return denied;
        if (!canAssign(g.id)) return forbid("Only elders and the group’s leader can give people a role in the group.");
        if (!elder && role === "leader") return forbid("Only elders can make someone a leader, or change a leader.");
        const hp = mockCgPerson(body.householdPersonId);
        const placedHere = !!hp && placements().some(function (pl) { return pl.groupId === g.id && pl.householdId === hp.householdId; });
        if (!placedHere) return bad("That person is not in this group’s family list.", "householdPersonId");
        if (hp.child || parseInt(hp.age, 10) < 18) return bad("Children don’t get hub accounts or roles.", "householdPersonId");
        const done = function (account, granted) { return detail(g, { account: account, grantedAreaRole: granted }); };
        const email = String(hp.email || "").trim().toLowerCase();
        let acct = hp.personId ? mockPerson(hp.personId) : null;
        let how = "linked";
        if (!acct) {
          if (!email) return role === "none" ? done("none", false) : bad("There is no email for them on the church list. Ask an elder to link their hub account.", "householdPersonId");
          const sharing = mockCgHouseholds.reduce(function (n, h) {
            return n + h.people.filter(function (y) { return String(y.email || "").trim().toLowerCase() === email; }).length;
          }, 0);
          if (sharing > 1) return role === "none" ? done("none", false) : bad("That email is shared by more than one person on the church list. Ask an elder to link their hub account.", "householdPersonId");
          acct = mockPeople.filter(function (y) { return y.email.toLowerCase() === email; })[0] || null;
          how = acct ? "existing" : "created";
        }
        if (!acct && role === "none") return done("none", false);
        if (acct && !acct.active && role !== "none") return forbid("Their hub account is turned off. An elder can turn it back on in Admin.");
        if (acct && !elder) {
          if (acct.id === me.id) return forbid("You can’t change your own role. Ask an elder.");
          if (acct.roles.indexOf("elder") !== -1) return forbid("Elders’ roles can only be changed by an elder.");
          if (members().some(function (m) { return m.groupId === g.id && m.personId === acct.id && m.teamRole === "leader"; })) {
            return forbid("Only elders can make someone a leader, or change a leader.");
          }
        }
        if (!acct) {
          const nameKey = hp.name.trim().toLowerCase();
          const linkedIds = {};
          mockCgHouseholds.forEach(function (h) { h.people.forEach(function (y) { if (y.personId) linkedIds[y.personId] = true; }); });
          if (mockPeople.some(function (y) { return y.active && !linkedIds[y.id] && y.name.toLowerCase() === nameKey; })) {
            if (!elder) return Object.assign(forbid("There’s already a hub account with this name; ask an elder to link it."), { duplicateName: true });
            return Object.assign(bad("There’s already a hub account with this name. Use “Link to hub account” to connect it.", "householdPersonId"), { duplicateName: true });
          }
        }
        let live1 = acct ? members().filter(function (m) { return m.groupId === g.id && m.personId === acct.id; }) : [];
        if (!elder && role !== "none" && !live1.length) {
          const hourAgo = Date.now() - 60 * 60 * 1000;
          const recent = mockCgMembers.filter(function (m) { return m.createdBy === me.id && m.createdMs > hourAgo; }).length;
          if (recent >= 10) return { ok: false, error: "rate-limited", retryAfterSec: 600,
            message: "You’ve given a lot of roles in the last hour. Please wait a little and try again." };
        }
        let granted = false;
        if (!acct) {
          acct = { id: "mock-person-" + (++mockSeq), name: hp.name, email: email, roles: ["group_leader"], active: true,
            assignmentEmails: true, createdAt: now, updatedAt: now, devices: [] };
          mockPeople.push(acct);
          granted = true;
        } else if (role !== "none" && !mockHas(acct.roles, ["elder", "group_leader"])) {
          acct.roles = acct.roles.concat(["group_leader"]);
          granted = true;
        }
        if (role !== "none" && !hp.personId) hp.personId = acct.id;
        live1 = members().filter(function (m) { return m.groupId === g.id && m.personId === acct.id; });
        if (role === "none") live1.forEach(function (m) { m.removedAt = now; });
        else if (live1.length) live1[0].teamRole = role;
        else mockCgMembers.push({ id: "mock-cgm-" + (++mockSeq), groupId: g.id, personId: acct.id, teamRole: role, removedAt: "",
          createdBy: me.id, createdMs: Date.now() });
        return done(how, granted);
      }
      case "cgListGuide": {
        const rows = liveGuide().map(publicGuide);
        return { ok: true, canEdit: elder, questions: liveQuestions().map(mockClone),
          questionsEmail: elder ? { count: questionLeaders().length, groups: liveGroups().map(function (x) { return x.name; }) } : undefined,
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
      case "cgSaveQuestions": {
        if (!elder) return ADMIN_ONLY;
        const title = txt(body.title, 120);
        const passage = txt(body.passage, 200);
        const text = String(body.body || "").replace(/\r\n?/g, "\n").trim().slice(0, 20000);
        if (!YMD_RE.test(String(body.sunday || ""))) return bad("Pick the sermon date.", "sunday");
        if (!passage) return bad("Add the passage.", "passage");
        if (!title) return bad("Add the sermon title.", "title");
        if (!text) return bad("Paste the questions.", "body");
        const same = liveQuestions().filter(function (q) { return q.sunday === body.sunday && q.id !== body.id; })[0];
        if (same) return bad("Questions for that date are already posted.", "sunday");
        let q = body.id ? liveQuestions().filter(function (x) { return x.id === body.id; })[0] : null;
        if (body.id && !q) return { ok: false, error: "not-found", message: "Those questions were not found. They may have been deleted." };
        if (!q) { q = { id: "mock-dq-" + (++mockSeq), kind: "questions", createdAt: now, deletedAt: "" }; mockQuestions.push(q); }
        Object.assign(q, { title: title, passage: passage, sunday: body.sunday, preacher: txt(body.preacher, 120), body: text });
        // The live server would email leaders here (first post only, and only when asked).
        return { ok: true, item: mockClone(q), emailed: !body.id && body.email === true ? questionLeaders().length : 0, emailFailed: 0, emailPaused: false };
      }
      case "cgDeleteQuestions": {
        if (!elder) return ADMIN_ONLY;
        const q = liveQuestions().filter(function (x) { return x.id === body.id; })[0];
        if (!q) return { ok: false, error: "not-found", message: "Those questions were not found. They may have been deleted." };
        q.deletedAt = now;
        return { ok: true, id: q.id };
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

  /* ---- Shepherding mock (?mock=1, elder persona): the same made-up demo families as seedShepherdingDemo in Code.gs, and a
       port of the server's rotation (weekIdx / lastListed / due / computeWeek / careOf) and of shSetCare_'s rules ---- */

  const MOCK_SH = { anchor: "2026-09-28", groups: 9, perWeek: 10 };   // the reference page's config defaults
  let mockShDb = null;

  function mockShSunday(ymd) { return addDaysYmd(ymd, -new Date(ymd + "T00:00:00Z").getUTCDay()); }
  function mockShDays(a, b) { return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / MOCK_DAY); }
  function mockShPad(n) { return ("0" + n).slice(-2); }

  function mockShSeed() {
    const today = mockYmd(0);
    const prevKey = addDaysYmd(mockShSunday(today), -7);
    const db = { today: today, fams: [], weeks: {}, care: {}, recent: [], notes: [], prayers: [], cands: [], invites: {} };
    for (let i = 0; i < 27; i++) {
      const num = mockShPad(i + 1), fid = "mock-sh-fam-" + num;
      const people = [{ id: fid + "A", name: "Demo Adult " + num + "A", child: false, phone: "555-01" + mockShPad(i), email: "demo.adult" + num + "a@example.org" }];
      if (i % 2 === 0) {
        people.push({ id: fid + "B", name: "Demo Adult " + num + "B", child: false, phone: i % 4 === 0 ? "" : "555-01" + mockShPad(i + 50),
          email: i % 3 === 0 ? "" : "demo.adult" + num + "b@example.org" });
      }
      const kids = i % 3 === 0 ? 2 : i % 3 === 1 ? 1 : 0;
      for (let k = 0; k < kids; k++) people.push({ id: fid + "K" + k, name: "Demo Child " + num + String.fromCharCode(67 + k), child: true, phone: "", email: "" });
      db.fams.push({ id: fid, name: "Demo Family " + num, group: Math.floor(i * MOCK_SH.groups / 27), order: i, primaryId: fid + "A", people: people });
    }
    const famId = function (i) { return db.fams[i].id; };
    db.weeks[prevKey] = { families: db.fams.slice(0, 10).map(function (f) { return f.id; }), carried: [] };
    const care = function (i, o) {
      db.care[famId(i)] = Object.assign({ cycleKey: prevKey, status: "", elderId: "", elderName: "", lastReached: "", prevReached: "",
        lastReachedById: "", lastReachedByName: "", followup: false, followupNote: "", followupById: "", followupByName: "", resolvedById: "" }, o);
    };
    care(0, { status: "reached", elderName: "Demo Elder One", lastReached: addDaysYmd(prevKey, 2), lastReachedByName: "Demo Elder One" });
    care(1, { status: "reached", elderName: "Demo Elder Two", lastReached: addDaysYmd(prevKey, 3), lastReachedByName: "Demo Elder Two" });
    care(2, { status: "claimed", elderName: "Demo Elder Two" });
    care(3, { followup: true, followupNote: "Demo: call back about a made-up errand", followupByName: "Demo Elder One" });
    care(7, { status: "claimed", elderName: "Demo Elder One" });
    care(14, { lastReached: addDaysYmd(today, -40), lastReachedByName: "Demo Elder Two" });
    [[5, "Demo Adult 06A", 5, "Demo request: a made-up prayer need, only here to show the screen."],
      [12, "Demo Adult 13A", 3, "Demo request: another made-up need."], [12, "Demo Adult 13B", 20, "Demo request: an older made-up need."],
      [8, "Demo Adult 09A", 45, "Demo request: too old to show on the card."]].forEach(function (x) {
      db.recent.push({ familyId: famId(x[0]), name: x[1], date: addDaysYmd(today, -x[2]), text: x[3] });
    });
    [[4, "Demo note: talked after church about a made-up job change.", "note", true, "sent", 6],
      [4, "Demo note: dashboard-only reminder, nothing real.", "note", false, "dashboard", 2],
      [3, "Follow-up: Demo: call back about a made-up errand", "followup", true, "queued", 1]].forEach(function (x) {
      db.notes.push({ id: "mock-sh-note-" + (++mockSeq), familyId: famId(x[0]), personId: famId(x[0]) + "A", text: x[1], kind: x[2], byId: "",
        byName: "Demo Elder One", toPC: x[3], status: x[4], createdAt: mockIso(x[5]) });
    });
    [[6, "Demo prayer: a made-up request for the prayer team.", "queued", 1], [9, "Demo prayer: an older made-up request, already passed on.", "sent", 8]].forEach(function (x) {
      db.prayers.push({ id: "mock-sh-prayer-" + (++mockSeq), familyId: famId(x[0]), personId: famId(x[0]) + "A", text: x[1], byId: "",
        byName: "Demo Elder Two", status: x[2], createdAt: mockIso(x[3]) });
    });
    ["One", "Two", "Three", "Four", "Five", "Six"].forEach(function (w, c) {
      const id = "mock-sh-cand-" + (c + 1);
      db.cands.push({ id: id, name: "Demo Attender " + w, since: addDaysYmd(today, -(200 + c * 95)), household: c % 2 ? "" : "Demo Household " + (c + 1),
        phone: c === 2 ? "" : "555-01" + mockShPad(80 + c), email: c === 3 ? "" : "demo.attender" + (c + 1) + "@example.org" });
      if (c === 1 || c === 4) db.invites[id] = { status: c === 1 ? "invited" : "coming", byId: "", byName: c === 1 ? "Demo Elder Two" : "Demo Elder One", updatedAt: mockIso(c) };
    });
    return db;
  }

  /** The server's rotation, over the mock db (no start-week override in the mock). */
  function mockShCtx(db) {
    const sun = mockShSunday(db.today);
    const n = MOCK_SH.groups;
    const keys = function () { return Object.keys(db.weeks).sort(); };
    const weekIdx = function () { const w = Math.round(mockShDays(MOCK_SH.anchor, sun) / 7); return ((w % n) + n) % n; };
    const lastListed = function (id, upto) {
      let k = "";
      keys().forEach(function (w) { if ((!upto || w <= upto) && db.weeks[w].families.indexOf(id) !== -1) k = w; });
      return k;
    };
    const due = function (f) { const l = lastListed(f.id, ""); return l ? addDaysYmd(l, 7 * n) : addDaysYmd(MOCK_SH.anchor, 7 * (f.group || 0)); };
    const turnSun = function (f) { return addDaysYmd(sun, -7 * ((((weekIdx() - f.group) % n) + n) % n)); };
    const careOf = function (f) {
      const raw = db.care[f.id] || null;
      const key = lastListed(f.id, sun) || turnSun(f);
      const cur = !!raw && raw.cycleKey === key;
      return { raw: raw, key: key, status: cur ? raw.status : "", elderId: cur ? raw.elderId : "", elderName: cur ? raw.elderName : "",
        followup: !!raw && !!raw.followup };
    };
    const computeWeek = function (key) {
      let prevKey = "";
      keys().forEach(function (w) { if (w < key) prevKey = w; });
      if (!prevKey) { const g = weekIdx(); return { families: db.fams.filter(function (f) { return f.group === g; }).map(function (f) { return f.id; }), carried: [] }; }
      const prev = db.weeks[prevKey];
      const claimed = function (id) { const c = db.care[id]; return !!c && c.cycleKey === prevKey && (c.status === "claimed" || c.status === "reached"); };
      const carried = prev.families.filter(function (id) { return !claimed(id); }).slice(0, MOCK_SH.perWeek);
      const pool = db.fams.filter(function (f) { return prev.families.indexOf(f.id) === -1; }).sort(function (a, b) {
        const da = due(a), dbb = due(b);
        return da < dbb ? -1 : da > dbb ? 1 : (a.group - b.group) || (a.order - b.order);
      });
      return { families: carried.concat(pool.slice(0, Math.max(0, MOCK_SH.perWeek - carried.length)).map(function (f) { return f.id; })), carried: carried };
    };
    return { sun: sun, weekIdx: weekIdx, careOf: careOf, computeWeek: computeWeek,
      ensure: function () { if (!db.weeks[sun]) db.weeks[sun] = computeWeek(sun); } };
  }

  function mockShWho(id, name) {
    const p = id ? mockPerson(id) : null;
    return p ? firstName(p.name) : (name || (id ? "someone" : ""));
  }

  /**
   * "Needs attention" fixture (the server computes the real one from timestamps). Same made-up story as the demo seed:
   * four families and two Journey candidates, most overdue first. ?mock=1&att=empty shows the empty state.
   */
  function mockShAttention(db) {
    if (params.get("att") === "empty") return { total: 0, cap: 25, items: [] };
    const f = function (i) { return db.fams[i]; };
    const items = [
      { kind: "family", id: f(2).id, name: f(2).name, reasonCode: "quiet", overdueDays: 18, reason: "Never contacted since they joined the list (60 days)",
        also: ["claimed 18 days, not reached"], lastBy: "", lastAt: "" },
      { kind: "family", id: f(10).id, name: f(10).name, reasonCode: "quiet", overdueDays: 18, reason: "Never contacted since they joined the list (60 days)",
        also: [], lastBy: "", lastAt: "" },
      { kind: "family", id: f(3).id, name: f(3).name, reasonCode: "followup", overdueDays: 6, reason: "Follow-up flagged 20 days ago and still open",
        also: [], lastBy: "Demo Elder One", lastAt: mockIso(1) },
      { kind: "family", id: f(16).id, name: f(16).name, reasonCode: "quiet", overdueDays: 8, reason: "No contact in 50 days",
        also: [], lastBy: "Demo Elder One", lastAt: addDaysYmd(db.today, -50) },
      { kind: "candidate", id: db.cands[1].id, name: db.cands[1].name, reasonCode: "stalled", overdueDays: 5, reason: "Journey Class: “Invited” for 35 days",
        also: [], lastBy: "Demo Elder Two", lastAt: mockIso(35) },
      { kind: "candidate", id: db.cands[0].id, name: db.cands[0].name, reasonCode: "stalled", overdueDays: 15, reason: "Journey Class: “Not invited” for 45 days",
        also: [], lastBy: "", lastAt: "" }
    ];
    items.sort(function (a, b) { return b.overdueDays - a.overdueDays; });
    return { total: items.length, cap: 25, items: items };
  }

  function mockShBundle(me, ctx) {
    const db = mockShDb;
    const wk = db.weeks[ctx.sun];
    const cutoff = addDaysYmd(db.today, -30);
    const personName = function (fam, id) { const x = fam.people.filter(function (p) { return p.id === id; })[0]; return x ? x.name : ""; };
    const families = db.fams.map(function (f) {
      const c = ctx.careOf(f), raw = c.raw || {};
      const notes = db.notes.filter(function (x) { return x.familyId === f.id; }).sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; });
      const recent = db.recent.filter(function (r) { return r.familyId === f.id && r.date >= cutoff; })
        .sort(function (a, b) { return a.date < b.date ? 1 : -1; }).map(function (r) { return { date: r.date, name: r.name, text: r.text }; });
      return { id: f.id, name: f.name, group: f.group, order: f.order, primaryId: f.primaryId,
        people: f.people.map(function (p) { return { id: p.id, name: p.name, child: p.child, phone: p.phone, email: p.email }; }),
        status: c.status, elder: c.status ? mockShWho(c.elderId, c.elderName) : "", mine: !!c.status && !!c.elderId && c.elderId === me.id,
        followup: c.followup, followupNote: c.followup ? raw.followupNote : "",
        followupBy: c.followup ? mockShWho(raw.followupById, raw.followupByName) : "",
        lastReached: raw.lastReached || "", lastReachedBy: raw.lastReached ? mockShWho(raw.lastReachedById, raw.lastReachedByName) : "",
        recentPrayer: recent, noteCount: notes.length,
        notes: notes.slice(0, 5).map(function (x) {
          return { id: x.id, by: mockShWho(x.byId, x.byName), about: firstName(personName(f, x.personId)), createdAt: x.createdAt, kind: x.kind,
            toPC: x.toPC, status: x.status, text: x.text };
        }),
        inWeek: wk.families.indexOf(f.id) !== -1, carried: wk.carried.indexOf(f.id) !== -1 };
    });
    const famById = {};
    db.fams.forEach(function (f) { famById[f.id] = f; });
    const dow = new Date(db.today + "T00:00:00Z").getUTCDay();
    return { ok: true, demo: true, pc: { sync: false, push: false }, today: db.today,
      can: { view: true, care: true, notes: true, prayer: true, invites: true, contact: true },
      me: { id: me.id, name: firstName(me.name) },
      elders: mockPeople.filter(function (p) { return p.active && p.roles.indexOf("elder") !== -1; })
        .map(function (p) { return { id: p.id, name: firstName(p.name) }; }).sort(function (a, b) { return a.name < b.name ? -1 : 1; }),
      config: { anchor: MOCK_SH.anchor, groups: MOCK_SH.groups, perWeek: MOCK_SH.perWeek },
      week: { key: ctx.sun, end: addDaysYmd(ctx.sun, 6), families: wk.families.slice(), carried: wk.carried.slice(), lateWeek: dow >= 4 },
      families: families,
      prayer: db.prayers.slice().sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; }).slice(0, 40).map(function (r) {
        const f = famById[r.familyId];
        return { id: r.id, familyId: r.familyId, familyName: f.name, personName: personName(f, r.personId), by: mockShWho(r.byId, r.byName),
          createdAt: r.createdAt, text: r.text, status: r.status };
      }),
      candidates: db.cands.map(function (c) {
        const iv = db.invites[c.id] || {};
        return { id: c.id, name: c.name, since: c.since, household: c.household, phone: c.phone, email: c.email, status: iv.status || "",
          by: iv.status ? mockShWho(iv.byId, iv.byName) : "", updatedAt: iv.status ? iv.updatedAt : "" };
      }).sort(function (a, b) { return a.since < b.since ? -1 : 1; }),
      attention: mockShAttention(db) };
  }

  /** Shepherding actions (elder personas only, like the server). &fail=care makes shSetCare answer busy (to see the error toast). */
  function mockSh(body) {
    const me = mockAuth(body);
    if (!me) return { ok: false, error: "signed-out", message: "Please sign in again." };
    if (!mockHas(me.roles, ["elder"])) return { ok: false, error: "forbidden", message: "Shepherding is for elders." };
    if (!mockShDb) mockShDb = mockShSeed();
    const db = mockShDb;
    const ctx = mockShCtx(db);
    ctx.ensure();
    const bad = function (message, field) { return { ok: false, error: "validation-error", message: message, field: field }; };
    const a = body.action;
    if (a === "shepherdingGet") return mockShBundle(me, ctx);
    const fam = db.fams.filter(function (f) { return f.id === body.familyId; })[0];
    const gone = { ok: false, error: "not-found", message: "That family was not found. They may have been removed." };
    if (a === "shSetCare") {
      if (params.get("fail") === "care") return { ok: false, error: "busy", message: "The hub is busy. Please try again in a moment." };
      if (["claim", "release", "reached", "undo", "flag", "resolve"].indexOf(body.op) === -1) return bad("op must be claim, release, reached, undo, flag or resolve.", "op");
      if (!fam) return gone;
      const c = ctx.careOf(fam);
      const holder = mockShWho(c.elderId, c.elderName) || "someone";
      const out = function () { return mockShBundle(me, ctx); };
      let patch = null;
      if (body.op === "claim") {
        if (c.status === "claimed") return c.elderId === me.id ? out() : bad("Already claimed by " + holder + ".", "familyId");
        if (c.status === "reached") return bad(holder + " already reached out this round.", "familyId");
        patch = { status: "claimed", elderId: me.id, elderName: "" };
      } else if (body.op === "release") {
        if (!c.status) return out();
        if (c.status === "reached") return bad("They were already reached. Use “Undo reached” first.", "familyId");
        if (c.elderId !== me.id) return { ok: false, error: "forbidden", message: "Only " + holder + " can release this family." };
        patch = { status: "", elderId: "", elderName: "" };
      } else if (body.op === "reached") {
        if (c.status === "reached") return out();
        if (!c.status) return bad("Tap “I’ll reach out” first.", "familyId");
        if (c.elderId !== me.id) return { ok: false, error: "forbidden", message: "Only " + holder + " can mark this family reached." };
        patch = { status: "reached", prevReached: (c.raw && c.raw.lastReached) || "", elderId: me.id, elderName: "", lastReached: db.today,
          lastReachedById: me.id, lastReachedByName: "" };
      } else if (body.op === "undo") {
        if (c.status !== "reached") return out();
        patch = { status: "claimed", lastReached: (c.raw && c.raw.prevReached) || "" };
      } else if (body.op === "flag") {
        if (c.followup) return out();
        const note = String(body.note || "").replace(/\s+/g, " ").trim().slice(0, 140);
        patch = { followup: true, followupNote: note, followupById: me.id, followupByName: "" };
        if (note) {
          const pid = fam.people.filter(function (p) { return p.id === body.personId; })[0] || fam.people.filter(function (p) { return p.id === fam.primaryId; })[0] || fam.people[0];
          db.notes.push({ id: "mock-sh-note-" + (++mockSeq), familyId: fam.id, personId: pid.id, text: "Follow-up: " + note, kind: "followup",
            byId: me.id, byName: "", toPC: true, status: "queued", createdAt: new Date().toISOString() });
        }
      } else {
        if (!c.followup) return out();
        patch = { followup: false, followupNote: "", resolvedById: me.id };
      }
      const base = c.raw && c.raw.cycleKey === c.key ? c.raw : Object.assign({}, c.raw || {}, { status: "", elderId: "", elderName: "" });
      db.care[fam.id] = Object.assign({ lastReached: "", prevReached: "", lastReachedById: "", lastReachedByName: "", followup: false,
        followupNote: "", followupById: "", followupByName: "", resolvedById: "" }, base, { cycleKey: c.key }, patch);
      return out();
    }
    if (a === "shSaveNote" || a === "shSavePrayer") {
      if (!fam) return gone;
      const isNote = a === "shSaveNote";
      const text = typeof body.text === "string" ? body.text.trim().slice(0, 1000) : "";
      if (!text) return bad(isNote ? "Write the note first." : "Write the request first.", "text");
      const list = isNote ? fam.people.filter(function (p) { return p.id === body.personId; })[0] || fam.people.filter(function (p) { return p.id === fam.primaryId; })[0] || fam.people[0]
        : fam.people.filter(function (p) { return p.id === body.personId; })[0] || fam.people[0];
      if (isNote) {
        const toPC = body.toPC === true;
        db.notes.push({ id: "mock-sh-note-" + (++mockSeq), familyId: fam.id, personId: list.id, text: text, kind: "note", byId: me.id, byName: "",
          toPC: toPC, status: toPC ? "queued" : "dashboard", createdAt: new Date().toISOString() });
      } else {
        db.prayers.push({ id: "mock-sh-prayer-" + (++mockSeq), familyId: fam.id, personId: list.id, text: text, byId: me.id, byName: "",
          status: "queued", createdAt: new Date().toISOString() });
      }
      return mockShBundle(me, ctx);
    }
    if (a === "shSetInvite") {
      const cand = db.cands.filter(function (c) { return c.id === body.candidateId; })[0];
      if (!cand) return { ok: false, error: "not-found", message: "That person was not found. They may have been removed." };
      if (typeof body.status !== "string" || (body.status && ["invited", "coming", "notnow"].indexOf(body.status) === -1)) {
        return bad("Status must be invited, coming, notnow or blank.", "status");
      }
      if (body.status) db.invites[cand.id] = { status: body.status, byId: me.id, byName: "", updatedAt: new Date().toISOString() };
      else delete db.invites[cand.id];
      return mockShBundle(me, ctx);
    }
    return { ok: false, error: "validation-error", message: "Unknown action." };
  }

  /* ---- Preaching mock (?mock=1, elder persona): made-up preachers and passages, Sundays built around today so the
       "Next sermon" card always has something to show. &empty=1 = connected but no rows, &empty=nosheet = not connected yet,
       &empty=past = every Sunday is already past. ---- */
  function mockPrRows(today) {
    const y = Number(today.slice(0, 4));
    let d = y + "-01-01";
    while (new Date(d + "T00:00:00Z").getUTCDay() !== 0) d = addDaysYmd(d, 1);
    const end = (y + 1) + "-02-28";
    const names = ["Sample Preacher A", "Sample Preacher B", "Sample Preacher C", "Sample Preacher D"];
    const texts = ["Sample 1:1-11", "Sample 2:1-10", "Sample 3:14-21", "Sample 4:1-16", "Sample 5:3-12", "Sample 6:25-34"];
    const rows = [];
    let nextSeen = false;
    for (let i = 0; d <= end; d = addDaysYmd(d, 7), i++) {
      const dec = d.slice(5, 7) === "12" && d.slice(8) <= "27" && d.slice(0, 4) === String(y);
      const far = d > addDaysYmd(today, 70);
      const r = { id: "mock-pr-" + d, date: d, preacher: names[i % names.length], passage: texts[i % texts.length],
        series: i < 26 ? "Sample Series One" : "Sample Series Two", notes: "", source: "preaching_sheet" };
      if (dec) { r.series = "Vintage Christmas: Sample " + ["Hope", "Peace", "Joy", "Love"][Math.min(3, Math.floor((Number(d.slice(8)) - 1) / 7))]; r.passage = "Sample Gospel 1:26-38"; }
      if (d >= today && !nextSeen) { nextSeen = true; r.notes = "Sample sermon title"; }
      else if (i % 7 === 3 && d < addDaysYmd(today, 42)) r.notes = "Sample sermon title " + (i + 1);
      if (far && i % 3 === 0) r.passage = "";
      if (far && i % 4 === 1) r.series = "";
      if (d > addDaysYmd(today, 110) && i % 2 === 0) r.preacher = "";
      rows.push(r);
    }
    return rows;
  }

  function mockPreaching(body) {
    const me = mockAuth(body);
    if (!me) return { ok: false, error: "signed-out", message: "Please sign in again." };
    if (!mockHas(me.roles, ["elder"])) return { ok: false, error: "forbidden", message: "The preaching calendar is for elders." };
    const today = localYmd();
    const empty = params.get("empty");
    let rows = empty === "1" || empty === "nosheet" ? [] : mockPrRows(today);
    if (empty === "past") rows = rows.filter(function (r) { return r.date < today; });
    const upcoming = rows.filter(function (r) { return r.date >= today; });
    return { ok: true, today: today, next: upcoming[0] || null, upcoming: upcoming,
      earlier: rows.filter(function (r) { return r.date < today; }).reverse(), configured: empty !== "nosheet",
      lastSyncedAt: empty === "nosheet" ? "" : new Date(Date.now() - 25 * 60 * 1000).toISOString() };
  }

  function mockApi(body) {
    const delay = /^(getHome|listPeopleAdmin|listDesignRequests|listEvents|listProjects|getProject|getUpdates|cgOverview|cgGetGroup|cgListGuide|cgAdmin|cgListHouseholds|journeyGet|shepherdingGet|getPreaching)$/.test(body.action) ? 700
      : body.action === "jcSetAttendance" ? 300 : 450;
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(mockHandle(body)); }, delay);
    });
  }

  /* ---------------- DOM helpers ---------------- */

  const $ = function (id) { return document.getElementById(id); };
  const views = ["viewLoading", "viewError", "viewSignIn", "viewHome", "viewProjects", "viewProject", "viewUpdates", "viewMe",
    "viewPeople", "viewDesign", "viewCalendar", "viewGroups", "viewCgAll", "viewGroup", "viewGuide", "viewGuidePage",
    "viewGroupsAdmin", "viewJourney", "viewShepherding", "viewPreaching"];
  // Views that belong to the signed-in app: they get the bottom tab bar. Only Home keeps the brand top bar.
  const TAB_VIEWS = { viewHome: true, viewProjects: true, viewProject: true, viewUpdates: true, viewMe: true, viewPeople: true,
    viewDesign: true, viewCalendar: true, viewGroups: true, viewCgAll: true, viewGroup: true, viewGuide: true,
    viewGuidePage: true, viewGroupsAdmin: true, viewJourney: true, viewShepherding: true, viewPreaching: true };
  // Community Groups screens show the area's own tab bar (#cgTabbar) instead of the hub's, like the old leaders app:
  // one bottom bar at a time, never two stacked.
  const CG_VIEWS = { viewGroups: true, viewCgAll: true, viewGroup: true, viewGuide: true, viewGuidePage: true,
    viewGroupsAdmin: true };

  function show(viewId) {
    views.forEach(function (v) { $(v).hidden = v !== viewId; });
    const inApp = !!TAB_VIEWS[viewId];
    const inCg = inApp && !!CG_VIEWS[viewId];
    if (inCg && $("cgTabbar").hidden) cgGlowFresh = true; // entering the area: place the glow without sliding
    $("tabbar").hidden = !inApp || inCg;
    $("cgTabbar").hidden = !inCg;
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
    cg: null, cgGroup: null, cgFilter: "people", cgGuide: null, cgAdmin: null, cgAdmFilter: "groups", cgPick: null,
    // Dec 11: the Guide's Guide/Materials segment, and which family cards are expanded on the group screen.
    cgGuideSeg: "pages", cgOpen: {}, dqEdit: null, dqSundays: null, dqAll: false,
    // Journey Class: the journeyGet bundle, which term is shown (null = the current one), the Attendance and Childcare
    // week, and the Invite filter (open | mine | committed | parked).
    jc: null, jcTermId: null, jcWeek: 0, jcCcWeek: 0, jcInvite: "open",
    // Shepherding: the shepherdingGet bundle, the open family cards, the All families search + filter, and the
    // Journey Class tab filter (the tab itself is in the hash: #shepherding/{week|follow|all|class}).
    sh: null, shOpen: {}, shQ: "", shAllFilter: "all", shClassFilter: "all",
    // Preaching: the getPreaching reply, and whether the collapsed "Earlier this year" list is open.
    pr: null, prEarlierOpen: false };
  const HOME_STALE_MS = 60 * 1000;
  let projSeq = 0;
  let projDetailSeq = 0;
  let updSeq = 0;
  let homeSeq = 0;
  let peopleSeq = 0;
  let myDevicesSeq = 0;
  let myDevices = null; // Me › Your devices: last listMyDevices result (null = not loaded yet)
  let designSeq = 0;
  let calSeq = 0;
  let jcSeq = 0;      // every Journey Class bundle load (screen load or quiet refresh)
  let shSeq = 0;      // every Shepherding bundle load (screen load or quiet refresh)
  let prSeq = 0;      // every Preaching load
  let cgSeq = 0;      // every Community Groups load (overview, group, guide, admin, picker) shares one counter
  let cgQuietSeq = 0;      // background cgOverview refresh for the tab bar (never cancels a screen load)
  let cgGuideQuietSeq = 0; // background cgListGuide for the Home "From the Guide" card
  let cgGlowFresh = true;  // next glow placement jumps instead of sliding (first show of the bar)
  let cgAnimateNext = false; // the next Community Groups render lifts its cards in (set when a screen is entered)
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
    state.cgGuideSeg = "pages";
    state.dqEdit = null;
    state.dqSundays = null;
    state.dqAll = false;
    state.cgOpen = {};
    state.jc = null;
    state.jcTermId = null;
    state.jcWeek = 0;
    state.jcCcWeek = 0;
    state.jcInvite = "open";
    state.sh = null;
    state.shOpen = {};
    state.shQ = "";
    state.shAllFilter = "all";
    state.shClassFilter = "all";
    state.pr = null;
    state.prEarlierOpen = false;
    prSeq++;
    shSeq++;
    jcSeq++;
    cgSeq++;
    cgQuietSeq++;
    cgGuideQuietSeq++;
    calPending = {};
    projSeq++;
    projDetailSeq++;
    updSeq++;
    homeSeq++;
    peopleSeq++;
    myDevicesSeq++;
    myDevices = null;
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
    state.jc = null;
    state.sh = null;
    state.shOpen = {};
    state.pr = null;
    applySession(res);
    route();
  }

  /* ---------------- router (#home, #projects, #project/{id}, #updates, #me, #people, #design, #calendar) ---------------- */

  // Part 2 adds #groups (Community Groups Home), #group/{id}, #guide, #guide/{id} (route "guidepage") and #groups-admin;
  // Dec 11 adds #mygroup (the My group tab: resolves to the caller's own group) and #all-groups (elders: every group).
  const ROUTES = { home: "viewHome", projects: "viewProjects", project: "viewProject", updates: "viewUpdates", me: "viewMe",
    people: "viewPeople", design: "viewDesign", calendar: "viewCalendar", groups: "viewGroups", group: "viewGroup",
    mygroup: "viewGroup", "all-groups": "viewCgAll", guide: "viewGuide", guidepage: "viewGuidePage",
    "groups-admin": "viewGroupsAdmin", journey: "viewJourney", shepherding: "viewShepherding", preaching: "viewPreaching" };
  // Routes that need an area from the server's list (the server refuses the data anyway).
  const ROUTE_AREAS = { projects: "projects", project: "projects", updates: "updates", design: "design_requests", calendar: "calendar",
    groups: "community_groups", group: "community_groups", mygroup: "community_groups", "all-groups": "community_groups",
    guide: "community_groups", guidepage: "community_groups", "groups-admin": "community_groups", journey: "journey_class",
    shepherding: "shepherding", preaching: "preaching" };
  // Which hub tab is highlighted for each route (area screens are reached from Home). Community Groups routes use their
  // own tab bar instead (cgTabs()).
  const ROUTE_TABS = { people: "me", design: "home", calendar: "home", project: "projects", groups: "home", group: "home",
    mygroup: "home", "all-groups": "home", guide: "home", guidepage: "home", "groups-admin": "home", journey: "home", shepherding: "home", preaching: "home" };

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
    if ((name === "groups-admin" || name === "all-groups") && !isElder()) { setHash("groups"); name = "groups"; } // elders only (server too)
    closeAllSheets();
    show(ROUTES[name]);
    const tab = ROUTE_TABS[name] || name;
    Array.prototype.forEach.call($("tabbar").querySelectorAll("a"), function (a) {
      if (a.dataset.tab === tab) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    if (CG_VIEWS[ROUTES[name]]) {
      cgAnimateNext = true;
      cgTabs();
      // The tab bar needs the caller's groups (My group target, badge). Screens that don't load cgOverview fetch it quietly.
      if (!state.cg && name !== "groups" && name !== "all-groups" && name !== "mygroup") cgRefreshOverview();
    }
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
    else if (name === "mygroup") enterMyGroup();
    else if (name === "all-groups") loadAllGroups();
    else if (name === "guide") loadGuide();
    else if (name === "guidepage") loadGuidePage(routeParam("guide"));
    else if (name === "groups-admin") loadCgAdmin();
    else if (name === "journey") enterJourney();
    else if (name === "shepherding") enterShepherding();
    else if (name === "preaching") loadPreaching();
  }

  window.addEventListener("hashchange", route);

  $("tabbar").addEventListener("click", function (ev) {
    const a = ev.target.closest("a[data-tab]");
    if (a && a.getAttribute("aria-current") === "page") window.scrollTo({ top: 0, behavior: "smooth" });
  });

  $("cgTabbar").addEventListener("click", function (ev) {
    const a = ev.target.closest("a[data-cgtab]");
    if (a && a.getAttribute("aria-current") === "page" && location.hash === a.getAttribute("href")) {
      ev.preventDefault();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  });

  window.addEventListener("resize", function () { if (!$("cgTabbar").hidden) cgTabs(); });

  $("avatar").addEventListener("click", function () {
    if (state.me) location.hash = "#me";
  });

  /* ---------------- Home ---------------- */

  const AREA_ICONS = { projects: 1, shepherding: 1, community_groups: 1, design_requests: 1, calendar: 1, journey_class: 1, preaching: 1 };
  const AREA_ROUTES = { projects: "#projects", design_requests: "#design", calendar: "#calendar", community_groups: "#groups",
    journey_class: "#journey", shepherding: "#shepherding", preaching: "#preaching" };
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

    const wk = h.thisWeek || {};
    const due = Number(wk.dueThisWeek) || 0;
    const waiting = Number(wk.waiting) || 0;
    let line;
    if (!due && !waiting) line = "Nothing due this week";
    else {
      line = (due ? plural(due, "task due", "tasks due") : "Nothing due") + " this week, " +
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
      // A second line only when it says something new: a live count, or that the area isn't open yet.
      const sub = !href ? "Coming soon" : a.key === "projects" && due > 0 ? due + " due this week"
        : a.key === "community_groups" && state.home && dqIsNew(state.home.questions) ? "New questions" : "";
      if (sub) tile.appendChild(el("span", "area-sub", sub));
      grid.appendChild(tile);
      n++;
    });
    return n;
  }

  /* ---------------- Me ---------------- */

  let prefBusy = false;

  function enterMe() {
    renderMe();
    loadMyDevices();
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

  /* ---- Me › Your devices (security batch 1: anyone can sign out their own devices) ---- */

  async function loadMyDevices() {
    const seq = ++myDevicesSeq;
    renderMyDevices();
    const res = await api("listMyDevices", { token: token() });
    if (seq !== myDevicesSeq) return;
    if (res.ok) {
      myDevices = Array.isArray(res.devices) ? res.devices : [];
      renderMyDevices();
      return;
    }
    if (handleSignedOut(res)) return;
    if (!myDevices) {
      const ul = $("meDevices");
      ul.textContent = "";
      ul.appendChild(el("li", "list-empty", messageFor(res)));
    }
  }

  function renderMyDevices() {
    const ul = $("meDevices");
    ul.textContent = "";
    if (!myDevices) { ul.appendChild(el("li", "list-empty", "Loading…")); return; }
    if (!myDevices.length) { ul.appendChild(el("li", "list-empty", "No devices signed in.")); return; }
    myDevices.forEach(function (d) {
      const li = el("li");
      const mid = el("span", "grow");
      const nm = el("span", "name", d.label || "Unknown device");
      if (d.current) nm.appendChild(el("span", "pill sm ok", "This device"));
      mid.appendChild(nm);
      mid.appendChild(el("span", "sub", "Signed in " + fmtDate(d.createdAt) + " · Last seen " + fmtDate(d.lastSeenAt)));
      li.appendChild(mid);
      const b = el("button", "btn danger sm");
      b.type = "button";
      b.appendChild(el("span", "btn-label", "Sign out"));
      b.setAttribute("aria-label", "Sign out " + (d.label || "device"));
      b.addEventListener("click", function () { myRevokeClick(d, b); });
      li.appendChild(b);
      ul.appendChild(li);
    });
  }

  function myRevokeClick(d, btn) {
    if (d.current) {
      openConfirm({
        title: "Sign out this phone?",
        text: "This is the device you’re using now. You’ll need a new email code to sign in again.",
        okLabel: "Sign out this phone",
        run: function () { return doMyRevoke(d); }
      });
      return;
    }
    doMyRevoke(d, btn).then(function (err) { if (err) toast(err); });
  }

  /** Own device from Me. Resolves to null when done (or handled), or an error message. Never leaves an admin screen. */
  async function doMyRevoke(d, btn) {
    if (btn) setBusy(btn, true);
    const res = await api("revokeDevice", { token: token(), deviceId: d.id });
    if (btn) setBusy(btn, false);
    if (res.ok) {
      if (res.signedOutSelf) {
        store.del(TOKEN_KEY);
        resetSession();
        showSignIn();
        toast("This phone is signed out.");
        return null;
      }
      if (myDevices) myDevices = myDevices.filter(function (x) { return x.id !== d.id; });
      renderMyDevices();
      toast("Device signed out.");
      return null;
    }
    if (handleSignedOut(res)) return null;
    if (res.error === "forbidden" || res.error === "not-found") loadMyDevices();
    return messageFor(res);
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
  const LINK_RE = /^https:\/\/[^\s<>"'`]+$/i;   // https only (security batch 1; the server refuses http too)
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
    // Taking an open request is for anyone only while it's unassigned; reassigning is for the people involved (and elders).
    if (d.canChangeStatus && r.status === "open" && (!r.assigneeId || r.canEdit)) {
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
  let finishing = "";         // project id whose "Mark project done" is being saved

  function projToday() {
    const t = (state.project && state.project.today) || (state.projects && state.projects.today) || "";
    return YMD_RE.test(String(t)) ? t : localYmd();
  }

  function isOverdue(t, today) { return t.status !== "done" && YMD_RE.test(String(t.dueDate || "")) && t.dueDate < today; }

  /** Active, with every top-level task done (the same count the progress bar uses). */
  function tasksAllDone(p) { return p.status === "active" && p.total > 0 && p.done === p.total; }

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
    else if (tasksAllDone(p)) pill = el("span", "pill ok", "Tasks done"); // nothing left to do, so never "Overdue"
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
    $("phTitle").textContent = p.title;
    const people = Array.isArray(p.people) ? p.people.length : 0;
    const mine = !!(state.me && p.ownerId === state.me.id);
    $("phSub").textContent = [p.status === "done" ? "Done" : archived ? "Archived" : "", p.dueDate ? "Due " + fmtDay(p.dueDate) : "",
      mine ? "You own this" : "Owner " + personName(p.ownerId, p.ownerName, p.ownerActive),
      plural(people, "person", "people")].filter(Boolean).join(" · ");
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
    renderFinish(p, tasks);
    if (!tasks.length) {
      list.appendChild(emptyState("projects", "No tasks yet",
        p.canEdit && !archived ? "Tap Add task to break this project into steps." : "Tasks show up here once they’re added."));
    }
    tasks.forEach(function (t) { list.appendChild(taskCard(t, p, today, archived)); });
    $("projDetailSkel").hidden = true;
    $("projDetailMsg").hidden = true;
    $("projDetail").hidden = false;
  }

  /** "Mark project done": for whoever may edit the project, once every task is done. Open subtasks are named, not blocking. */
  function renderFinish(p, tasks) {
    const show = !!p.canEdit && tasksAllDone(p);
    $("phFinish").hidden = !show;
    if (!show) return;
    const openSubs = tasks.reduce(function (n, t) { return n + (Number(t.totalSubtasks) || 0) - (Number(t.doneSubtasks) || 0); }, 0);
    $("phFinishNote").textContent = openSubs ? plural(openSubs, "subtask is", "subtasks are") + " still open." : "";
    $("phFinishNote").hidden = !openSubs;
    const btn = $("phFinishBtn");
    setBusy(btn, finishing === p.id);
    // A check still being saved could answer with the old project status, so wait for it.
    if (tasks.some(function (t) {
      return statusPending[t.id] || (t.subtasks || []).some(function (s) { return statusPending[s.id]; });
    })) btn.disabled = true;
  }

  // saveProject replaces every field, so read the project fresh first: someone else's edit is never undone by this button.
  async function finishProject() {
    const d = state.project;
    if (!d || !d.project || finishing) return;
    const pid = d.project.id;
    const onScreen = function () { return !$("viewProject").hidden && !!state.project && state.project.project.id === pid; };
    finishing = pid;
    setBusy($("phFinishBtn"), true);
    let res = await api("getProject", { token: token(), id: pid });
    let saved = false;
    if (res.ok && res.project && res.project.canEdit && tasksAllDone(res.project)) {
      const p = res.project;
      res = await api("saveProject", { token: token(), id: pid, title: p.title, notes: p.notes || "", dueDate: p.dueDate || "",
        ownerId: p.ownerId, status: "done" });
      saved = !!(res.ok && res.project);
    }
    finishing = "";
    if (res.ok && res.project) {
      applyProjectResult(res);
      if (onScreen()) renderProject();
      toast(saved ? "Project done. It’s under Done now." : "This project changed. Take another look.");
      return;
    }
    if (handleSignedOut(res)) return;
    if (onScreen()) renderProject();
    toast(messageFor(res));
    if (onScreen() && (res.error === "not-found" || res.error === "forbidden")) loadProject(pid);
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
  $("phFinishBtn").addEventListener("click", finishProject);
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


  /** Team badge next to a church-list name (server sends teamRole only for a linked, active, live team member). */
  function cgRoleBadge(role) {
    if (!role || !CG_ROLE_LABELS[role]) return null;
    return el("span", "pill ok sm cg-badge", CG_ROLE_LABELS[role]);
  }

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

  /* ---- Community Groups tab bar (Dec 11: the old leaders app's bar — Home / My group / Guide / Admin, no Lessons) ---- */
  // The second tab goes to the caller's OWN group (explicit membership from cgOverview.myGroups), to an empty state for a
  // group leader with no group (#mygroup), or — for an elder in no group — becomes "Groups" (#all-groups, admin view).

  function cgMyGroups() { return state.cg && Array.isArray(state.cg.myGroups) ? state.cg.myGroups : []; }
  function cgIsAdmin() { return state.cg ? !!state.cg.isAdmin : isElder(); }
  /** Elder in no group: the second tab is "Groups" (every group, admin view), never a "My group" that isn't theirs. */
  function cgAllMode() { return !!state.cg && cgIsAdmin() && !cgMyGroups().length; }

  /** Which Community Groups tab is current for the route on screen. */
  function cgActiveTab() {
    const name = currentRoute();
    if (name === "guide" || name === "guidepage") return "guide";
    if (name === "groups-admin") return "admin";
    if (name === "groups") return "home";
    if (name === "mygroup") return "group";
    if (!cgIsAdmin()) return "group";
    if (cgAllMode()) return "group"; // "Groups" tab: all groups and any group opened from there
    if (name === "group") {
      const id = routeParam("group");
      const mineIds = cgMyGroups().map(function (g) { return g.id; });
      if (mineIds.indexOf(id) !== -1 || !state.cg) return "group";
    }
    return "admin"; // an elder in a group, browsing another group or the all-groups list
  }

  /** Draws the tab bar state: second tab's label/target, Admin (elders), new-guests badge, current tab and glow. */
  function cgTabs() {
    const nav = $("cgTabbar");
    const all = cgAllMode();
    const mine = cgMyGroups();
    const slot = $("cgTabGroup");
    slot.setAttribute("href", all ? "#all-groups" : mine.length ? "#group/" + encodeURIComponent(mine[0].id) : "#mygroup");
    $("cgTabGroupLabel").textContent = all ? "Groups" : "My group";
    $("cgTabGroupIcon").setAttribute("href", all ? "#i-community_groups" : "#i-group");
    $("cgTabAdmin").hidden = !cgIsAdmin();
    const n = all ? 0 : mine.reduce(function (s, g) { return s + (Number(g.counts && g.counts.newGuests) || 0); }, 0);
    const badge = $("cgTabBadge");
    badge.hidden = !n;
    badge.textContent = n ? (n > 99 ? "99+" : String(n)) : "";
    if (n) slot.setAttribute("aria-label", "My group, " + plural(n, "new guest", "new guests"));
    else slot.removeAttribute("aria-label");
    const fresh = !!state.cg && dqIsNew(state.cg.questions);
    $("cgGuideBadge").hidden = !fresh;
    if (fresh) $("cgTabGuide").setAttribute("aria-label", "Guide, new discussion questions");
    else $("cgTabGuide").removeAttribute("aria-label");
    const active = cgActiveTab();
    let cur = null;
    Array.prototype.forEach.call(nav.querySelectorAll("a[data-cgtab]"), function (a) {
      if (a.dataset.cgtab === active && !a.hidden) { a.setAttribute("aria-current", "page"); cur = a; }
      else a.removeAttribute("aria-current");
    });
    const glow = $("cgGlow");
    if (!cur || nav.hidden) { glow.style.opacity = "0"; return; }
    const still = cgGlowFresh;
    cgGlowFresh = false;
    if (still) glow.classList.add("still");
    glow.style.opacity = "1";
    glow.style.width = cur.offsetWidth + "px";
    glow.style.transform = "translateX(" + cur.offsetLeft + "px)";
    if (still) { void glow.offsetWidth; requestAnimationFrame(function () { glow.classList.remove("still"); }); }
  }

  /** Background cgOverview (tab bar target + badge, Home counts). Never cancels a screen's own load. */
  async function cgRefreshOverview() {
    const seq = ++cgQuietSeq;
    const res = await api("cgOverview", { token: token() });
    if (seq !== cgQuietSeq || !state.me) return;
    if (res.ok) {
      state.cg = res;
      cgTabs();
      if (!$("viewGroups").hidden && !$("cgOvBody").hidden) renderGroups();
      if (!$("viewCgAll").hidden && !$("cgAllBody").hidden) renderAllGroups();
      return;
    }
    handleSignedOut(res);
  }

  /** A fresh group summary (from cgGetGroup etc.) also updates the overview copy, so Home and the badge stay current. */
  function cgSyncOverview(g) {
    if (!state.cg || !g || !g.id) return;
    ["myGroups", "groups"].forEach(function (k) {
      const list = state.cg[k];
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) if (list[i].id === g.id) list[i] = g;
    });
    cgTabs();
  }

  /** The old app's lift-in: cards rise and fade in as they scroll into view, only when a screen is entered. */
  function cgLift(root) {
    const els = Array.prototype.slice.call(root.querySelectorAll(".cg-lift:not(.in)"));
    const animate = cgAnimateNext && "IntersectionObserver" in window &&
      !(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    cgAnimateNext = false;
    if (!animate) { els.forEach(function (e) { e.classList.add("in"); }); return; }
    const io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); }
      });
    }, { rootMargin: "0px 0px -8% 0px" });
    els.forEach(function (e, i) { e.style.transitionDelay = Math.min(i, 5) * 60 + "ms"; io.observe(e); });
  }

  /* ---- shared card parts (old app look: title, tiles, stat blocks) ---- */

  function cgStats(c) {
    c = c || {};
    const box = el("div", "cg-stats");
    [["committed", "Committed"], ["reached", "Reached out"], ["newGuests", "New guests"]].forEach(function (s) {
      const st = el("div", "cg-stat");
      st.appendChild(el("b", "", String(Number(c[s[0]]) || 0)));
      st.appendChild(el("span", "", s[1]));
      box.appendChild(st);
    });
    return box;
  }

  function cgTile(iconName) {
    const t = el("span", "tile cg-tile");
    t.appendChild(icon(iconName));
    return t;
  }

  /** "Open →" style label: text plus a decorative arrow. */
  function cgArrowLabel(node, text) {
    node.appendChild(document.createTextNode(text + " "));
    const arrow = el("span", "", "→");
    arrow.setAttribute("aria-hidden", "true");
    node.appendChild(arrow);
    return node;
  }

  /** White card: group name, Open, meeting line and the three stat blocks (Home "Your group", All groups). */
  function cgGroupStatCard(o) {
    const card = el("section", "card cg-card cg-lift");
    const top = el("div", "row between cg-card-top");
    const t = el("div", "grow");
    t.appendChild(el("h2", "cg-card-title", o.title));
    top.appendChild(t);
    const open = el("a", "btn sage sm", "Open");
    open.href = o.href;
    open.setAttribute("aria-label", "Open " + o.title);
    top.appendChild(open);
    card.appendChild(top);
    if (o.sub) card.appendChild(el("p", "small muted cg-card-sub", o.sub));
    card.appendChild(cgStats(o.counts));
    return card;
  }

  /* ---- Community Groups Home (#groups): the old app's Home, minus lesson progress ---- */

  async function loadGroups() {
    const seq = ++cgSeq;
    if (state.cg) renderGroups();
    else {
      $("cgOvSkel").hidden = false;
      $("cgOvBody").hidden = true;
    }
    if (!state.cgGuide) cgLoadGuideQuiet();
    const res = await api("cgOverview", { token: token() });
    if (seq !== cgSeq) return;
    if (res.ok) {
      state.cg = res;
      cgTabs();
      if (!$("viewGroups").hidden) renderGroups();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.cg) showListError($("cgOvSkel"), $("cgOvBody"), res, loadGroups);
    else toast(messageFor(res));
  }

  /** The guide for Home's "From the Guide" card (replaces the old lesson card). Quiet: errors just leave the plain card. */
  async function cgLoadGuideQuiet() {
    const seq = ++cgGuideQuietSeq;
    const res = await api("cgListGuide", { token: token() });
    if (seq !== cgGuideQuietSeq || !state.me || !res.ok) return;
    state.cgGuide = res;
    const old = document.getElementById("cgHomeGuide");
    if (old && !$("viewGroups").hidden) {
      const card = cgHomeGuideCard();
      card.classList.add("in");
      old.replaceWith(card);
    }
  }

  function renderGroups() {
    const d = state.cg || {};
    const me = state.me || {};
    const body = $("cgOvBody");
    body.textContent = "";
    const mine = cgMyGroups();
    const admin = !!d.isAdmin;

    // Welcome: name, then "role · group", or "Admin · all groups" for an elder in no group
    const hello = el("section", "cg-welcome cg-lift");
    const h1 = el("h1", "", "Welcome, ");
    h1.appendChild(el("em", "", firstName(me.name)));
    hello.appendChild(h1);
    let line;
    if (mine.length) {
      line = (CG_ROLE_LABELS[mine[0].myTeamRole] || "Member") + " · " + mine[0].name;
      if (mine.length > 1) line += " +" + (mine.length - 1) + " more";
    } else line = admin ? "Admin · all groups" : "Group leader · no group yet";
    hello.appendChild(el("p", "muted", line));
    body.appendChild(hello);

    // Your group(s): explicit membership only
    mine.forEach(function (g) {
      body.appendChild(cgGroupStatCard({ title: g.name,
        href: "#group/" + encodeURIComponent(g.id),
        sub: [mine.length > 1 ? CG_ROLE_LABELS[g.myTeamRole] : "", cgWhere(g)].filter(Boolean).join(" · "), counts: g.counts }));
    });
    if (!mine.length && admin) {
      const groups = (Array.isArray(d.groups) ? d.groups : []).filter(function (g) { return !g.archived; });
      const sum = { committed: 0, reached: 0, newGuests: 0 };
      groups.forEach(function (g) {
        const c = g.counts || {};
        sum.committed += Number(c.committed) || 0;
        sum.reached += Number(c.reached) || 0;
        sum.newGuests += Number(c.newGuests) || 0;
      });
      body.appendChild(cgGroupStatCard({ title: "All groups", href: "#all-groups",
        sub: groups.length ? plural(groups.length, "group", "groups") + ". You’re not in a group, so there’s no My group."
          : "No groups yet. Add the first one in Admin.", counts: sum }));
    } else if (!mine.length) {
      const none = el("section", "card cg-card cg-lift");
      none.appendChild(el("h2", "cg-card-title", "No group yet"));
      none.appendChild(el("p", "small muted cg-card-sub", "You haven’t been assigned to a group yet. An elder assigns leaders in Groups admin. The Guide is open to you meanwhile."));
      body.appendChild(none);
    }

    // This week's discussion questions, until this phone has opened them
    const fresh = dqIsNew(d.questions);
    if (fresh) body.appendChild(dqFeature(d.questions));

    // From the Guide, after the group itself. One dark card per screen: the Guide steps back while there are new questions.
    body.appendChild(cgHomeGuideCard());

    // New this week: a featured guide link
    const f = d.featured;
    if (f && HTTPS_RE.test(String(f.url || ""))) {
      const a = el("a", "card cg-feature cg-lift");
      a.href = f.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.appendChild(el("h2", "cg-feature-title", f.title));
      a.appendChild(el("p", "small muted cg-feature-note", ["New this week", f.note].filter(Boolean).join(" · ")));
      a.appendChild(cgArrowLabel(el("span", "btn sage sm cg-feature-go"), "Open"));
      body.appendChild(a);
    }

    // Admin (elders)
    if (admin) {
      const a = el("a", "card cg-rowcard cg-lift");
      a.href = "#groups-admin";
      a.appendChild(cgTile("gear"));
      const t = el("span", "grow");
      t.appendChild(el("span", "name", "Admin"));
      t.appendChild(el("span", "sub", "Groups, leaders and guests"));
      a.appendChild(t);
      a.appendChild(icon("chev", "chev"));
      body.appendChild(a);
    }

    $("cgOvSkel").hidden = true;
    body.hidden = false;
    cgLift(body);
  }

  /** Dark card: the most recently updated guide page (or a plain Guide card until the guide has loaded). */
  function cgHomeGuideCard() {
    const g = state.cgGuide;
    const pages = g && Array.isArray(g.pages) ? g.pages : [];
    const n = g ? pages.length : Number(state.cg && state.cg.guidePages) || 0;
    let latest = null;
    let idx = -1;
    pages.forEach(function (p, i) {
      const at = String(p.updatedAt || p.createdAt || "");
      if (!latest || at > String(latest.updatedAt || latest.createdAt || "")) { latest = p; idx = i; }
    });
    const quiet = dqIsNew(state.cg && state.cg.questions); // new questions take the dark card
    const card = el("section", "card" + (quiet ? "" : " brand") + " cg-guidecard cg-lift");
    card.id = "cgHomeGuide";
    const top = el("div", "row cg-guide-top");
    top.appendChild(cgTile("guide"));
    const t = el("div", "grow");
    if (latest) t.appendChild(el("p", "eyebrow", "From the Guide · Section " + (idx + 1)));
    t.appendChild(el("h2", "cg-guide-title", latest ? latest.title : "Guide and materials"));
    const sub = latest ? latest.subtitle : "How-tos for leading a group, and shared materials.";
    if (sub) t.appendChild(el("p", "small muted cg-guide-sub", sub));
    top.appendChild(t);
    card.appendChild(top);
    const foot = el("div", "row between cg-guide-foot");
    foot.appendChild(el("span", "small muted", n ? plural(n, "page", "pages") + " in the Guide" : "Materials and how-tos"));
    const go = el("a", quiet ? "btn sage" : "btn white");
    go.href = latest ? "#guide/" + encodeURIComponent(latest.id) : "#guide";
    if (latest) cgArrowLabel(go, "Read");
    else go.textContent = "Open the Guide";
    foot.appendChild(go);
    card.appendChild(foot);
    return card;
  }

  /* ---- All groups (#all-groups, elders): each group labeled with its own name and "Admin view" ---- */

  async function loadAllGroups() {
    const seq = ++cgSeq;
    if (state.cg) renderAllGroups();
    else { $("cgAllSkel").hidden = false; $("cgAllBody").hidden = true; }
    const res = await api("cgOverview", { token: token() });
    if (seq !== cgSeq) return;
    if (res.ok) {
      state.cg = res;
      cgTabs();
      if (!$("viewCgAll").hidden) renderAllGroups();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.cg) showListError($("cgAllSkel"), $("cgAllBody"), res, loadAllGroups);
    else toast(messageFor(res));
  }

  function renderAllGroups() {
    const d = state.cg || {};
    const body = $("cgAllBody");
    body.textContent = "";
    if (!d.isAdmin) { location.hash = "#groups"; return; }
    body.appendChild(el("p", "small muted", "Admin view of every group. A group is your “My group” only when an elder assigns you to it in Admin › Leaders."));
    const groups = (Array.isArray(d.groups) ? d.groups : []).filter(function (g) { return !g.archived; });
    if (!groups.length) body.appendChild(emptyState("community_groups", "No groups yet", "Add the first group in Admin."));
    groups.forEach(function (g) {
      body.appendChild(cgGroupStatCard({ title: g.name,
        href: "#group/" + encodeURIComponent(g.id), sub: [g.mine ? "My group" : "", cgWhere(g), cgLeaders(g)].filter(Boolean).join(" · "), counts: g.counts }));
    });
    $("cgAllSkel").hidden = true;
    body.hidden = false;
    cgLift(body);
  }

  /* ---- My group tab (#mygroup): the caller's own group, never someone else's ---- */

  async function enterMyGroup() {
    $("cgGrTitle").textContent = "My group";
    $("cgGrBack").href = "#groups";
    $("cgGrBack").setAttribute("aria-label", "Back to Community Groups");
    if (state.cg) { cgGoMine(); return; }
    $("cgGrMsg").hidden = true;
    $("cgGrSkel").hidden = false;
    $("cgGrBody").hidden = true;
    const seq = ++cgSeq;
    const res = await api("cgOverview", { token: token() });
    if (seq !== cgSeq) return;
    if (res.ok) { state.cg = res; cgTabs(); cgGoMine(); return; }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    cgGroupMsg(res);
  }

  function cgGoMine() {
    if (currentRoute() !== "mygroup") return;
    const mine = cgMyGroups();
    if (mine.length) { setHash("group/" + encodeURIComponent(mine[0].id)); route(); return; }
    if (cgIsAdmin()) { setHash("all-groups"); route(); return; }
    // A group leader with no group yet: a clear empty state, never someone else's group.
    $("cgGrSkel").hidden = true;
    $("cgGrBody").hidden = true;
    const box = $("cgGrMsg");
    box.textContent = "";
    const empty = emptyState("group", "No group yet", "You haven’t been assigned to a group yet. An elder assigns leaders in Groups admin, and your group shows up here.");
    const a = el("a", "btn sage sm", "Open the Guide");
    a.href = "#guide";
    empty.appendChild(a);
    box.appendChild(empty);
    box.hidden = false;
    cgTabs();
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
      state.cgOpen = {};
      $("cgGrTitle").textContent = "Group";
      $("cgGrBack").href = "#groups";
      $("cgGrBack").setAttribute("aria-label", "Back to Community Groups");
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
      b.addEventListener("click", function () { route(); }); // #group/{id} or #mygroup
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
    // Back: your own group → Community Groups Home; a group seen in admin view → the list it was opened from.
    const back = $("cgGrBack");
    if (!g.mine && cgIsAdmin()) { back.href = "#all-groups"; back.setAttribute("aria-label", "Back to all groups"); }
    else { back.href = "#groups"; back.setAttribute("aria-label", "Back to Community Groups"); }
    $("cgGrName").textContent = g.name;
    $("cgGrSub").textContent = cgWhere(g) || "No meeting details yet";
    $("cgGrEdit").hidden = !g.canEditDetails;
    // Team by role, like the old app (Leaders / Support leaders / Connectors, plus Members when there are any)
    const team = $("cgGrTeam");
    team.textContent = "";
    [["leader", "Leaders"], ["support", "Support leaders"], ["connector", "Connectors"], ["member", "Members"]].forEach(function (r) {
      const who = (g.team || []).filter(function (m) { return (m.teamRole || "member") === r[0]; });
      if (!who.length && r[0] === "member") return;
      const row = el("div", "cg-role");
      row.appendChild(el("p", "eyebrow", r[1]));
      const chips = el("div", "cg-who");
      who.forEach(function (m) {
        const chip = el("span", "chip");
        const ini = el("span", "ini", initials(m.name));
        ini.setAttribute("aria-hidden", "true");
        chip.appendChild(ini);
        chip.appendChild(el("span", "ellip", (state.me && m.personId === state.me.id ? "You" : m.name) + (m.active ? "" : " (inactive)")));
        chips.appendChild(chip);
      });
      if (!who.length) chips.appendChild(el("span", "small cg-none", "None yet"));
      row.appendChild(chips);
      team.appendChild(row);
    });
    $("cgGrCounts").textContent = cgCountLine(g.counts);
    cgSyncOverview(g);

    const placements = Array.isArray(d.placements) ? d.placements : [];
    const guests = Array.isArray(d.guests) ? d.guests : [];
    // A plain team "member" views the group read-only (no contacts, no add / status / remove / edit). The server
    // enforces this too; canManage only decides what to show.
    const manage = d.canManage !== false && g.canManage !== false;
    Array.prototype.forEach.call($("cgGrSeg").querySelectorAll("button"), function (b) {
      const v = b.dataset.v;
      b.setAttribute("aria-pressed", v === state.cgFilter ? "true" : "false");
      const n = v === "people" ? placements.length : guests.length;
      b.textContent = (v === "people" ? "People" : "New guests") + (n ? " · " + n : "");
    });
    const list = $("cgGrList");
    list.textContent = "";
    if (state.cgFilter === "guests") {
      list.appendChild(el("p", "small muted", "When an usher meets a newcomer who lives near this group, they pass them to the Connector. Log them here and track the first contact."));
      if (!guests.length) list.appendChild(emptyState("group", "No guests logged yet",
        manage ? "Tap Add guest when a visitor is handed to this group." : "Your group’s leaders log guests here."));
      const box = el("div", "stack-sm");
      guests.forEach(function (x) { box.appendChild(cgGuestCard(x, false, manage)); });
      if (guests.length) list.appendChild(box);
    } else {
      if (!placements.length) list.appendChild(emptyState("group", "No one in this group yet",
        manage ? "Tap Add people to add families from the church list." : "Your group’s leaders add people here."));
      else list.appendChild(el("p", "small muted", manage ? "Tap a name to see phone and email and to change their status."
        : "Contact details and changes are for your group’s leaders, support leaders and connectors."));
      // Every status section shows, with its count, like the old app (empty ones say so).
      ["committed", "reached", "notnow"].forEach(function (st) {
        if (!placements.length) return;
        const rows = placements.filter(function (p) { return p.status === st; });
        list.appendChild(el("p", "label" + (st === "reached" ? " amber" : st === "notnow" ? " grey" : ""),
          (st === "notnow" ? "Not joining for now" : CG_STATUS[st].label) + " · " + rows.length));
        const box = el("div", "stack-sm");
        rows.forEach(function (p) { box.appendChild(cgPlacementCard(p, manage)); });
        if (!rows.length) box.appendChild(el("p", "cg-empty-line", st === "committed" ? "Nobody has committed yet."
          : st === "reached" && manage ? "Use Add people to start your list." : "Nobody here."));
        list.appendChild(box);
      });
    }
    $("cgGrAdd").hidden = !manage;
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

  /** A status segment (old app: the pressed option takes the status colour). Calls onPick(value, button) on change. */
  function cgStatusSeg(label, options, current, onPick) {
    const seg = el("div", "seg cg-seg-status");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", label);
    options.forEach(function (o) {
      const b = el("button", "", o[1]);
      b.type = "button";
      b.dataset.v = o[0];
      b.setAttribute("aria-pressed", o[0] === current ? "true" : "false");
      b.addEventListener("click", function () {
        if (seg.classList.contains("busy") || b.getAttribute("aria-pressed") === "true") return;
        const prev = seg.querySelector("button[aria-pressed=true]");
        Array.prototype.forEach.call(seg.querySelectorAll("button"), function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
        seg.classList.add("busy");
        Promise.resolve(onPick(o[0], b)).then(function (ok) {
          seg.classList.remove("busy");
          if (ok === false) {   // revert the optimistic press
            Array.prototype.forEach.call(seg.querySelectorAll("button"), function (x) { x.setAttribute("aria-pressed", x === prev ? "true" : "false"); });
          }
        });
      });
      seg.appendChild(b);
    });
    return seg;
  }

  /** Initials circle coloured by status (old app: committed = brand, reached = amber, otherwise grey). */
  function cgStatusIni(name, tone) {
    const ini = el("span", "ini cg-st-" + (tone || "none"), initials(name));
    ini.setAttribute("aria-hidden", "true");
    return ini;
  }

  /**
   * Family / person on the group screen: tap the name to open contacts, the status segment and Remove (old app item).
   * manage false (plain team member): names only, no status segment, no Remove.
   */
  function cgPlacementCard(p, manage) {
    const h = p.household || { name: "Unknown", people: [] };
    const open = !!state.cgOpen[p.id];
    const card = el("article", "cg-item" + (open ? " open" : ""));
    const head = el("button", "cg-item-head");
    head.type = "button";
    head.setAttribute("aria-expanded", open ? "true" : "false");
    head.appendChild(cgStatusIni(h.name, p.status === "committed" ? "committed" : p.status === "reached" ? "reached" : "none"));
    const t = el("span", "grow");
    t.appendChild(el("span", "name", h.name));
    t.appendChild(el("span", "sub", h.sub || (h.kind === "family" ? "Family" : "On their own")));
    head.appendChild(t);
    head.appendChild(icon("chev", "chev"));
    card.appendChild(head);
    const body = el("div", "cg-item-body");
    body.hidden = !open;
    head.addEventListener("click", function () {
      const now = !card.classList.contains("open");
      card.classList.toggle("open", now);
      body.hidden = !now;
      head.setAttribute("aria-expanded", now ? "true" : "false");
      if (now) state.cgOpen[p.id] = true;
      else delete state.cgOpen[p.id];
    });
    const ul = el("ul", "cg-people");
    // Roles from the family list: only for people who may assign (elders, the group's leader). The server decides;
    // hiding the tap target for children is presentation only. Everyone who can see the group sees the team badge.
    const canAssign = !!(manage && state.cgGroup && state.cgGroup.group && state.cgGroup.group.canAssignRoles);
    (h.people || []).forEach(function (x) {
      const li = el("li");
      const label = x.name + (x.child ? (x.age ? " · age " + x.age : " · child") : "");
      if (canAssign && !x.child && x.id) {
        li.className = "cg-has-role";
        const tap = el("button", "cg-person-tap");
        tap.type = "button";
        tap.setAttribute("aria-label", "Role in the group for " + x.name);
        tap.appendChild(el("span", "name", label));
        const badge = cgRoleBadge(x.teamRole);
        if (badge) tap.appendChild(badge);
        tap.addEventListener("click", function () { openRoleSheet(h, x); });
        li.appendChild(tap);
      } else {
        li.appendChild(el("span", "name" + (x.child ? " cg-kid" : ""), label));
        const badge = cgRoleBadge(x.teamRole);
        if (badge) li.appendChild(badge);
      }
      const c = cgContact(x);
      if (c) li.appendChild(c);
      ul.appendChild(li);
    });
    body.appendChild(ul);
    if (manage) {
      body.appendChild(cgStatusSeg("Status for " + h.name, [["committed", "Committed"], ["reached", "Reached out"], ["notnow", "Not now"]],
        p.status, async function (v) {
          const err = await cgPlacementCall(p, { status: v }, "Moved to " + (v === "notnow" ? "Not joining for now" : CG_STATUS[v].label) + ".");
          if (err) { toast(err); return false; }
          return true;
        }));
    }
    const foot = el("div", "row between cg-item-foot");
    foot.appendChild(el("span", "tiny muted", p.addedByName ? "Added by " + p.addedByName + (p.addedAt ? " · " + fmtDate(p.addedAt) : "") : ""));
    if (manage) {
      foot.appendChild(actionBtn("btn ghost sm", "Remove", function () {
        openConfirm({
          title: "Remove " + h.name + " from this group?",
          text: "They go back to the list of people not in a group. Nothing else is deleted.",
          okLabel: "Remove",
          run: function () { return cgPlacementCall(p, { remove: true }, h.name + " removed from the group."); }
        });
      }));
    }
    body.appendChild(foot);
    card.appendChild(body);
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

  /** A guest's "how to reach them" as a tap-to-call / tap-to-email link when it is one, otherwise plain text. */
  function cgContactLine(c) {
    c = String(c || "").trim();
    const p = el("span", "cg-guest-contact");
    if (MAILTO_RE.test(c)) {
      const a = el("a", "", c);
      a.href = "mailto:" + c;
      p.appendChild(a);
    } else if (/^[\d\s()+.-]+$/.test(c) && c.replace(/[^\d]/g, "").length >= 7) {
      const a = el("a", "", c);
      a.href = "tel:" + c.replace(/[^\d+]/g, "");
      p.appendChild(a);
    } else p.textContent = c;
    return p;
  }

  /**
   * New guest (old app item): who, when, from which usher, contact and note; a New / Reached out / Came segment; Edit.
   * manage false (plain team member): read-only (the server already blanks contact and note for them).
   */
  function cgGuestCard(x, showGroup, manage) {
    if (manage === undefined) manage = true;
    const card = el("article", "cg-item cg-guest");
    const head = el("div", "cg-item-head cg-static");
    head.appendChild(cgStatusIni(x.name, x.status === "came" ? "committed" : x.status === "reached" ? "reached" : "none"));
    const t = el("span", "grow");
    t.appendChild(el("span", "name", x.name));
    const sub = [showGroup ? x.groupName : "", x.sunday ? "Visited " + fmtDay(x.sunday) : "", x.usher ? "from " + x.usher : "", x.area]
      .filter(Boolean).join(" · ");
    if (sub) t.appendChild(el("span", "sub", sub));
    if (x.contact) t.appendChild(cgContactLine(x.contact));
    if (x.note) t.appendChild(el("span", "small muted cg-guest-note", x.note));
    head.appendChild(t);
    card.appendChild(head);
    const body = el("div", "cg-item-body");
    if (manage) {
      body.appendChild(cgStatusSeg("Status for " + x.name, [["new", "New"], ["reached", "Reached out"], ["came", "Came to group"]],
        x.status, function (v, b) { return cgGuestQuick(x, v, b); }));
    } else {
      const st = x.status === "came" ? "Came to group" : x.status === "reached" ? "Reached out" : "New";
      body.appendChild(el("span", "small muted", "Status: " + st));
    }
    const foot = el("div", "row between cg-item-foot");
    foot.appendChild(el("span", "tiny muted", x.loggedByName ? "Logged by " + x.loggedByName + " · " + fmtDate(x.createdAt) : ""));
    if (manage) foot.appendChild(actionBtn("btn ghost sm", "Edit", function () { openGuestSheet(x, x.groupId); }));
    body.appendChild(foot);
    card.appendChild(body);
    return card;
  }

  function cgGuestPayload(x) {
    return { token: token(), id: x.id, groupId: x.groupId, name: x.name, contact: x.contact || "", area: x.area || "",
      sunday: x.sunday || "", usher: x.usher || "", note: x.note || "", status: x.status };
  }

  /** Guest status change from the segment; returns false on failure (the segment reverts). */
  async function cgGuestQuick(x, status, btn) {
    if (btn) btn.classList.add("busy");
    const res = await api("cgSaveGuest", Object.assign(cgGuestPayload(x), { status: status }));
    if (btn) btn.classList.remove("busy");
    if (res.ok) {
      cgAfterGuest(res);
      toast((firstName(x.name) || "Guest") + ": " + (status === "came" ? "came to group." : status === "reached" ? "reached out." : "new."));
      return true;
    }
    if (handleSignedOut(res)) return false;
    toast(messageFor(res));
    if (res.error === "not-found") cgRefreshGuestViews();
    return false;
  }

  /** After a guest save/delete: the response is the guest's group detail. The tab badge and Home counts follow. */
  function cgAfterGuest(res) {
    if (!$("viewGroup").hidden && state.cgGroup && state.cgGroup.group) {
      if (res.group && res.group.id === state.cgGroup.group.id) { state.cgGroup = res; renderGroup(); }
      else loadGroup(state.cgGroup.group.id);   // the guest moved to another group
    }
    if (!$("viewGroupsAdmin").hidden) loadCgAdmin();
    if (res.group) cgSyncOverview(res.group);
    cgRefreshOverview(); // a guest handed to another group changes that group's count too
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

  /* ---- role sheet: team role + hub-account link for one adult on the church list (people linking, Dec 16) ---- */
  // The request carries only ids and the role: the server takes the name and email from the church list itself.

  let cgRoleTarget = null;   // { groupId, hhName, person } for the open role sheet
  let cgRoleSeq = 0;

  function cgRoleFirst(x) { return String(x.name || "").split(/\s+/)[0] || "them"; }

  function openRoleSheet(h, x) {
    const d = state.cgGroup;
    if (!d || !d.group) return;
    cgRoleTarget = { groupId: d.group.id, hhName: h.name, person: x };
    renderRoleSheet();
    openSheet($("cgRoleSheet"), $("cgRoleSheet"));
  }

  function renderRoleSheet() {
    const t = cgRoleTarget;
    if (!t || !state.cgGroup) return;
    const x = t.person;
    const first = cgRoleFirst(x);
    $("cgRoleSheetTitle").textContent = x.name;
    $("cgrContext").textContent = t.hhName + " · " + state.cgGroup.group.name;
    setError($("cgrErr"), "");
    const roles = $("cgrRoles");
    roles.textContent = "";
    // Presentation only: the server refuses "Leader" for anyone but an elder.
    const opts = [["leader", "Leader"], ["support", "Support"], ["connector", "Connector"], ["member", "Member"], ["none", "None"]]
      .filter(function (o) { return o[0] !== "leader" || cgIsAdmin(); });
    const seg = cgStatusSeg("Role in the group for " + x.name, opts, x.teamRole || "none", function (v) { return cgSetRole(v); });
    seg.classList.add("cg-seg-roles");
    roles.appendChild(seg);
    $("cgrNote").textContent = x.linked
      ? "Uses " + first + "’s linked hub account. A role lets them see this group’s families and contact details."
      : "Gives " + first + " a hub sign-in using the email on the church list. Nothing is emailed: they sign in on their own phone with that email.";
    const adm = cgIsAdmin();
    $("cgrLinkWrap").hidden = !adm;
    $("cgrPicker").hidden = true;
    if (adm) {
      $("cgrLinkState").textContent = x.linked ? "Linked to a hub account." : "Not linked to a hub account yet. Link one if their hub email is different from the church list.";
      $("cgrLinkBtn").hidden = !!x.linked;
      $("cgrUnlinkBtn").hidden = !x.linked;
    }
  }

  async function cgSetRole(role) {
    const t = cgRoleTarget;
    if (!t) return false;
    setError($("cgrErr"), "");
    const x = t.person;
    const res = await api("cgSetFamilyRole", { token: token(), groupId: t.groupId, householdPersonId: x.id, teamRole: role });
    if (res.ok) {
      state.cgGroup = res;
      if (!$("viewGroup").hidden) renderGroup();
      closeAllSheets();
      cgRoleTarget = null;
      const first = cgRoleFirst(x);
      let msg = role === "none" ? first + " is no longer on the team." : first + " is now " + (CG_ROLE_LABELS[role] || "on the team").toLowerCase() + ".";
      if (res.account === "created") { msg += " A hub account was made from the church list email."; state.cgAdmin = null; }
      else if (res.grantedAreaRole) msg += " They can now open Community Groups.";
      toast(msg);
      cgRefreshOverview();   // an elder assigning themselves changes My group
      return true;
    }
    if (handleSignedOut(res)) return true;
    if (res.error === "not-found") { closeAllSheets(); cgRoleTarget = null; toast(messageFor(res)); loadGroup(routeParam("group")); return true; }
    setError($("cgrErr"), messageFor(res));
    if (res.duplicateName && cgIsAdmin()) cgRoleReveal();   // "There's already a hub account with this name": pick it
    return false;
  }

  /** Re-reads the group (so badges and link flags are current) and re-points the open sheet at the fresh person. */
  async function cgRoleRefresh() {
    const t = cgRoleTarget;
    if (!t) return;
    const res = await api("cgGetGroup", { token: token(), groupId: t.groupId });
    if (!res.ok) { if (!handleSignedOut(res)) toast(messageFor(res)); return; }
    state.cgGroup = res;
    if (!$("viewGroup").hidden) renderGroup();
    (res.placements || []).forEach(function (pl) {
      ((pl.household && pl.household.people) || []).forEach(function (y) { if (y.id === t.person.id) t.person = y; });
    });
    if (!$("cgRoleSheet").hidden) renderRoleSheet();
  }

  async function cgRoleReveal() {
    $("cgrPicker").hidden = false;
    $("cgrSearch").value = "";
    const list = $("cgrList");
    list.textContent = "";
    list.appendChild(el("p", "list-empty", "Loading…"));
    const seq = ++cgRoleSeq;
    if (!state.cgAdmin) {
      const res = await api("cgAdmin", { token: token() });
      if (seq !== cgRoleSeq || $("cgRoleSheet").hidden) return;
      if (!res.ok) {
        if (handleSignedOut(res)) return;
        list.textContent = "";
        list.appendChild(el("p", "list-empty", messageFor(res)));
        return;
      }
      state.cgAdmin = res;
    }
    renderRolePicker();
  }

  function renderRolePicker() {
    const list = $("cgrList");
    list.textContent = "";
    const q = $("cgrSearch").value.trim().toLowerCase();
    const rows = ((state.cgAdmin && state.cgAdmin.people) || []).filter(function (p) {
      return !q || String(p.name).toLowerCase().indexOf(q) !== -1;
    });
    if (!rows.length) { list.appendChild(el("p", "list-empty", q ? "No one matches “" + $("cgrSearch").value.trim() + "”." : "No one on the hub yet.")); return; }
    rows.slice(0, 100).forEach(function (p) {
      const row = el("div", "person cg-pick-row");
      const ini = el("span", "ini", initials(p.name));
      ini.setAttribute("aria-hidden", "true");
      row.appendChild(ini);
      const t = el("span", "grow");
      t.appendChild(el("span", "name", p.name));
      t.appendChild(el("span", "sub", p.elder ? "Elder" : p.groupLeader ? "Group leader" : "Hub account"));
      row.appendChild(t);
      row.appendChild(actionBtn("btn sage sm", "Link", function (b) { cgRoleLink(p, b); }));
      list.appendChild(row);
    });
    if (rows.length > 100) list.appendChild(el("p", "list-empty", "Showing 100 of " + rows.length + ". Search to narrow it down."));
  }

  async function cgRoleLink(person, btn) {
    const t = cgRoleTarget;
    if (!t) return;
    setBusy(btn, true);
    setError($("cgrErr"), "");
    const res = await api("cgLinkHouseholdPerson", { token: token(), householdPersonId: t.person.id, personId: person.id });
    setBusy(btn, false);
    if (res.ok) {
      t.person.linked = true;
      toast("Linked to " + person.name + ". Now choose a role.");
      await cgRoleRefresh();
      return;
    }
    if (handleSignedOut(res)) return;
    setError($("cgrErr"), messageFor(res));
  }

  $("cgrSearch").addEventListener("input", renderRolePicker);
  $("cgrLinkBtn").addEventListener("click", cgRoleReveal);
  $("cgrUnlinkBtn").addEventListener("click", async function () {
    const t = cgRoleTarget;
    if (!t) return;
    const btn = $("cgrUnlinkBtn");
    setBusy(btn, true);
    setError($("cgrErr"), "");
    const res = await api("cgLinkHouseholdPerson", { token: token(), householdPersonId: t.person.id, personId: "" });
    setBusy(btn, false);
    if (res.ok) { toast("Unlinked. Their team role stays, but the badge is hidden until they are linked again."); await cgRoleRefresh(); return; }
    if (handleSignedOut(res)) return;
    setError($("cgrErr"), messageFor(res));
  });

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
      cgRefreshOverview();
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
          cgRefreshOverview();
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
    else { $("cgGuideSkel").hidden = false; $("cgGuideBody").hidden = true; $("dqForm").hidden = true; }
    fetchGuide(function (err) {
      if (!err) { if (!$("viewGuide").hidden) renderGuide(); return; }
      if (!state.cgGuide) showListError($("cgGuideSkel"), $("cgGuideBody"), err, loadGuide);
      else toast(messageFor(err));
    });
  }

  /** Guide and materials, the old app's Guide tab: a Guide / Materials segment, tiles, "New this week" pills. */
  function renderGuide() {
    const d = state.cgGuide || {};
    const body = $("cgGuideBody");
    body.textContent = "";
    const pages = Array.isArray(d.pages) ? d.pages : [];
    const links = Array.isArray(d.links) ? d.links : [];
    const questions = Array.isArray(d.questions) ? d.questions : [];
    const seg = el("div", "seg cg-lift");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Show");
    const tabs = [["pages", "Guide" + (pages.length ? " · " + pages.length : "")],
      ["links", "Materials" + (links.length + questions.length ? " · " + (links.length + questions.length) : "")]];
    if (d.canEdit) tabs.push(["ask", "Post questions"]);
    else if (state.cgGuideSeg === "ask") state.cgGuideSeg = "links";
    if (tabs.length > 2) seg.classList.add("three");
    tabs.forEach(function (o) {
      const b = el("button", "", o[1]);
      b.type = "button";
      b.setAttribute("aria-pressed", state.cgGuideSeg === o[0] ? "true" : "false");
      b.addEventListener("click", function () {
        if (state.cgGuideSeg === o[0]) return;
        if (o[0] === "ask") dqStart(null);
        state.cgGuideSeg = o[0];
        renderGuide();
      });
      seg.appendChild(b);
    });
    body.appendChild(seg);

    $("dqForm").hidden = state.cgGuideSeg !== "ask";
    if (state.cgGuideSeg === "ask") {
      dqLoadSundays();
    } else if (state.cgGuideSeg !== "links") {
      body.appendChild(el("p", "small muted cg-lift", "The Leaders’ Guide, section by section, to read anytime."));
      if (d.canEdit) body.appendChild(actionBtn("btn sage block cg-lift", "Add page", function () { openGuideSheet(null, "page"); }));
      const list = el("div", "stack-sm");
      if (!pages.length) list.appendChild(emptyState("guide", "No guide pages yet", d.canEdit ? "Tap Add page to write the first one." : "Guide pages show up here once an elder adds them."));
      pages.forEach(function (p, i) {
        const a = el("a", "cg-item cg-item-head cg-lift");
        a.href = "#guide/" + encodeURIComponent(p.id);
        a.appendChild(cgTile("guide"));
        const t = el("span", "grow");
        t.appendChild(el("span", "tiny cg-section", "Section " + (i + 1)));
        t.appendChild(el("span", "name", p.title));
        if (p.subtitle) t.appendChild(el("span", "sub", p.subtitle));
        a.appendChild(t);
        a.appendChild(icon("chev", "chev"));
        list.appendChild(a);
      });
      body.appendChild(list);
    } else {
      if (questions.length) body.appendChild(dqList(questions));
      if (d.canEdit) body.appendChild(actionBtn("btn sage block cg-lift", "Add material", function () { openGuideSheet(null, "link"); }));
      const list = el("div", "stack-sm");
      if (!links.length && !questions.length) list.appendChild(emptyState("link", "No materials yet", d.canEdit ? "Add articles, videos or Drive files for leaders here." : "Materials show up here once an elder adds them."));
      links.forEach(function (m) {
        const item = el("div", "cg-item cg-lift");
        const head = el("div", "cg-item-head cg-static cg-mat");
        const hasUrl = !!(m.url && HTTPS_RE.test(m.url));
        head.appendChild(cgTile(hasUrl && /drive\.google|docs\.google/i.test(m.url) ? "file" : "link"));
        const t = el("span", "grow");
        const nm = el("span", "name", m.title);
        if (m.featured) nm.appendChild(el("span", "pill amber sm", "New this week"));
        t.appendChild(nm);
        if (m.note) t.appendChild(el("span", "sub", m.note));
        if (!hasUrl) t.appendChild(el("span", "pill amber sm cg-needs", "Needs a link"));
        else t.appendChild(el("span", "tiny muted", linkLabel(m.url) + (m.createdAt ? " · " + fmtDate(m.createdAt) : "")));
        head.appendChild(t);
        if (hasUrl) {
          const a = el("a", "btn sage sm", "Open");
          a.href = m.url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.setAttribute("aria-label", "Open " + m.title);
          head.appendChild(a);
        }
        item.appendChild(head);
        if (d.canEdit) {
          const foot = el("div", "cg-item-edit");
          foot.appendChild(actionBtn("btn ghost sm", "Edit", function () { openGuideSheet(m, "link"); }));
          item.appendChild(foot);
        }
        list.appendChild(item);
      });
      body.appendChild(list);
      if (d.canEdit && links.some(function (m) { return m.needsLink; })) {
        body.appendChild(cgHint("“Needs a link” items were uploaded files in the old app. Share each file from Google Drive, then tap Edit and paste the link. Only elders see these until then.", true));
      }
    }
    $("cgGuideSkel").hidden = true;
    body.hidden = false;
    cgLift(body);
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
    const q = page ? null : dqFind(id);
    if (q) { dqRenderPage(q, body, d.canEdit); return; }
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
    const pages = d.pages;
    const idx = pages.indexOf(page);
    body.appendChild(el("p", "eyebrow", "Leaders’ Guide · Section " + (idx + 1)));
    body.appendChild(el("h1", "cg-page-title", page.title));
    if (page.subtitle) body.appendChild(el("p", "cg-page-sub", page.subtitle));
    const content = el("div", "cg-md");
    content.appendChild(cgMarkdown(page.body));
    body.appendChild(content);
    const next = pages[idx + 1];
    const foot = el("div", "cg-page-foot");
    const a = el("a", "btn " + (next ? "primary" : "sage") + " block");
    if (next) { a.href = "#guide/" + encodeURIComponent(next.id); cgArrowLabel(a, "Next: " + next.title); }
    else { a.href = "#guide"; a.textContent = "Back to the Guide"; }
    foot.appendChild(a);
    body.appendChild(foot);
  }

  $("cgPageEdit").addEventListener("click", function () {
    const id = routeParam("guide");
    const q = dqFind(id);
    if (q) { dqStart(q); state.cgGuideSeg = "ask"; location.hash = "#guide"; return; }
    const page = state.cgGuide && (state.cgGuide.pages || []).filter(function (p) { return p.id === id; })[0];
    if (page) openGuideSheet(page, "page");
  });

  /* ---- weekly discussion questions: elders post them (Guide › Post questions), leaders read them in Materials ---- */

  // Which questions this phone has opened, so "New" goes away once they're read. Ids only, newest 60.
  const DQ_SEEN_KEY = "questions_seen";
  const DQ_NEW_DAYS = 14;   // unread questions stop saying "New" after two weeks
  const DQ_SHORT = 3;       // weeks shown before "Show earlier weeks"

  function dqSeen() {
    try { const a = JSON.parse(store.get(DQ_SEEN_KEY) || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; }
  }
  function dqMarkSeen(id) {
    const a = dqSeen();
    if (a.indexOf(id) !== -1) return;
    store.set(DQ_SEEN_KEY, JSON.stringify([id].concat(a).slice(0, 60)));
    cgTabs();
  }
  function dqIsNew(q) {
    return !!q && dqSeen().indexOf(q.id) === -1 && Date.now() - Date.parse(q.createdAt) < DQ_NEW_DAYS * 24 * 60 * 60 * 1000;
  }
  /** "Jan 3" (or "Sun, Jan 3"); the year only when it is more than six months away, so New Year weeks stay short. */
  function dqDay(ymd, weekday) {
    if (!YMD_RE.test(String(ymd || ""))) return "";
    const d = new Date(ymd + "T00:00:00Z");
    const opts = { month: "short", day: "numeric", timeZone: "UTC" };
    if (weekday) opts.weekday = "short";
    if (Math.abs(d.getTime() - Date.now()) > 183 * 24 * 60 * 60 * 1000) opts.year = "numeric";
    return d.toLocaleDateString(undefined, opts);
  }
  /** "Sunday, January 3" */
  function dqLongDay(ymd) {
    if (!YMD_RE.test(String(ymd || ""))) return "";
    return new Date(ymd + "T00:00:00Z").toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  }
  function dqFind(id) {
    const list = state.cgGuide && Array.isArray(state.cgGuide.questions) ? state.cgGuide.questions : [];
    return list.filter(function (q) { return q.id === id; })[0] || null;
  }

  /** The latest set: a green card, with "New" until this phone has opened it. Used in Materials and on Community Groups Home. */
  function dqFeature(q) {
    const a = el("a", "card brand dq-feature cg-lift");
    a.href = "#guide/" + encodeURIComponent(q.id);
    const top = el("span", "dq-tags");
    top.appendChild(el("span", "pill sm dq-tag", "Discussion questions"));
    if (dqIsNew(q)) top.appendChild(el("span", "pill amber sm", "New"));
    a.appendChild(top);
    a.appendChild(el("h2", "dq-feature-title", q.title));
    a.appendChild(el("p", "dq-passage", q.passage));
    const foot = el("div", "row between dq-feature-foot");
    foot.appendChild(el("span", "small muted", dqLongDay(q.sunday)));
    foot.appendChild(cgArrowLabel(el("span", "btn white"), "Open"));
    a.appendChild(foot);
    return a;
  }

  /** An earlier week, as a plain row. */
  function dqCard(q) {
    const a = el("a", "cg-item cg-item-head cg-lift dq-card");
    a.href = "#guide/" + encodeURIComponent(q.id);
    a.appendChild(cgTile("guide"));
    const t = el("span", "grow");
    t.appendChild(el("span", "name", q.title));
    t.appendChild(el("span", "sub", q.passage));
    const meta = el("span", "dq-meta");
    meta.appendChild(el("span", "pill ok sm", "Discussion questions"));
    meta.appendChild(el("span", "tiny muted", dqDay(q.sunday)));
    t.appendChild(meta);
    a.appendChild(t);
    a.appendChild(icon("chev", "chev"));
    return a;
  }

  function dqList(questions) {
    const box = el("div", "stack-sm");
    const all = state.dqAll || questions.length <= DQ_SHORT;
    (all ? questions : questions.slice(0, DQ_SHORT)).forEach(function (q, i) { box.appendChild(i === 0 ? dqFeature(q) : dqCard(q)); });
    if (!all) box.appendChild(actionBtn("btn ghost block cg-lift", "Show earlier weeks", function () { state.dqAll = true; renderGuide(); }));
    return box;
  }

  /** Pasted text → [{type: "q" | "sub" | "head" | "text", text}]. Numbered or bulleted lines are questions; with no
      numbers at all, every line that ends in "?" is one. Nothing is ever dropped or reworded. */
  function dqParse(src) {
    const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n").map(function (s) { return s.replace(/[\u00a0\t]+/g, " ").trim(); }).filter(Boolean);
    const NUM = /^(?:q(?:uestion)?\s*)?\d{1,2}\s*[.):]\s*/i;
    const BUL = /^[-*•●▪◦–]\s*/;
    const SUB = /^(?:[a-h]|[ivx]{1,4})[.)]\s+/i;
    const numbered = lines.some(function (s) { return NUM.test(s); });
    const bulleted = !numbered && lines.some(function (s) { return BUL.test(s); });
    return lines.map(function (s) {
      if (numbered && NUM.test(s)) return { type: "q", text: s.replace(NUM, "") };
      if (numbered && (BUL.test(s) || SUB.test(s))) return { type: "sub", text: s.replace(BUL, "").replace(SUB, "") };
      if (bulleted && BUL.test(s)) return { type: "q", text: s.replace(BUL, "") };
      if (!numbered && !bulleted && /\?["”’)]*$/.test(s)) return { type: "q", text: s };
      if (s.length <= 40 && !/[.!?,;]$/.test(s)) return { type: "head", text: s.replace(/^#+\s*/, "").replace(/:$/, "") };
      return { type: "text", text: s };
    });
  }

  /** The questions as leaders read them: one card each with its number, follow-ups inside the card, headings between. */
  function dqQuestions(src) {
    const box = el("div", "dq-text");
    let n = 0;
    let ol = null;
    let last = null;
    dqParse(src).forEach(function (b) {
      if (b.type === "q") {
        n++;
        if (!ol) { ol = el("ol"); ol.start = n; box.appendChild(ol); }
        const li = el("li", "dq-q cg-lift");
        const num = el("span", "dq-num", String(n));
        num.setAttribute("aria-hidden", "true"); // the list numbers itself for screen readers
        li.appendChild(num);
        last = el("div", "grow");
        const p = el("p");
        cgInline(p, b.text);
        last.appendChild(p);
        li.appendChild(last);
        ol.appendChild(li);
      } else if (b.type === "sub" && ol) {
        let ul = last.querySelector("ul");
        if (!ul) { ul = el("ul"); last.appendChild(ul); }
        const li = el("li");
        cgInline(li, b.text);
        ul.appendChild(li);
      } else {
        ol = null;
        const p = el(b.type === "head" ? "h2" : "p", b.type === "head" ? "dq-head" : "dq-note");
        cgInline(p, b.text);
        box.appendChild(p);
      }
    });
    return box;
  }

  function dqRenderPage(q, body, canEdit) {
    $("cgPageTitle").textContent = "Discussion questions";
    $("cgPageEdit").hidden = !canEdit;
    state.cgGuideSeg = "links"; // Back goes to Materials, where the card is
    const hero = el("section", "card brand dq-hero");
    hero.appendChild(el("h1", "", q.title));
    hero.appendChild(el("p", "dq-passage", q.passage));
    hero.appendChild(el("p", "small muted dq-when", [dqLongDay(q.sunday), q.preacher].filter(Boolean).join(" · ")));
    body.appendChild(hero);
    body.appendChild(dqQuestions(q.body));
    const foot = el("div", "cg-page-foot");
    const a = el("a", "btn sage block", "Back to Materials");
    a.href = "#guide";
    foot.appendChild(a);
    body.appendChild(foot);
    cgLift(body);
    dqMarkSeen(q.id);
  }

  /* the elders' form */

  /** What the preaching calendar gives for one Sunday. Its Passage column sometimes holds a topic instead of a text, and
      its Series column sometimes holds that week's title, so this only suggests; the elder can change both. */
  function dqSuggest(row) {
    const text = String((row && row.passage) || "").trim();
    const series = String((row && row.series) || "").trim();
    const isText = /\d/.test(text);
    const seriesIsTitle = !!series && text.toLowerCase().indexOf(series.toLowerCase()) === -1;
    return { passage: isText ? text : "", title: !isText && text ? text : seriesIsTitle ? series : "" };
  }

  /** The next Sundays, from the preaching calendar when it has them (plain dates otherwise). */
  async function dqLoadSundays() {
    if (state.dqSundays) { dqFillSundays(); return; }
    $("dqSunday").textContent = "";
    const wait = el("option", "", "Loading the calendar…");
    wait.value = "";
    $("dqSunday").appendChild(wait);
    const res = await api("getPreaching", { token: token() });
    if (!state.me) return;
    if (handleSignedOut(res)) return;
    let rows = res.ok && Array.isArray(res.upcoming) ? res.upcoming.slice(0, 10) : [];
    if (!rows.length) {
      let d = localYmd();
      while (new Date(d + "T00:00:00Z").getUTCDay() !== 0) d = addDaysYmd(d, 1);
      for (let i = 0; i < 10; i++) rows.push({ date: addDaysYmd(d, i * 7), passage: "", series: "", preacher: "" });
    }
    state.dqSundays = rows;
    dqFillSundays();
  }

  let dqTouched = {};       // fields the elder has typed in, so changing the date never overwrites them
  let dqFormReady = false;

  function dqStart(q) {
    state.dqEdit = q || null;
    dqTouched = {};
    dqFormReady = false;
    $("dqBody").value = q ? q.body : "";
    $("dqEmail").checked = true;
    setError($("dqErr"), "");
  }

  function dqFillSundays() {
    if (dqFormReady) return;
    dqFormReady = true;
    const q = state.dqEdit;
    const posted = {};
    ((state.cgGuide && state.cgGuide.questions) || []).forEach(function (x) { posted[x.sunday] = x; });
    const rows = state.dqSundays.slice();
    if (q && !rows.some(function (r) { return r.date === q.sunday; })) rows.unshift({ date: q.sunday, passage: q.passage, series: q.title, preacher: q.preacher });
    const sel = $("dqSunday");
    sel.textContent = "";
    rows.forEach(function (r) {
      const o = el("option", "", [dqDay(r.date, true), r.preacher].filter(Boolean).join(" · ") + (posted[r.date] && !(q && q.sunday === r.date) ? " (posted)" : ""));
      o.value = r.date;
      sel.appendChild(o);
    });
    const open = rows.filter(function (r) { return !posted[r.date]; })[0];
    sel.value = q ? q.sunday : (open || rows[0]).date;
    $("dqPassage").value = q ? q.passage : "";
    $("dqTitle").value = q ? q.title : "";
    if (q) dqTouched = { dqPassage: true, dqTitle: true };
    $("dqEmailWrap").hidden = !!q;
    const to = (state.cgGuide && state.cgGuide.questionsEmail) || null;
    $("dqEmailTo").hidden = !!q || !to;
    if (to) $("dqEmailTo").textContent = to.count
      ? "Goes to " + plural(to.count, "leader", "leaders") + " in " + dqNames(to.groups) + "."
      : "No group has a leader with an account yet, so nobody would get it.";
    $("dqDeleteWrap").hidden = !q;
    $("dqSave").querySelector(".btn-label").textContent = q ? "Save changes" : "Post to Materials";
    dqPickSunday();
    dqCount();
  }

  function dqNames(a) { return a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]; }

  function dqRow() { return (state.dqSundays || []).filter(function (r) { return r.date === $("dqSunday").value; })[0] || null; }

  function dqPickSunday() {
    const sg = dqSuggest(dqRow());
    if (!dqTouched.dqPassage) $("dqPassage").value = sg.passage;
    if (!dqTouched.dqTitle) $("dqTitle").value = sg.title;
    $("dqHint").hidden = !!state.dqEdit || !(sg.passage || sg.title);
    setError($("dqErr"), "");
  }

  function dqCount() {
    const n = dqParse($("dqBody").value).filter(function (b) { return b.type === "q"; }).length;
    $("dqCount").textContent = n ? "Leaders will see " + plural(n, "question", "questions") + "." : "One question per line. Numbers are fine too.";
  }

  $("dqSunday").addEventListener("change", dqPickSunday);
  $("dqBody").addEventListener("input", dqCount);
  ["dqPassage", "dqTitle"].forEach(function (id) { $(id).addEventListener("input", function () { dqTouched[id] = true; }); });

  $("dqForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const need = [["dqPassage", "Add the passage."], ["dqTitle", "Add the sermon title."], ["dqBody", "Paste the questions."]]
      .filter(function (x) { return !$(x[0]).value.trim(); })[0];
    if (need) { setError($("dqErr"), need[1]); $(need[0]).focus(); return; }
    const was = state.dqEdit;
    const row = dqRow();
    const payload = { token: token(), sunday: $("dqSunday").value, passage: $("dqPassage").value, title: $("dqTitle").value,
      preacher: row ? row.preacher : was ? was.preacher : "", body: $("dqBody").value };
    if (was) payload.id = was.id;
    else payload.email = $("dqEmail").checked;
    const btn = $("dqSave");
    setBusy(btn, true);
    setError($("dqErr"), "");
    const res = await api("cgSaveQuestions", payload);
    setBusy(btn, false);
    if (res.ok && res.item) {
      dqMarkSeen(res.item.id); // not "New" to the elder who posted it
      const d = state.cgGuide || (state.cgGuide = { pages: [], links: [], canEdit: true });
      d.questions = (d.questions || []).filter(function (x) { return x.id !== res.item.id; }).concat(res.item)
        .sort(function (a, b) { return a.sunday < b.sunday ? 1 : -1; });
      dqStart(null);
      state.cgGuideSeg = "links";
      renderGuide();
      window.scrollTo(0, 0);
      toast(was ? "Saved."
        : res.emailPaused ? "Posted. The email didn’t go out because today’s email limit is close."
        : res.emailFailed ? "Posted. " + plural(res.emailed, "leader", "leaders") + " emailed, but " + res.emailFailed + " didn’t go through."
        : res.emailed ? "Posted, and " + plural(res.emailed, "leader", "leaders") + " emailed." : "Posted.");
      cgRefreshOverview();
      return;
    }
    if (handleSignedOut(res)) return;
    setError($("dqErr"), messageFor(res));
    const focus = { sunday: "dqSunday", passage: "dqPassage", title: "dqTitle", body: "dqBody" }[res.field];
    if (focus) $(focus).focus();
  });

  $("dqDelete").addEventListener("click", function () {
    const q = state.dqEdit;
    if (!q) return;
    openConfirm({
      title: "Delete “" + q.title + "”?",
      text: "The questions disappear from Materials for everyone.",
      okLabel: "Delete",
      run: async function () {
        const res = await api("cgDeleteQuestions", { token: token(), id: q.id });
        if (!res.ok && res.error !== "not-found") return handleSignedOut(res) ? null : messageFor(res);
        if (state.cgGuide) state.cgGuide.questions = (state.cgGuide.questions || []).filter(function (x) { return x.id !== q.id; });
        closeAllSheets();
        dqStart(null);
        state.cgGuideSeg = "links";
        renderGuide();
        toast(res.ok ? "Deleted." : messageFor(res));
        cgRefreshOverview();
        return null;
      }
    });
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
      if (res.item.kind === "link") cgRefreshOverview(); // Home's "New this week" card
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
          if (item.kind === "link") cgRefreshOverview();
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
        // Old app admin row: name, time · area, team and counts; Edit and Open stacked on the right.
        const card = el("div", "cg-item");
        const head = el("div", "cg-item-head cg-static cg-adm-row");
        const t = el("span", "grow");
        t.appendChild(el("span", "name", g.name));
        t.appendChild(el("span", "sub", cgWhere(g) || "No time or area yet"));
        t.appendChild(el("span", "tiny muted cg-adm-line", cgLeaders(g) + " · " + cgCountLine(g.counts)));
        head.appendChild(t);
        const acts = el("div", "cg-adm-btns");
        acts.appendChild(actionBtn("btn sage sm", "Edit", function () { openGroupSheet(g); }));
        const open = el("a", "btn ghost sm", "Open");
        open.href = "#group/" + encodeURIComponent(g.id);
        open.setAttribute("aria-label", "Open " + g.name);
        acts.appendChild(open);
        head.appendChild(acts);
        card.appendChild(head);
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
      cgRefreshOverview();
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
      cgRefreshOverview(); // assigning yourself changes your My group tab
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
          cgRefreshOverview();
          loadCgAdmin();
          return null;
        }
        if (handleSignedOut(res)) return null;
        return messageFor(res);
      }
    });
  });

  /* ---------------- Journey Class (#journey/{tab}) ---------------- */

  // One bundle (journeyGet) feeds every tab; writes answer with a fresh bundle, so no tab keeps its own copy.
  // Everything is drawn with createElement / textContent. Contact fields only exist in the bundle for callers with the
  // "contact" capability (the server leaves them out otherwise), so the UI just shows what it is given.
  const JC_TAB_LIST = [["invite", "Invite", "invite"], ["dashboard", "Dashboard", ""], ["schedule", "Schedule", ""],
    ["attendance", "Attendance", "attendance"], ["students", "Students", "students"], ["interviews", "Interviews", "interviews"],
    ["childcare", "Childcare", "childcare"]];
  const JC_PROSPECT = {
    "": { label: "", cls: "", tone: "none" },
    going_to_reach_out: { label: "Going to reach out", cls: "pill sm", tone: "none" },
    reached_out: { label: "Reached out", cls: "pill sm amber", tone: "reached" },
    committed: { label: "Committed", cls: "pill sm ok", tone: "committed" },
    not_now: { label: "Not now", cls: "pill sm", tone: "none" }
  };
  const JC_BG = { "": ["Not recorded", "pill sm"], not_started: ["Not started", "pill sm"], requested: ["Requested", "pill sm amber"],
    pending: ["Pending", "pill sm amber"], cleared: ["Cleared", "pill sm ok"], expired: ["Expired", "pill sm danger"],
    not_required: ["Not required", "pill sm ok"] };
  const JC_PACE = { met: ["Met", "pill sm ok", "committed"], on_track: ["On track", "pill sm ok", "none"],
    at_risk: ["At risk", "pill sm amber", "reached"], below: ["Below pace", "pill sm danger", "none"] };
  const JC_INTERVIEW = { ready: "pill sm ok", scheduled: "pill sm ok", undecided: "pill sm amber", needs_questionnaire: "pill sm amber",
    needs_interview_date: "pill sm amber", needs_sessions: "pill sm danger", not_joining: "pill sm" };
  const JC_JOINING = [["", "Not asked yet"], ["yes", "Yes"], ["undecided", "Undecided"], ["no", "No"]];
  let jcQuietTimer = 0;
  let jcPending = 0;   // attendance taps still waiting for the server (the quiet refresh waits for them)

  function jcTab() {
    const t = routeParam("journey");
    const ok = JC_TAB_LIST.some(function (x) { return x[0] === t && jcTabAllowed(x); });
    return ok ? t : "dashboard";
  }
  function jcTabAllowed(x) { return !x[2] || !state.jc || !!(state.jc.can && state.jc.can[x[2]]); }
  function jcCan(cap) { return !!(state.jc && state.jc.can && state.jc.can[cap]); }
  function jcFrozen() { return !!(state.jc && state.jc.term && state.jc.term.status === "archived"); }

  function enterJourney() {
    if (state.jc) { jcRender(); jcLoad(true); }
    else jcLoad(false);
  }

  /** Loads the bundle for the shown term. quiet: keep what's on screen and only re-render on success. */
  async function jcLoad(quiet) {
    const seq = ++jcSeq;
    if (!quiet) { $("jcSkel").hidden = false; $("jcBody").hidden = true; }
    const payload = { token: token() };
    if (state.jcTermId) payload.termId = state.jcTermId;
    const res = await api("journeyGet", payload);
    if (seq !== jcSeq || !state.me) return;
    if (res.ok) {
      jcSetBundle(res);
      if (!$("viewJourney").hidden) jcRender();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (res.error === "not-found" && state.jcTermId) { state.jcTermId = null; jcLoad(quiet); return; } // term removed: back to the current one
    if (!state.jc) { showListError($("jcSkel"), $("jcBody"), res, function () { jcLoad(false); }); return; }
    if (!quiet) {
      toast(messageFor(res));
      state.jcTermId = state.jc.term && !state.jc.term.current ? state.jc.term.id : null; // stay on what was shown
      if (!$("viewJourney").hidden) jcRender();
    }
  }

  function jcSetBundle(res) {
    const oldTerm = state.jc && state.jc.term ? state.jc.term.id : "";
    state.jc = res;
    state.jcTermId = res.term && !res.term.current ? res.term.id : null;
    if ((res.term ? res.term.id : "") !== oldTerm) { state.jcWeek = 0; state.jcCcWeek = 0; }
  }

  /** A debounced background refresh (after attendance taps) that waits for taps still in flight. */
  function jcQuietRefresh() {
    clearTimeout(jcQuietTimer);
    jcQuietTimer = setTimeout(function () {
      if (jcPending) { jcQuietRefresh(); return; }
      if (state.me && !$("viewJourney").hidden) jcLoad(true);
    }, 1500);
  }

  /**
   * Every Journey write. Adds the token and the shown term, applies the returned bundle and re-renders.
   * Resolves to { res } on success, or { error } with the message to show (error "" = already handled).
   */
  async function jcWrite(action, payload) {
    const body = Object.assign({ token: token() }, payload || {});
    if (body.termId === undefined && state.jc && state.jc.term) body.termId = state.jc.term.id;
    const res = await api(action, body);
    if (res.ok) {
      jcSetBundle(res);
      if (!$("viewJourney").hidden) jcRender();
      return { res: res };
    }
    if (handleSignedOut(res)) return { error: "" };
    if (res.error === "forbidden" && /is for elders/.test(res.message || "")) { leaveArea(res); return { error: "" }; }
    return { error: messageFor(res) };
  }

  function jcRender() {
    const d = state.jc;
    if (!d) return;
    const tab = jcTab();
    $("jcSkel").hidden = true;
    $("jcDemo").hidden = !d.demo;
    const body = $("jcBody");
    body.textContent = "";
    body.hidden = false;
    const pane = { invite: jcInvitePane, dashboard: jcDashboardPane, schedule: jcSchedulePane, attendance: jcAttendancePane,
      students: jcStudentsPane, interviews: jcInterviewsPane, childcare: jcChildcarePane }[tab];
    // Hero first (each pane makes its own), then the tab pills, then the pane's lists.
    const parts = pane(d);
    body.appendChild(parts.hero);
    body.appendChild(jcTabs(tab));
    if (d.term && d.term.status === "archived" && tab !== "invite") {
      const h = el("div", "hintcard warn");
      h.appendChild(icon("warn"));
      h.appendChild(el("span", "", "“" + d.term.name + "” is archived, so it’s read-only. Restore it in Schedule › Edit term."));
      body.appendChild(h);
    }
    parts.nodes.forEach(function (n) { if (n) body.appendChild(n); });
    // Keep the active pill in view in the sideways-scrolling tab row (without scrolling the page).
    const nav = body.querySelector(".jc-tabs");
    const cur = nav && nav.querySelector(".jc-tab[aria-current=page]");
    if (cur) nav.scrollLeft = Math.max(0, cur.offsetLeft - (nav.clientWidth - cur.offsetWidth) / 2);
  }

  /** Brand hero: headline with one mint word, short lede. The small line above is only for a chapter and week. */
  function jcHero(eyebrow, lead, accent, tail, lede) {
    const card = el("section", "card brand jc-hero");
    if (eyebrow) card.appendChild(el("p", "eyebrow", eyebrow));
    const h = el("h1", "");
    if (lead) h.appendChild(document.createTextNode(lead));
    if (accent) h.appendChild(el("em", "", accent));
    if (tail) h.appendChild(document.createTextNode(tail));
    card.appendChild(h);
    if (lede) card.appendChild(el("p", "jc-lede", lede));
    return card;
  }
  /** Hero headline from a free text (chapter title): the last word is the mint one. */
  function jcHeroText(eyebrow, text, lede) {
    const t = String(text || "").trim();
    const i = t.lastIndexOf(" ");
    return i === -1 ? jcHero(eyebrow, "", t, "", lede) : jcHero(eyebrow, t.slice(0, i + 1), t.slice(i + 1), "", lede);
  }

  function jcTabs(active) {
    const nav = el("nav", "jc-tabs");
    nav.setAttribute("aria-label", "Journey Class sections");
    JC_TAB_LIST.forEach(function (x) {
      if (!jcTabAllowed(x)) return;
      const a = el("a", "jc-tab", x[1]);
      a.href = "#journey/" + x[0];
      if (x[0] === active) a.setAttribute("aria-current", "page");
      nav.appendChild(a);
    });
    return nav;
  }

  /** A "person" row (button when onClick): initials, name, sub line, pills; trailing node optional. */
  function jcRow(o) {
    const row = el(o.onClick ? "button" : "div", "person jc-row");
    if (o.onClick) { row.type = "button"; row.addEventListener("click", o.onClick); }
    const ini = el("span", "ini cg-st-" + (o.tone || "none"), initials(o.name));
    ini.setAttribute("aria-hidden", "true");
    row.appendChild(ini);
    const g = el("span", "grow");
    g.appendChild(el("span", "name", o.name));
    if (o.sub) g.appendChild(el("span", "sub", o.sub));
    const pills = (o.pills || []).filter(function (p) { return p && p[0]; });
    if (pills.length) {
      const box = el("span", "pills");
      pills.forEach(function (p) { box.appendChild(el("span", p[1] || "pill sm", p[0])); });
      g.appendChild(box);
    }
    row.appendChild(g);
    if (o.trail) row.appendChild(o.trail);
    else if (o.onClick) row.appendChild(icon("chev", "chev"));
    return row;
  }

  function jcList(rows, emptyText) {
    const card = el("div", "card list-card");
    if (!rows.length) card.appendChild(el("p", "list-empty", emptyText));
    rows.forEach(function (r) { card.appendChild(r); });
    return card;
  }

  function jcLabel(text) { return el("p", "label", text); }

  function jcBtnRow(btns) {
    const r = el("div", "row jc-actions");
    btns.filter(Boolean).forEach(function (b) { r.appendChild(b); });
    return r.childNodes.length ? r : null;
  }

  /** The "no term yet" pane body (every tab but Invite needs a term). */
  function jcNoTerm() {
    const box = emptyState("journey_class", "No term yet", jcCan("terms")
      ? "Add the first Journey Class term to get the schedule, attendance and interviews going."
      : "An elder adds the term in Schedule.");
    if (jcCan("terms")) box.appendChild(actionBtn("btn primary sm", "New term", function () { jcTermSheet(null); }));
    return box;
  }

  function jcWeekTitle(w) {
    if (!w) return "";
    return (w.chapter ? "Ch. " + w.chapter : "Week " + w.week) + (w.chapterTitle ? " · " + w.chapterTitle : "");
  }

  function jcFindWeek(n) { return (state.jc.weeks || []).filter(function (w) { return w.week === n; })[0] || null; }

  /** Week picker: one round button per week; the current week is marked. */
  function jcWeekPicker(selected, onPick) {
    const box = el("div", "jc-weekpick");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Week");
    (state.jc.weeks || []).forEach(function (w) {
      const b = el("button", w.week === state.jc.currentWeek ? "now" : "", String(w.week));
      b.type = "button";
      b.setAttribute("aria-pressed", w.week === selected ? "true" : "false");
      b.setAttribute("aria-label", "Week " + w.week + (w.date ? ", " + fmtDay(w.date) : "") + (w.week === state.jc.currentWeek ? ", this week" : ""));
      b.addEventListener("click", function () { onPick(w.week); });
      box.appendChild(b);
    });
    return box;
  }

  function jcStat(value, label, href) {
    const st = el(href ? "a" : "div", "cg-stat");
    if (href) st.href = href;
    st.appendChild(el("b", "", value === null || value === undefined ? "—" : String(value)));
    st.appendChild(el("span", "", label));
    return st;
  }

  function jcTel(phone) { return "tel:" + String(phone || "").replace(/[^0-9+]/g, ""); }

  /** Contact chips (tel: / mailto: built from stored fields; never a stored URL). */
  function jcContacts(o) {
    const box = el("div", "pills jc-contacts");
    if (o.phone && /[0-9]/.test(o.phone)) {
      const a = el("a", "linkchip");
      a.href = jcTel(o.phone);
      a.appendChild(icon("phone"));
      a.appendChild(document.createTextNode(o.phone));
      box.appendChild(a);
    }
    if (o.email && EMAIL_RE.test(o.email)) {
      const a = el("a", "linkchip");
      a.href = "mailto:" + o.email;
      a.appendChild(icon("link"));
      a.appendChild(document.createTextNode(o.email));
      box.appendChild(a);
    }
    return box.childNodes.length ? box : null;
  }

  /* ---- the sheet + a small form builder (createElement only) ---- */

  function jcSheet(title, context, nodes) {
    $("jcSheetTitle").textContent = title;
    const ctx = $("jcSheetContext");
    ctx.textContent = context || "";
    ctx.hidden = !context;
    const body = $("jcSheetBody");
    body.textContent = "";
    nodes.forEach(function (n) { if (n) body.appendChild(n); });
    const sheet = $("jcSheet");
    if (sheet.hidden) openSheet(sheet, body.querySelector("input,select,textarea") || null);
  }

  /**
   * fields: [{ key, label, type: text|textarea|date|time|number|select|check|tel|email, value, options, max, hint, list }].
   * save(values) resolves to an error message (shown under the form) or "" / null when done.
   */
  function jcForm(fields, submitLabel, save) {
    const form = el("form", "jc-form");
    form.noValidate = true;
    const inputs = {};
    fields.forEach(function (f) {
      if (!f) return;
      if (f.type === "check") {
        const lab = el("label", "check");
        const i = el("input");
        i.type = "checkbox";
        i.checked = !!f.value;
        lab.appendChild(i);
        lab.appendChild(el("span", "", f.label));
        form.appendChild(lab);
        inputs[f.key] = i;
        return;
      }
      const lab = el("label", "field");
      lab.appendChild(el("span", "", f.label));
      let i;
      if (f.type === "textarea") { i = el("textarea", "input"); i.rows = f.rows || 3; }
      else if (f.type === "select") {
        i = el("select", "input");
        f.options.forEach(function (o) { const op = el("option", "", o[1]); op.value = o[0]; i.appendChild(op); });
      } else {
        i = el("input", "input");
        i.type = f.type || "text";
        i.autocomplete = "off";
      }
      if (f.type === "number") { i.inputMode = "numeric"; i.min = "1"; i.max = "16"; i.step = "1"; }
      if (f.max) i.maxLength = f.max;
      if (f.list) i.setAttribute("list", f.list);
      i.value = f.value === undefined || f.value === null ? "" : String(f.value);
      lab.appendChild(i);
      if (f.hint) lab.appendChild(el("small", "hint", f.hint));
      form.appendChild(lab);
      inputs[f.key] = i;
    });
    const err = el("p", "err");
    err.setAttribute("role", "alert");
    form.appendChild(err);
    const btn = el("button", "btn primary block");
    btn.type = "submit";
    btn.appendChild(el("span", "btn-label", submitLabel || "Save"));
    form.appendChild(btn);
    form.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      if (btn.disabled) return;
      const v = {};
      Object.keys(inputs).forEach(function (k) {
        const i = inputs[k];
        v[k] = i.type === "checkbox" ? i.checked : i.tagName === "TEXTAREA" ? i.value : i.value.trim();
      });
      setError(err, "");
      setBusy(btn, true);
      let msg = null;
      try { msg = await save(v); } catch (e) { msg = MESSAGES["server-error"]; }
      setBusy(btn, false);
      if (msg) setError(err, msg);
    });
    return form;
  }

  /** Runs a write from a sheet: closes the sheet on success (or calls then(res)); returns the error for the form. */
  async function jcSave(action, payload, then) {
    const r = await jcWrite(action, payload);
    if (r.error !== undefined) return r.error;
    if (then) then(r.res);
    else closeSheet($("jcSheet"));
    return "";
  }

  function jcRemoveBtn(label, title, text, kind, id, done) {
    const wrap = el("div", "jc-remove");
    wrap.appendChild(el("hr", "soft"));
    wrap.appendChild(actionBtn("btn danger block", label, function () {
      openConfirm({ title: title, text: text, okLabel: "Remove", run: async function () {
        const r = await jcWrite("jcDelete", { kind: kind, id: id });
        if (r.error) return r.error;
        if (r.error === "") return null;
        closeSheet($("jcSheet"));
        if (done) done(r.res);
        return null;
      } });
    }));
    return wrap;
  }

  /* ---- Invite ---- */

  function jcInvitePane(d) {
    const list = d.prospects || [];
    const groups = {
      open: list.filter(function (p) { return p.status !== "committed" && p.status !== "not_now"; }),
      mine: list.filter(function (p) { return p.mine && p.status !== "committed"; }),
      committed: list.filter(function (p) { return p.status === "committed"; }),
      parked: list.filter(function (p) { return p.status === "not_now"; })
    };
    const unclaimed = groups.open.filter(function (p) { return !p.claimedBy && !p.claimedByName; }).length;
    const hero = jcHero("", "Invite them ", "in.", "",
      plural(groups.open.length, "person", "people") + " to reach. " + (unclaimed ? plural(unclaimed, "person isn’t", "people aren’t") + " claimed yet. Claim someone so nobody gets two calls."
        : "Everyone on the list has someone reaching out."));
    const nodes = [];
    const seg = el("div", "seg jc-seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Show");
    [["open", "Open"], ["mine", "Mine"], ["committed", "Committed"], ["parked", "Not now"]].forEach(function (f) {
      const b = el("button", "", f[1] + " " + groups[f[0]].length);
      b.type = "button";
      b.setAttribute("aria-pressed", state.jcInvite === f[0] ? "true" : "false");
      b.addEventListener("click", function () { state.jcInvite = f[0]; jcRender(); });
      seg.appendChild(b);
    });
    nodes.push(seg);
    nodes.push(jcBtnRow([actionBtn("btn sage sm", "Add person", function () { jcProspectForm(null); })]));
    if (!d.pcSync) {
      const h = el("div", "hintcard");
      h.appendChild(icon("info"));
      h.appendChild(el("span", "", "Planning Center sync is off for now, so people are added here by hand. It turns on after the hub moves to the church’s own address."));
      nodes.push(h);
    }
    const shown = groups[state.jcInvite] || groups.open;
    if (!list.length) {
      nodes.push(emptyState("people", "Nobody on the list yet", "Add someone who has been coming for a while and might be ready for Journey Class."));
      return { hero: hero, nodes: nodes };
    }
    const empty = { open: "Everyone on the list has been marked committed or not now.", mine: "You haven’t claimed anyone yet. Open a person and tap “I’ll reach out”.",
      committed: "Nobody has committed yet.", parked: "Nobody is parked as “not now”." }[state.jcInvite] || "";
    nodes.push(jcList(shown.map(function (p) {
      const st = JC_PROSPECT[p.status] || JC_PROSPECT[""];
      const bits = [];
      if (p.monthsAt !== null && p.monthsAt !== undefined) bits.push(p.monthsAt < 1 ? "New this month" : "Here " + plural(p.monthsAt, "month", "months"));
      bits.push(p.mine ? "Claimed by you" : p.claimedByName ? "Claimed by " + p.claimedByName : "Not claimed");
      return jcRow({ name: p.name, tone: st.tone, sub: bits.join(" · "), pills: [[st.label, st.cls], p.source === "planningcenter" ? ["Planning Center", "pill sm"] : null],
        onClick: function () { jcProspectSheet(p.id); } });
    }), empty));
    return { hero: hero, nodes: nodes };
  }

  function jcProspectSheet(id) {
    const p = (state.jc.prospects || []).filter(function (x) { return x.id === id; })[0];
    if (!p) { closeSheet($("jcSheet")); return; }
    const reopen = function () { jcProspectSheet(id); };
    const nodes = [];
    const ctx = [];
    if (p.household) ctx.push(p.household);
    if (p.firstSeen) ctx.push("First came " + fmtDay(p.firstSeen));
    ctx.push(p.source === "planningcenter" ? "From Planning Center" : "Added by hand");
    nodes.push(jcContacts(p));
    if (p.notes) nodes.push(el("p", "small jc-notes", p.notes));

    // Claim: one elder per person, so nobody gets two calls.
    const claim = el("div", "jc-block");
    claim.appendChild(el("p", "field-label", "Who’s reaching out"));
    const held = !!p.claimedBy || !!p.claimedByName;
    claim.appendChild(el("p", "small muted", p.mine ? "You are." : held ? p.claimedByName + " is." : "Nobody yet."));
    const claimBtns = [];
    if (!held) claimBtns.push(actionBtn("btn primary sm", "I’ll reach out", async function (b) {
      setBusy(b, true);
      const r = await jcWrite("jcClaimProspect", { id: p.id, op: "claim" });
      setBusy(b, false);
      if (r.error) toast(r.error); else if (r.res) reopen();
    }));
    if (held && (p.mine || jcCan("claimsAdmin"))) claimBtns.push(actionBtn("btn ghost sm", p.mine ? "Release" : "Release claim", async function (b) {
      setBusy(b, true);
      const r = await jcWrite("jcClaimProspect", { id: p.id, op: "unclaim" });
      setBusy(b, false);
      if (r.error) toast(r.error); else if (r.res) reopen();
    }));
    const btnRow = jcBtnRow(claimBtns);
    if (btnRow) claim.appendChild(btnRow);
    if (!held || p.mine || jcCan("claimsAdmin")) {
      const others = (state.jc.elders || []).filter(function (e) { return e.id !== p.claimedBy; });
      if (others.length) {
        const r = el("div", "row jc-assign");
        const sel = el("select", "input");
        sel.setAttribute("aria-label", "Hand to");
        others.forEach(function (e) { const o = el("option", "", e.name); o.value = e.id; sel.appendChild(o); });
        r.appendChild(sel);
        r.appendChild(actionBtn("btn sage sm", "Hand to", async function (b) {
          setBusy(b, true);
          const res = await jcWrite("jcClaimProspect", { id: p.id, op: "assign", personId: sel.value });
          setBusy(b, false);
          if (res.error) toast(res.error); else if (res.res) { toast("Handed to " + sel.options[sel.selectedIndex].textContent + "."); reopen(); }
        }));
        claim.appendChild(r);
      }
    }
    nodes.push(claim);

    // Status marker
    const stBox = el("div", "jc-block");
    stBox.appendChild(el("p", "field-label", "Where things are"));
    const opts = [["going_to_reach_out", "Going to"], ["reached_out", "Reached out"], ["committed", "Committed"], ["not_now", "Not now"]];
    if (!jcCan("students")) opts.splice(2, 1);
    stBox.appendChild(cgStatusSeg("Status", opts, p.status, async function (v) {
      const r = await jcWrite("jcSetProspectStatus", { id: p.id, status: v });
      if (r.error !== undefined) { if (r.error) toast(r.error); return false; }
      const res = r.res;
      if (res.studentId && v === "committed") toast("Added to the " + (res.term ? res.term.name : "term") + " student list.");
      else if (res.studentRemoved) toast("Taken off the student list.");
      else if (res.studentKept) toast("Still on the student list: attendance or interview details are already recorded.");
      reopen();
      return true;
    }));
    if (p.status) {
      stBox.appendChild(actionBtn("btn ghost sm", "Clear marker", async function (b) {
        setBusy(b, true);
        const r = await jcWrite("jcSetProspectStatus", { id: p.id, status: "" });
        setBusy(b, false);
        if (r.error) toast(r.error);
        else if (r.res) { if (r.res.studentRemoved) toast("Taken off the student list."); reopen(); }
      }));
    }
    if (p.statusByName && p.statusAt) stBox.appendChild(el("p", "hint", "Last marked by " + p.statusByName + " · " + fmtDate(p.statusAt)));
    nodes.push(stBox);

    nodes.push(jcBtnRow([actionBtn("btn sage sm", "Edit details", function () { jcProspectForm(p); })]));
    nodes.push(jcRemoveBtn("Remove from the list", "Remove " + p.name + "?", p.status === "committed"
      ? "They come off the Invite list. They stay on the student list." : "They come off the Invite list. Nothing else changes.",
      "prospect", p.id));
    jcSheet(p.name, ctx.join(" · "), nodes);
  }

  function jcProspectForm(p) {
    const contact = jcCan("contact");
    const fields = [
      { key: "name", label: "Name", value: p ? p.name : "", max: 80 },
      contact ? { key: "phone", label: "Phone", type: "tel", value: p ? p.phone : "", max: 40 } : null,
      contact ? { key: "email", label: "Email", type: "email", value: p ? p.email : "", max: 120 } : null,
      contact ? { key: "household", label: "Household", value: p ? p.household : "", max: 80 } : null,
      { key: "firstSeen", label: "First came", type: "date", value: p ? p.firstSeen : "", hint: "Roughly is fine. Shows how long they’ve been around." },
      { key: "notes", label: "Notes", type: "textarea", value: p ? p.notes : "", max: 300, hint: "Light notes only, like “Check back after the holidays.”" }
    ];
    const form = jcForm(fields, p ? "Save" : "Add to the list", function (v) {
      const payload = { name: v.name, firstSeen: v.firstSeen, notes: v.notes };
      if (contact) { payload.phone = v.phone; payload.email = v.email; payload.household = v.household; }
      if (p) payload.id = p.id;
      return jcSave("jcSaveProspect", payload, function (res) { jcProspectSheet(res.prospectId || (p && p.id)); });
    });
    jcSheet(p ? "Edit " + p.name : "Add someone", "", [form]);
  }

  /* ---- Dashboard ---- */

  function jcDashboardPane(d) {
    if (!d.term) return { hero: jcHero("", "No term yet", "", "", ""), nodes: [jcNoTerm()] };
    const s = d.dashboard || {};
    const T = d.term;
    const wk = jcFindWeek(d.currentWeek);
    const hero = jcHero("", Math.min(s.weeksDone || 0, T.weeks) + " of " + plural(T.weeks, "week", "weeks") + " done", "", "",
      T.name + " · " + plural(s.enrolled, "student", "students") +
      (wk && wk.status === "this_week" ? " · this week: " + jcWeekTitle(wk) : ""));
    const nodes = [];
    const st1 = el("div", "cg-stats jc-stats");
    st1.appendChild(jcStat(s.enrolled, "Enrolled", "#journey/students"));
    st1.appendChild(jcStat(s.avgAttendance === null ? null : s.avgAttendance + "%", "Avg attendance", "#journey/attendance"));
    st1.appendChild(jcStat(s.metRequirement, "Met " + T.sessionsRequired + "+ classes", "#journey/students"));
    nodes.push(st1);
    if (s.questionnairesIn !== null && s.questionnairesIn !== undefined) {
      const st2 = el("div", "cg-stats jc-stats");
      st2.appendChild(jcStat(s.questionnairesIn + "/" + (s.questionnairesIn + s.questionnairesOut), "Questionnaires in", "#journey/interviews"));
      st2.appendChild(jcStat(s.interviewsScheduled, "Interviews booked", "#journey/interviews"));
      st2.appendChild(jcStat(s.ready, "Ready to join", "#journey/interviews"));
      nodes.push(st2);
    }

    // Needs attention: each line taps through to the tab that fixes it.
    const att = [];
    const add = function (text, href, tone) {
      const a = el("a", "linkrow jc-attn");
      a.href = href;
      const dot = el("span", "pill sm " + (tone || "amber"), "!");
      dot.setAttribute("aria-hidden", "true");
      a.appendChild(dot);
      a.appendChild(el("span", "grow", text));
      a.appendChild(icon("chev", "chev"));
      att.push(a);
    };
    if (s.belowPace) add(plural(s.belowPace, "student can’t", "students can’t") + " reach " + T.sessionsRequired + " classes this term", "#journey/attendance", "danger");
    const risk = (s.eligibility || []).filter(function (e) { return e.pace === "at_risk"; }).length;
    if (risk) add(plural(risk, "student needs", "students need") + " every class left", "#journey/attendance");
    if (s.questionnairesOut) add(plural(s.questionnairesOut, "questionnaire", "questionnaires") + " still out (due week " + T.questionnaireDueWeek + ")", "#journey/interviews");
    if (s.incompleteContact) add(plural(s.incompleteContact, "student is", "students are") + " missing a phone or email", "#journey/students");
    const cc = s.childcare;
    if (cc) {
      if (cc.unstaffed.length) add("Childcare has no volunteers for week " + cc.unstaffed.join(", "), "#journey/childcare", "danger");
      if (cc.notCleared.length) add(plural(cc.notCleared.length, "childcare volunteer isn’t", "childcare volunteers aren’t") + " cleared yet", "#journey/childcare", "danger");
      if (cc.unconfirmed.length) add("Childcare not confirmed for week " + cc.unconfirmed.join(", "), "#journey/childcare");
    }
    nodes.push(jcLabel("Needs attention"));
    if (att.length) {
      const card = el("div", "card list-card jc-links");
      att.forEach(function (a) { card.appendChild(a); });
      nodes.push(card);
    } else nodes.push(jcList([], "Nothing right now. The class is on track."));

    if (s.joining) {
      nodes.push(jcLabel("Joining"));
      const j = el("div", "cg-stats jc-stats");
      j.appendChild(jcStat(s.joining.yes, "Yes", "#journey/interviews"));
      j.appendChild(jcStat(s.joining.undecided, "Undecided", "#journey/interviews"));
      j.appendChild(jcStat(s.joining.no, "Not now", "#journey/interviews"));
      nodes.push(j);
    }

    nodes.push(jcLabel("Membership eligibility"));
    nodes.push(jcList((s.eligibility || []).map(function (e) {
      const pace = JC_PACE[e.pace] || JC_PACE.on_track;
      return jcRow({ name: e.name, tone: pace[2], sub: e.attended + " of " + e.required + " classes needed",
        pills: [[pace[0], pace[1]]], onClick: jcCan("students") ? function () { jcStudentSheet(e.studentId); } : null });
    }), "No students yet. Mark someone “Committed” in Invite or add them in Students."));
    return { hero: hero, nodes: nodes };
  }

  /* ---- Schedule ---- */

  function jcSchedulePane(d) {
    if (!d.term) {
      const nodes = [jcNoTerm()];
      if (d.terms && d.terms.length) nodes.push(jcOtherTerms(d));
      return { hero: jcHero("", "Week by ", "week.", "", "The curriculum, milestones and teachers for each term."), nodes: nodes };
    }
    const T = d.term;
    const hero = jcHero("", "Week by ", "week.", "",
      fmtDay(T.startDate) + " to " + fmtDay(T.endDate) + " · " + plural(T.weeks, "class", "classes"));
    const nodes = [];
    const card = el("section", "card jc-term");
    card.appendChild(el("h2", "cg-card-title", T.name));
    const lines = [];
    const st = T.status === "archived" ? "Archived term" : T.current ? "This term" : "";
    if (T.classRoom) lines.push("Class in " + T.classRoom);
    if (T.childcareRoom) lines.push("childcare in " + T.childcareRoom);
    if (st || lines.length) card.appendChild(el("p", "small muted", [st, lines.join(", ")].filter(Boolean).join(" · ")));
    card.appendChild(el("p", "small muted", T.sessionsRequired + " classes needed for membership · questionnaires due week " + T.questionnaireDueWeek));
    if (jcCan("terms")) {
      const r = jcBtnRow([actionBtn("btn sage sm", "Edit term", function () { jcTermSheet(T); }),
        actionBtn("btn ghost sm", "New term", function () { jcTermSheet(null); })]);
      if (r) card.appendChild(r);
    }
    nodes.push(card);

    nodes.push(jcLabel("Weeks"));
    const list = el("div", "card list-card jc-weeks");
    (d.weeks || []).forEach(function (w) {
      const row = el(jcCan("schedule") ? "button" : "div", "jc-week" + (w.status === "this_week" ? " now" : ""));
      if (jcCan("schedule")) { row.type = "button"; row.addEventListener("click", function () { jcWeekSheet(w.week); }); }
      const top = el("span", "jc-week-top");
      top.appendChild(el("span", "jc-chno", w.chapter ? "Ch. " + w.chapter : "Week " + w.week));
      if (w.chapterTitle) top.appendChild(el("span", "jc-chtitle", " · " + w.chapterTitle));
      row.appendChild(top);
      const sub = ["Week " + w.week, fmtDay(w.date)];
      if (w.teacherName) sub.push("Teacher: " + w.teacherName);
      if (w.held && w.attendancePct !== null) sub.push(w.presentCount + " here (" + w.attendancePct + "%)");
      row.appendChild(el("span", "sub", sub.join(" · ")));
      const pills = el("span", "pills");
      if (w.status === "this_week") pills.appendChild(el("span", "pill sm ok", "This week"));
      else if (w.status === "done") pills.appendChild(el("span", "pill sm", "Done"));
      if (w.milestone) pills.appendChild(el("span", "pill sm " + (w.milestoneCore ? "amber" : ""), (w.milestoneCore ? "Core: " : "") + w.milestone));
      if (w.questionnaireDue && !/questionnaire/i.test(w.milestone)) pills.appendChild(el("span", "pill sm amber", "Questionnaires due"));
      if (pills.childNodes.length) row.appendChild(pills);
      if (w.announcements) row.appendChild(el("span", "jc-announce", w.announcements));
      list.appendChild(row);
    });
    nodes.push(list);
    if ((d.terms || []).length > 1) nodes.push(jcOtherTerms(d));
    return { hero: hero, nodes: nodes };
  }

  function jcOtherTerms(d) {
    const wrap = el("div", "stack jc-terms");
    wrap.appendChild(jcLabel("All terms"));
    wrap.appendChild(jcList((d.terms || []).map(function (t) {
      const shown = d.term && d.term.id === t.id;
      return jcRow({ name: t.name, tone: t.status === "archived" ? "none" : "committed",
        sub: fmtDay(t.startDate) + " · " + plural(t.weeks, "week", "weeks"),
        pills: [shown ? ["Showing", "pill sm ok"] : null, t.current ? ["Current", "pill sm"] : null,
          t.status === "archived" ? ["Archived", "pill sm"] : null, t.demo ? ["Demo", "pill sm amber"] : null],
        onClick: shown ? null : function () {
          state.jcTermId = t.current ? null : t.id;
          jcLoad(false);
        } });
    }), ""));
    return wrap;
  }

  function jcTermSheet(T) {
    const fields = [
      { key: "name", label: "Term name", value: T ? T.name : "", max: 60, hint: T ? "" : "Like “Spring 2027”." },
      { key: "startDate", label: "First class", type: "date", value: T ? T.startDate : "" },
      { key: "weeks", label: "Weeks", type: "number", value: T ? T.weeks : 8 },
      { key: "sessionsRequired", label: "Classes needed for membership", type: "number", value: T ? T.sessionsRequired : 5 },
      { key: "questionnaireDueWeek", label: "Questionnaires due in week", type: "number", value: T ? T.questionnaireDueWeek : 7 },
      { key: "classRoom", label: "Class room", value: T ? T.classRoom : "", max: 40 },
      { key: "childcareRoom", label: "Childcare room", value: T ? T.childcareRoom : "", max: 40 },
      T ? { key: "status", label: "Status", type: "select", value: T.status, options: [["active", "Active"], ["archived", "Archived (read-only)"]] } : null
    ];
    const num = function (v) { const n = Number(v); return v === "" ? undefined : n; };
    const form = jcForm(fields, T ? "Save term" : "Add term", function (v) {
      const payload = { name: v.name, startDate: v.startDate, weeks: num(v.weeks), sessionsRequired: num(v.sessionsRequired),
        questionnaireDueWeek: num(v.questionnaireDueWeek), classRoom: v.classRoom, childcareRoom: v.childcareRoom };
      if (T) { payload.id = T.id; payload.status = v.status; payload.termId = T.id; }
      else payload.termId = "";
      return jcSave("jcSaveTerm", payload);
    });
    jcSheet(T ? "Edit term" : "New term", T ? "" : "The weeks are filled in with the Journey curriculum and milestones. You can change any of it.", [form]);
  }

  function jcWeekSheet(n) {
    const w = jcFindWeek(n);
    if (!w || !w.id) return;
    const elders = [["", "No teacher yet"]].concat((state.jc.elders || []).map(function (e) { return [e.id, e.name]; }));
    if (w.teacherId && !elders.some(function (e) { return e[0] === w.teacherId; })) elders.push([w.teacherId, w.teacherName || "Former teacher"]);
    const form = jcForm([
      { key: "date", label: "Class date", type: "date", value: w.date },
      { key: "chapter", label: "Chapter", value: w.chapter, max: 20, hint: "Like “3 & 4”." },
      { key: "chapterTitle", label: "Chapter title", value: w.chapterTitle, max: 120 },
      { key: "teacherId", label: "Teacher", type: "select", value: w.teacherId, options: elders },
      { key: "milestone", label: "Milestone", value: w.milestone, max: 200 },
      { key: "milestoneOwner", label: "Milestone owner", value: w.milestoneOwner, max: 80 },
      { key: "milestoneCore", label: "Core milestone", type: "check", value: w.milestoneCore },
      { key: "announcements", label: "Announcements", type: "textarea", value: w.announcements, max: 1000 }
    ], "Save week", function (v) {
      return jcSave("jcSaveWeek", { id: w.id, date: v.date, chapter: v.chapter, chapterTitle: v.chapterTitle, teacherId: v.teacherId,
        milestone: v.milestone, milestoneOwner: v.milestoneOwner, milestoneCore: v.milestoneCore, announcements: v.announcements });
    });
    jcSheet("Week " + w.week, jcWeekTitle(w), [form]);
  }

  /* ---- Attendance ---- */

  function jcAttendancePane(d) {
    if (!d.term) return { hero: jcHero("", "Who’s ", "here.", "", "No term yet."), nodes: [jcNoTerm()] };
    const n = state.jcWeek && jcFindWeek(state.jcWeek) ? state.jcWeek : d.currentWeek;
    const w = jcFindWeek(n) || { week: n, chapter: "", chapterTitle: "", date: "" };
    const present = (d.attendance.student[n] || []).length;
    const hero = jcHeroText((w.chapter ? "Ch. " + w.chapter + " · " : "") + "Week " + n + (w.date ? " · " + fmtDay(w.date) : ""),
      w.chapterTitle || "Week " + n, "");
    const lede = el("p", "jc-lede", "");
    lede.id = "jcAttLede";
    jcAttLede(lede, present, d.students.length, w);
    hero.appendChild(lede);
    const nodes = [];
    nodes.push(jcWeekPicker(n, function (k) { state.jcWeek = k; jcRender(); }));
    if (w.status === "upcoming") nodes.push(el("p", "small muted jc-note", "This class hasn’t happened yet."));
    const marked = {};
    (d.attendance.student[n] || []).forEach(function (id) { marked[id] = true; });
    const canMark = jcCan("attendance") && !jcFrozen();
    nodes.push(jcList(d.students.map(function (s) {
      const pace = JC_PACE[s.pace] || JC_PACE.on_track;
      return jcRow({ name: s.name, tone: pace[2], sub: s.attended + " of " + d.term.sessionsRequired + " classes · " + pace[0],
        trail: jcToggle("student", s.id, s.name, n, !!marked[s.id], canMark) });
    }), "No students yet. Mark someone “Committed” in Invite or add them in Students."));
    return { hero: hero, nodes: nodes };
  }

  function jcAttLede(node, present, total, w) {
    node.textContent = present + " of " + total + " here" + (w && w.teacherName ? " · " + w.teacherName + " teaching" : "") +
      (state.jc.term && state.jc.term.classRoom ? " · " + state.jc.term.classRoom : "");
  }

  /** The big round present toggle: flips at once, the server confirms (or it flips back with a message). */
  function jcToggle(type, id, name, week, on, enabled) {
    const b = el("button", "jc-att");
    b.type = "button";
    b.setAttribute("aria-pressed", on ? "true" : "false");
    b.setAttribute("aria-label", name + " present, week " + week);
    b.appendChild(icon("check"));
    b.disabled = !enabled;
    b.addEventListener("click", async function () {
      if (b.classList.contains("busy")) return;
      const d = state.jc;
      if (!d || !d.term) return;
      const termId = d.term.id;
      const next = b.getAttribute("aria-pressed") !== "true";
      b.setAttribute("aria-pressed", next ? "true" : "false");
      b.classList.add("busy");
      jcLocalMark(type, week, id, next);
      jcPending++;
      const res = await api("jcSetAttendance", { token: token(), termId: termId, week: week, personType: type, personId: id, present: next });
      jcPending--;
      b.classList.remove("busy");
      if (res.ok) {
        jcQuietRefresh();
        return;
      }
      b.setAttribute("aria-pressed", next ? "false" : "true");
      jcLocalMark(type, week, id, !next);
      if (handleSignedOut(res)) return;
      if (res.error === "forbidden" && /is for elders/.test(res.message || "")) { leaveArea(res); return; }
      toast(messageFor(res));
    });
    return b;
  }

  /** Keeps the local bundle in step with a tap, so the hero count and a re-render agree before the refresh lands. */
  function jcLocalMark(type, week, id, on) {
    const d = state.jc;
    if (!d) return;
    const map = d.attendance[type];
    const list = (map[week] || []).filter(function (x) { return x !== id; });
    if (on) list.push(id);
    map[week] = list;
    const lede = document.getElementById("jcAttLede");
    if (lede && type === "student") jcAttLede(lede, list.length, d.students.length, jcFindWeek(week));
    const kids = document.getElementById("jcKidsCount");
    if (kids && type === "child") kids.textContent = list.length + " of " + d.children.length + " kids in";
  }

  /* ---- Students ---- */

  function jcStudentsPane(d) {
    if (!d.term) return { hero: jcHero("", "Who’s in the ", "room.", "", "No term yet."), nodes: [jcNoTerm()] };
    const complete = d.students.filter(function (s) { return s.complete; }).length;
    const hero = jcHero("", "Who’s in the ", "room.", "",
      plural(d.students.length, "student", "students") + " · " + complete + " with full contact info");
    const nodes = [];
    if (jcCan("students") && !jcFrozen()) nodes.push(jcBtnRow([actionBtn("btn sage sm", "Add student", function () { jcStudentForm(null); })]));
    nodes.push(jcList(d.students.map(function (s) {
      const pace = JC_PACE[s.pace] || JC_PACE.on_track;
      const sub = [];
      if (s.household) sub.push(s.household);
      sub.push(s.attended + " of " + d.term.sessionsRequired + " classes");
      if (s.children && s.children.length) sub.push(plural(s.children.length, "child", "children"));
      const pills = [[pace[0], pace[1]]];
      if (s.missing && s.missing.length) pills.push(["No " + s.missing.join(" or "), "pill sm amber"]);
      else if (!s.complete && !s.missing) pills.push(["Contact incomplete", "pill sm amber"]);
      if (s.source === "prospect") pills.push(["From Invite", "pill sm"]);
      return jcRow({ name: s.name, tone: pace[2], sub: sub.join(" · "), pills: pills, onClick: function () { jcStudentSheet(s.id); } });
    }), "No students yet. Mark someone “Committed” in Invite, or add a student here."));
    return { hero: hero, nodes: nodes };
  }

  function jcStudentSheet(id) {
    const s = (state.jc.students || []).filter(function (x) { return x.id === id; })[0];
    if (!s) { closeSheet($("jcSheet")); return; }
    const frozen = jcFrozen();
    const nodes = [];
    const pace = JC_PACE[s.pace] || JC_PACE.on_track;
    const ctx = [s.household, s.attended + " of " + state.jc.term.sessionsRequired + " classes · " + pace[0]].filter(Boolean).join(" · ");
    const contacts = jcContacts(s);
    if (contacts) nodes.push(contacts);
    if (s.missing && s.missing.length) nodes.push(el("p", "small muted", "Missing: " + s.missing.join(" and ") + "."));
    if (s.pcProfile) nodes.push(el("p", "small muted", "Has a Planning Center profile."));
    if (s.children) {
      const kids = el("div", "jc-block");
      kids.appendChild(el("p", "field-label", "Children"));
      if (!s.children.length) kids.appendChild(el("p", "small muted", "None listed."));
      s.children.forEach(function (c) {
        kids.appendChild(jcRow({ name: c.name, sub: c.age ? "Age " + c.age : "", onClick: frozen ? null : function () { jcChildForm(s, c); } }));
      });
      if (!frozen && jcCan("students")) kids.appendChild(actionBtn("btn ghost sm", "Add child", function () { jcChildForm(s, null); }));
      nodes.push(kids);
    }
    if (!frozen && jcCan("students")) {
      nodes.push(jcBtnRow([actionBtn("btn sage sm", "Edit details", function () { jcStudentForm(s); }),
        jcCan("interviews") ? actionBtn("btn ghost sm", "Interview", function () { jcInterviewSheet(s.id); }) : null]));
      nodes.push(jcRemoveBtn("Remove from the term", "Remove " + s.name + "?",
        "They come off this term’s student list, attendance and interviews. Their rows are kept, not erased.", "student", s.id));
    }
    jcSheet(s.name, ctx, nodes);
  }

  function jcStudentForm(s) {
    const contact = jcCan("contact");
    const form = jcForm([
      { key: "name", label: "Name", value: s ? s.name : "", max: 80 },
      contact ? { key: "phone", label: "Phone", type: "tel", value: s ? s.phone : "", max: 40 } : null,
      contact ? { key: "email", label: "Email", type: "email", value: s ? s.email : "", max: 120 } : null,
      contact ? { key: "household", label: "Household", value: s ? s.household : "", max: 80 } : null,
      { key: "pcProfile", label: "Has a Planning Center profile", type: "check", value: s ? s.pcProfile : false }
    ], s ? "Save" : "Add student", function (v) {
      const payload = { name: v.name, pcProfile: v.pcProfile };
      if (contact) { payload.phone = v.phone; payload.email = v.email; payload.household = v.household; }
      if (s) payload.id = s.id;
      return jcSave("jcSaveStudent", payload, function (res) { jcStudentSheet(res.studentId || (s && s.id)); });
    });
    jcSheet(s ? "Edit " + s.name : "Add a student", s ? "" : "To " + state.jc.term.name + ".", [form]);
  }

  function jcChildForm(s, c) {
    const nodes = [jcForm([
      { key: "name", label: "Child’s name", value: c ? c.name : "", max: 80 },
      { key: "age", label: "Age", value: c ? c.age : "", max: 12 }
    ], c ? "Save" : "Add child", function (v) {
      const payload = { name: v.name, age: v.age };
      if (c) payload.id = c.id; else payload.studentId = s.id;
      return jcSave("jcSaveChild", payload, function () { jcStudentSheet(s.id); });
    })];
    if (c) nodes.push(jcRemoveBtn("Remove child", "Remove " + c.name + "?", "They come off the childcare list.", "child", c.id,
      function () { jcStudentSheet(s.id); }));
    jcSheet(c ? c.name : "Add a child", s.name + "’s family", nodes);
  }

  /* ---- Interviews ---- */

  function jcInterviewsPane(d) {
    if (!d.term) return { hero: jcHero("", "Almost ", "home.", "", "No term yet."), nodes: [jcNoTerm()] };
    const s = d.dashboard || {};
    const hero = jcHero("", "Almost ", "home.", "",
      (s.ready || 0) + " ready · " + plural(s.interviewsScheduled || 0, "interview", "interviews") + " booked · " +
      (s.questionnairesIn || 0) + " of " + d.students.length + " questionnaires in");
    const order = { ready: 0, scheduled: 1, undecided: 2, needs_sessions: 3, needs_interview_date: 4, needs_questionnaire: 5, not_joining: 6 };
    const list = d.students.slice().sort(function (a, b) {
      return (order[a.interviewStatus] - order[b.interviewStatus]) || (a.daysOut === null ? 1 : b.daysOut === null ? -1 : a.daysOut - b.daysOut);
    });
    const nodes = [jcList(list.map(function (st) {
      const sub = [];
      if (st.interviewDate) {
        const when = st.daysOut === 0 ? "today" : st.daysOut > 0 ? "in " + plural(st.daysOut, "day", "days") : plural(-st.daysOut, "day", "days") + " ago";
        sub.push(fmtDay(st.interviewDate) + (st.interviewTime ? " " + fmtTime(st.interviewTime) : "") + " · " + when);
      } else sub.push("No interview yet");
      if (st.interviewElderName) sub.push(st.interviewElderName);
      const tone = st.interviewStatus === "ready" ? "committed" : st.interviewStatus === "scheduled" || st.interviewStatus === "undecided" ? "reached" : "none";
      return jcRow({ name: st.name, tone: tone, sub: sub.join(" · "),
        pills: [[st.interviewStatusLabel, JC_INTERVIEW[st.interviewStatus] || "pill sm"], st.questionnaireReceived ? ["Questionnaire in", "pill sm ok"] : null],
        onClick: function () { jcInterviewSheet(st.id); } });
    }), "No students yet.")];
    return { hero: hero, nodes: nodes };
  }

  function jcInterviewSheet(id) {
    const s = (state.jc.students || []).filter(function (x) { return x.id === id; })[0];
    if (!s) { closeSheet($("jcSheet")); return; }
    const pace = JC_PACE[s.pace] || JC_PACE.on_track;
    const ctx = s.interviewStatusLabel + " · " + s.attended + " of " + state.jc.term.sessionsRequired + " classes (" + pace[0].toLowerCase() + ")";
    if (jcFrozen()) { jcSheet(s.name, ctx, [el("p", "small muted", "This term is archived, so it’s read-only.")]); return; }
    const elders = [["", "Not assigned"]].concat((state.jc.elders || []).map(function (e) { return [e.id, e.name]; }));
    if (s.interviewElderId && !elders.some(function (e) { return e[0] === s.interviewElderId; })) elders.push([s.interviewElderId, s.interviewElderName || "Former elder"]);
    const bg = [["", "Not recorded"]].concat(Object.keys(JC_BG).filter(Boolean).map(function (k) { return [k, JC_BG[k][0]]; }));
    const form = jcForm([
      { key: "questionnaireReceived", label: "Questionnaire received", type: "check", value: s.questionnaireReceived },
      { key: "questionnaireDate", label: "Questionnaire came in", type: "date", value: s.questionnaireDate, hint: "Ticking the box fills in today if this is empty." },
      { key: "bgStatus", label: "Background check", type: "select", value: s.bgStatus, options: bg },
      { key: "bgDate", label: "Background check date", type: "date", value: s.bgDate },
      { key: "interviewElderId", label: "Interviewing elder", type: "select", value: s.interviewElderId, options: elders },
      { key: "interviewDate", label: "Interview date", type: "date", value: s.interviewDate },
      { key: "interviewTime", label: "Time", type: "time", value: s.interviewTime },
      { key: "interviewLocation", label: "Where", value: s.interviewLocation, max: 80 },
      { key: "joining", label: "Joining?", type: "select", value: s.joining, options: JC_JOINING },
      { key: "notes", label: "Notes", type: "textarea", value: s.notes, max: 300, hint: "Light notes only (scheduling, follow-ups). No pastoral care details here." }
    ], "Save", function (v) {
      const payload = Object.assign({ id: s.id }, v);
      return jcSave("jcSaveInterview", payload);
    });
    jcSheet(s.name, ctx, [form]);
  }

  /* ---- Childcare ---- */

  function jcChildcarePane(d) {
    if (!d.term) return { hero: jcHero("", "Little ones, ", "loved.", "", "No term yet."), nodes: [jcNoTerm()] };
    const cc = (d.dashboard && d.dashboard.childcare) || { unstaffed: [], notCleared: [], unconfirmed: [] };
    const hero = jcHero("", "Little ones, ", "loved.", "",
      (d.term.childcareRoom || "Room not set") + " · " + plural(d.children.length, "child", "children") + " · " + plural(d.volunteers.length, "volunteer", "volunteers") + " on the roster");
    const nodes = [];
    const warn = [];
    if (cc.unstaffed.length) warn.push("No volunteers yet for week " + cc.unstaffed.join(", ") + ".");
    cc.notCleared.forEach(function (x) {
      warn.push("Week " + x.week + ": " + x.name + (x.match === "unmatched" ? " isn’t on the volunteer roster, so their background check can’t be looked up." : " doesn’t have a cleared background check."));
    });
    if (warn.length) {
      const h = el("div", "hintcard warn");
      h.appendChild(icon("warn"));
      const t = el("span", "");
      warn.forEach(function (line, i) { if (i) t.appendChild(el("br")); t.appendChild(document.createTextNode(line)); });
      h.appendChild(t);
      nodes.push(h);
    }
    nodes.push(jcLabel("Schedule"));
    const list = el("div", "card list-card jc-weeks");
    (d.childcare || []).forEach(function (c) {
      const can = jcCan("childcare") && !jcFrozen();
      const row = el(can ? "button" : "div", "jc-week" + (c.status === "this_week" ? " now" : ""));
      if (can) { row.type = "button"; row.addEventListener("click", function () { jcChildcareSheet(c.week); }); }
      const top = el("span", "jc-week-top");
      top.appendChild(el("span", "jc-chno", "Week " + c.week));
      top.appendChild(el("span", "jc-chtitle", " · " + fmtDay(c.date) + (c.room ? " · " + c.room : "")));
      row.appendChild(top);
      const pills = el("span", "pills");
      if (!c.volunteers.length) pills.appendChild(el("span", c.status === "done" ? "pill sm" : "pill sm danger", "No volunteers"));
      c.volunteers.forEach(function (v) {
        const cls = v.match === "cleared" ? "pill sm ok" : v.match === "not_cleared" ? "pill sm amber" : "pill sm danger";
        pills.appendChild(el("span", cls, v.name + (v.match === "cleared" ? "" : v.match === "not_cleared" ? " · check " + (JC_BG[v.bgStatus] || JC_BG[""])[0].toLowerCase() : " · not on roster")));
      });
      if (c.volunteers.length) pills.appendChild(el("span", c.confirmed ? "pill sm ok" : "pill sm", c.confirmed ? "Confirmed" : "Not confirmed"));
      row.appendChild(pills);
      const sub = [];
      if (c.status === "done" || c.kidsIn) sub.push(plural(c.kidsIn, "kid", "kids") + " in");
      if (c.notes) sub.push(c.notes);
      if (sub.length) row.appendChild(el("span", "sub", sub.join(" · ")));
      list.appendChild(row);
    });
    nodes.push(list);

    // Kids in, for one week
    const n = state.jcCcWeek && jcFindWeek(state.jcCcWeek) ? state.jcCcWeek : d.currentWeek;
    const marked = {};
    (d.attendance.child[n] || []).forEach(function (id) { marked[id] = true; });
    const kidsHead = el("div", "row between jc-kids-head");
    kidsHead.appendChild(jcLabel("Kids in · week " + n));
    const count = el("span", "small muted", (d.attendance.child[n] || []).length + " of " + d.children.length + " kids in");
    count.id = "jcKidsCount";
    kidsHead.appendChild(count);
    nodes.push(kidsHead);
    nodes.push(jcWeekPicker(n, function (k) { state.jcCcWeek = k; jcRender(); }));
    const canMark = jcCan("childcare") && !jcFrozen();
    nodes.push(jcList(d.children.map(function (c) {
      return jcRow({ name: c.name, sub: [c.age ? "Age " + c.age : "", c.parentName].filter(Boolean).join(" · "),
        trail: jcToggle("child", c.id, c.name, n, !!marked[c.id], canMark) });
    }), "No children listed. Add them from a student’s card in Students."));

    // Volunteer roster (background checks)
    nodes.push(jcLabel("Volunteers"));
    if (jcCan("childcare")) nodes.push(jcBtnRow([actionBtn("btn sage sm", "Add volunteer", function () { jcVolunteerForm(null); })]));
    nodes.push(jcList(d.volunteers.map(function (v) {
      const bg = JC_BG[v.bgStatus] || JC_BG[""];
      return jcRow({ name: v.name, tone: v.cleared ? "committed" : "reached",
        sub: "Background check" + (v.bgDate ? " · " + fmtDay(v.bgDate) : ""), pills: [[bg[0], bg[1]]],
        onClick: jcCan("childcare") ? function () { jcVolunteerForm(v); } : null });
    }), "No volunteers yet. Add them so the schedule can look up their background checks."));
    return { hero: hero, nodes: nodes };
  }

  function jcChildcareSheet(week) {
    const c = (state.jc.childcare || []).filter(function (x) { return x.week === week; })[0];
    if (!c) return;
    const dl = el("datalist");
    dl.id = "jcVolNames";
    (state.jc.volunteers || []).forEach(function (v) { const o = el("option"); o.value = v.name; dl.appendChild(o); });
    const names = c.volunteers.map(function (v) { return v.name; });
    const form = jcForm([
      { key: "v1", label: "Volunteer 1", value: names[0] || "", max: 80, list: "jcVolNames" },
      { key: "v2", label: "Volunteer 2", value: names[1] || "", max: 80, list: "jcVolNames" },
      { key: "v3", label: "Volunteer 3", value: names[2] || "", max: 80, list: "jcVolNames",
        hint: "Pick from the roster so the background check is looked up. Names not on the roster get a warning." },
      { key: "room", label: "Room", value: c.room, max: 40 },
      { key: "confirmed", label: "Volunteers confirmed", type: "check", value: c.confirmed },
      { key: "notes", label: "Notes", type: "textarea", value: c.notes, max: 300 }
    ], "Save week", function (v) {
      return jcSave("jcSaveChildcare", { termId: state.jc.term.id, week: week, volunteers: [v.v1, v.v2, v.v3].filter(Boolean),
        room: v.room, confirmed: v.confirmed, notes: v.notes });
    });
    jcSheet("Childcare · week " + week, fmtDay(c.date), [dl, form]);
  }

  function jcVolunteerForm(v) {
    const contact = jcCan("contact");
    const nodes = [];
    if (v) { const c = jcContacts(v); if (c) nodes.push(c); }
    const bg = Object.keys(JC_BG).filter(Boolean).map(function (k) { return [k, JC_BG[k][0]]; });
    nodes.push(jcForm([
      { key: "name", label: "Name", value: v ? v.name : "", max: 80, hint: "Use the same name as on the childcare schedule." },
      contact ? { key: "phone", label: "Phone", type: "tel", value: v ? v.phone : "", max: 40 } : null,
      contact ? { key: "email", label: "Email", type: "email", value: v ? v.email : "", max: 120 } : null,
      { key: "bgStatus", label: "Background check", type: "select", value: v ? v.bgStatus || "not_started" : "not_started", options: bg },
      { key: "bgDate", label: "Background check date", type: "date", value: v ? v.bgDate : "" }
    ], v ? "Save" : "Add volunteer", function (x) {
      const payload = { name: x.name, bgStatus: x.bgStatus, bgDate: x.bgDate };
      if (contact) { payload.phone = x.phone; payload.email = x.email; }
      if (v) payload.id = v.id;
      return jcSave("jcSaveVolunteer", payload);
    }));
    if (v) nodes.push(jcRemoveBtn("Remove volunteer", "Remove " + v.name + "?", "They come off the roster. Weeks that list them will warn until someone else is picked.", "volunteer", v.id));
    jcSheet(v ? v.name : "Add a volunteer", "", nodes);
  }

  /* ---------------- Preaching (#preaching) ---------------- */

  // Elders only, read-only. getPreaching returns {today, next, upcoming, earlier, configured, lastSyncedAt}; the server decides
  // what is "next" (the first row dated today or later). Nothing here is inferred: a blank passage, preacher, series or notes
  // is shown as blank / "not set yet", never guessed. Everything is drawn with createElement / textContent.

  async function loadPreaching() {
    const seq = ++prSeq;
    if (state.pr) renderPreaching();
    else { $("prSkel").hidden = false; $("prBody").hidden = true; }
    const res = await api("getPreaching", { token: token() });
    if (seq !== prSeq || !state.me) return;
    if (res.ok) {
      state.pr = res;
      if (!$("viewPreaching").hidden) renderPreaching();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.pr) showListError($("prSkel"), $("prBody"), res, loadPreaching);
    else toast(messageFor(res));
  }

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && state.me && !$("viewPreaching").hidden) loadPreaching();
  });

  /** "Today", "Tomorrow", "In 5 days", "In 6 weeks". */
  function prWhen(today, ymd) {
    const n = Math.round((new Date(ymd + "T00:00:00Z") - new Date(today + "T00:00:00Z")) / 86400000);
    if (n <= 0) return "Today";
    if (n === 1) return "Tomorrow";
    return n <= 14 ? "In " + n + " days" : "In " + Math.round(n / 7) + " weeks";
  }

  function prField(label, value, noneText) {
    const f = el("div", "pr-f");
    f.appendChild(el("span", "pr-k", label));
    f.appendChild(el("span", "pr-v" + (value ? "" : " none"), value || noneText));
    return f;
  }

  function prRow(r, isNext) {
    const li = el("li", "pr-row" + (isNext ? " is-next" : ""));
    const dt = el("span", "pr-d");
    dt.appendChild(el("span", "pr-dn", String(Number(r.date.slice(8)))));
    dt.appendChild(el("span", "pr-dw", fmtYmd(r.date, { weekday: "short" })));
    li.appendChild(dt);
    const txt = el("span", "pr-t");
    txt.appendChild(el("span", "pr-who" + (r.preacher ? "" : " none"), r.preacher || "Preacher not set yet"));
    txt.appendChild(el("span", "pr-text" + (r.passage ? "" : " none"), r.passage || "Passage not set yet"));
    const meta = [r.series, r.notes].filter(Boolean).join(" · ");
    if (meta) txt.appendChild(el("span", "pr-meta", meta));
    li.appendChild(txt);
    if (isNext) li.appendChild(el("span", "pill ok sm", "Next"));
    return li;
  }

  /** Rows (already in order) grouped by month, one card per month. */
  function prGroups(rows, nextId) {
    const wrap = el("div", "stack pr-groups");
    let cur = "";
    let list = null;
    rows.forEach(function (r) {
      if (!r || !YMD_RE.test(String(r.date || ""))) return;
      const key = r.date.slice(0, 7);
      if (key !== cur) {
        cur = key;
        const sec = el("section", "pr-month");
        sec.appendChild(el("h4", "pr-mh", fmtYmd(r.date, { month: "long", year: "numeric" })));
        const card = el("div", "card list-card");
        list = el("ul", "pr-list");
        card.appendChild(list);
        sec.appendChild(card);
        wrap.appendChild(sec);
      }
      list.appendChild(prRow(r, !!nextId && r.id === nextId));
    });
    return wrap;
  }

  function renderPreaching() {
    const d = state.pr || {};
    const body = $("prBody");
    body.textContent = "";
    const today = YMD_RE.test(String(d.today || "")) ? d.today : localYmd();
    const upcoming = Array.isArray(d.upcoming) ? d.upcoming : [];
    const earlier = Array.isArray(d.earlier) ? d.earlier : [];
    const next = d.next && YMD_RE.test(String(d.next.date || "")) ? d.next : null;

    // The big "Next sermon" card.
    const hero = el("section", "card brand pr-next");
    hero.setAttribute("aria-labelledby", "prNextTitle");
    const big = el("h3", "pr-big", "Next sermon");
    big.id = "prNextTitle";
    hero.appendChild(big);
    if (next) {
      const when = el("p", "pr-date");
      const dayOpts = { weekday: "long", month: "long", day: "numeric" };
      if (next.date.slice(0, 4) !== today.slice(0, 4)) dayOpts.year = "numeric";
      when.appendChild(el("span", "pr-day", fmtYmd(next.date, dayOpts)));
      when.appendChild(el("span", "pr-when", prWhen(today, next.date)));
      hero.appendChild(when);
      const fields = el("div", "pr-fields");
      fields.appendChild(prField("Preacher", next.preacher, "Not set yet"));
      fields.appendChild(prField("Text", next.passage, "Not set yet"));
      if (next.series) fields.appendChild(prField("Series", next.series));
      if (next.notes) fields.appendChild(prField("Notes", next.notes));
      hero.appendChild(fields);
    } else {
      let msg = "No upcoming Sundays are on the calendar. When the next ones are added to the Preaching_Calendar sheet they show up here within the hour.";
      if (!upcoming.length && !earlier.length) {
        msg = d.configured === false
          ? "The preaching calendar isn’t connected to the Preaching_Calendar sheet yet. Once it is, the next sermon shows up here."
          : "No Sundays are on the calendar yet. Add them to the Preaching_Calendar sheet and they show up here within the hour.";
      }
      hero.appendChild(el("p", "pr-msg", msg));
    }
    body.appendChild(hero);

    // From the upcoming Sunday forward, by month.
    if (upcoming.length) {
      body.appendChild(el("h3", "pr-sec", "Coming up"));
      body.appendChild(prGroups(upcoming, next ? next.id : ""));
    }

    // Past Sundays this year stay out of the way, collapsed.
    if (earlier.length) {
      const det = el("details", "pr-earlier");
      det.open = !!state.prEarlierOpen;
      det.addEventListener("toggle", function () { state.prEarlierOpen = det.open; });
      det.appendChild(el("summary", "", "Earlier this year (" + earlier.length + ")"));
      det.appendChild(prGroups(earlier, ""));
      body.appendChild(det);
    }

    let note = "Read-only. Dates, preachers and texts are edited in the Preaching_Calendar sheet; changes show up here within the hour.";
    const t = d.lastSyncedAt ? new Date(d.lastSyncedAt) : null;
    if (t && !isNaN(t.getTime())) {
      note += " Last synced " + t.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + ".";
    }
    body.appendChild(el("p", "tiny muted pr-note", note));

    $("prSkel").hidden = true;
    body.hidden = false;
  }

  /* ---------------- Shepherding (#shepherding/{tab}) ---------------- */

  // Migrated from the old Trinity Shepherding page (elders only): the same four tabs, labels, wording, chips and rules.
  // One bundle (shepherdingGet) feeds every tab; writes answer with a fresh bundle. The weekly rotation (groups, anchor,
  // families per week, unclaimed carry-over) runs on the server, so every elder sees the same list. The signed-in elder
  // is the actor: the old "I'm [name]" picker is gone. Everything is drawn with createElement / textContent.
  const SH_TAB_LIST = [["week", "This week"], ["follow", "Follow-ups"], ["all", "Families"], ["class", "Journey"]];
  const SH_INV = [["", "Not invited"], ["invited", "Invited"], ["coming", "Coming"], ["notnow", "Not now"]];
  const SH_REFRESH_MS = 90 * 1000;   // a quiet refresh while the screen is open, so one elder's claim shows up for the others

  function shTab() {
    const t = routeParam("shepherding");
    return SH_TAB_LIST.some(function (x) { return x[0] === t; }) ? t : "week";
  }

  /** "Sep 28": a plain YYYY-MM-DD day, or a timestamp, as the reference page's fmt(). */
  function shFmt(s) {
    if (!s) return "";
    const str = String(s);
    const d = YMD_RE.test(str) ? new Date(str + "T00:00:00") : new Date(str);
    return isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  /** True while the elder is typing in a field on this screen (a quiet refresh must not replace it under their thumb). */
  function shTyping() {
    const a = document.activeElement;
    const body = $("shBody");
    return !!a && !!body && body.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName);
  }

  function enterShepherding() {
    if (state.sh) { shRender(); shLoad(true); }
    else shLoad(false);
  }

  /** Loads the bundle. quiet: keep what's on screen and only re-render on success. */
  async function shLoad(quiet) {
    const seq = ++shSeq;
    if (!quiet) { $("shSkel").hidden = false; $("shBody").hidden = true; }
    const res = await api("shepherdingGet", { token: token() });
    if (seq !== shSeq || !state.me) return;
    if (res.ok) {
      state.sh = res;
      if (!$("viewShepherding").hidden && !(quiet && shTyping())) shRender();
      return;
    }
    if (handleSignedOut(res)) return;
    if (res.error === "forbidden") { leaveArea(res); return; }
    if (!state.sh) { showListError($("shSkel"), $("shBody"), res, function () { shLoad(false); }); return; }
    if (!quiet) toast(messageFor(res));
  }

  setInterval(function () {
    if (state.me && !document.hidden && !$("viewShepherding").hidden) shLoad(true);
  }, SH_REFRESH_MS);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && state.me && !$("viewShepherding").hidden) shLoad(true);
  });

  /**
   * Every Shepherding write. Adds the token, keeps the fresh bundle it answers with (the caller clears its own fields,
   * then calls shRender). Resolves to { res } or { error } (error "" = already handled, e.g. signed out).
   */
  async function shWrite(action, payload) {
    const res = await api(action, Object.assign({ token: token() }, payload || {}));
    if (res.ok) { state.sh = res; return { res: res }; }
    if (handleSignedOut(res)) return { error: "" };
    if (res.error === "forbidden" && /is for elders/.test(res.message || "")) { leaveArea(res); return { error: "" }; }
    return { error: messageFor(res) };
  }

  /** A care action ("I'll reach out", Mark reached, …). Same toast wording as the old page when it fails. */
  async function shCare(f, op, extra, btn) {
    if (btn) btn.disabled = true;
    const r = await shWrite("shSetCare", Object.assign({ familyId: f.id, op: op }, extra || {}));
    if (r.error !== undefined) {
      if (btn) btn.disabled = false;
      if (r.error) { toast("Couldn’t save. " + r.error); shLoad(true); }
      return false;
    }
    shRender();
    return true;
  }

  function shBtn(cls, label, onClick) {
    const b = el("button", "sh-btn" + (cls ? " " + cls : ""), label);
    b.type = "button";
    b.addEventListener("click", function () { onClick(b); });
    return b;
  }

  function shChip(cls, text) { return el("span", "sh-chip" + (cls ? " " + cls : ""), text); }

  async function shCopy(text, node) {
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied " + text);
    } catch (e) {
      try {
        const s = window.getSelection(), r = document.createRange();
        r.selectNodeContents(node);
        s.removeAllRanges();
        s.addRange(r);
        toast("Selected. Press copy on your device.");
      } catch (e2) { /* nothing to select */ }
    }
  }

  function shContact(value) {
    const span = el("span", "sh-contact", value + " ");
    const copy = el("button", "sh-copy", "Copy");
    copy.type = "button";
    copy.addEventListener("click", function (ev) { ev.preventDefault(); shCopy(value, span); });
    span.appendChild(copy);
    return span;
  }

  function shOptions(select, people, selectedId) {
    people.forEach(function (p) {
      const o = el("option", "", p.name);
      o.value = p.id;
      if (selectedId && p.id === selectedId) o.selected = true;
      select.appendChild(o);
    });
  }

  function shNoteChip(n) {
    if (!n.toPC) return shChip("", "Dashboard only");
    return n.status === "sent" ? shChip("reached", "In Elder Notes") : shChip("claimed", "Going to Elder Notes");
  }

  /** A family card: the stripe and chips show where they stand; open it for people, notes, prayer and the actions. */
  function shFamCard(f, opts) {
    opts = opts || {};
    const adults = f.people.filter(function (p) { return !p.child; });
    const kids = f.people.filter(function (p) { return p.child; }).length;
    const det = el("details", "sh-fam");
    det.dataset.s = f.status;
    det.dataset.f = f.followup ? "1" : "0";
    if (state.shOpen[f.id]) det.open = true;
    det.addEventListener("toggle", function () { if (det.open) state.shOpen[f.id] = true; else delete state.shOpen[f.id]; });

    const sum = el("summary");
    sum.appendChild(el("span", "sh-stripe"));
    const mid = el("span", "sh-mid");
    mid.appendChild(el("div", "sh-fname", f.name));
    mid.appendChild(el("div", "sh-fsub", adults.map(function (p) { return firstName(p.name); }).join(" & ") +
      (kids ? " · " + kids + " " + (kids > 1 ? "kids" : "kid") : "")));
    sum.appendChild(mid);
    const right = el("span", "sh-fright");
    if (f.followup) right.appendChild(shChip("follow", "Needs follow-up"));
    if (f.status === "reached") right.appendChild(shChip("reached", "Reached · " + f.elder));
    else if (f.status === "claimed") right.appendChild(shChip("claimed", f.elder + " has it"));
    else if (opts.week) right.appendChild(shChip("", "Open"));
    if (f.recentPrayer.length) right.appendChild(shChip("pray", "Prayer request · " + shFmt(f.recentPrayer[0].date)));
    if (f.noteCount) right.appendChild(shChip("note", f.noteCount + " note" + (f.noteCount > 1 ? "s" : "")));
    if (opts.carried) right.appendChild(shChip("warn", "Carried over"));
    if (opts.showWeek && f.inWeek) right.appendChild(shChip("", "This week"));
    sum.appendChild(right);
    det.appendChild(sum);

    const body = el("div", "sh-body");
    const people = el("div", "sh-people");
    f.people.forEach(function (p) {
      const row = el("div", "sh-person");
      const b = el("b", "", p.name);
      if (p.child) b.appendChild(el("span", "sh-kid", " (child)"));
      row.appendChild(b);
      if (p.phone) row.appendChild(shContact(p.phone));
      if (p.email) row.appendChild(shContact(p.email));
      people.appendChild(row);
    });
    body.appendChild(people);

    if (f.recentPrayer.length) {
      const sub = el("div", "sh-sub");
      sub.appendChild(el("div", "sh-label", "Recent prayer request" + (f.recentPrayer.length > 1 ? "s" : "")));
      f.recentPrayer.forEach(function (r) {
        const one = el("div");
        one.appendChild(el("b", "", String(r.name || "").split(" ")[0] || "Someone"));
        one.appendChild(document.createTextNode(" · " + shFmt(r.date)));
        if (r.text) one.appendChild(el("div", "sh-ptext", r.text));
        sub.appendChild(one);
      });
      sub.appendChild(el("div", "sh-note", "It may be a kind thing to ask how this is going."));
      body.appendChild(sub);
    }
    if (f.followup) {
      const sub = el("div", "sh-sub");
      sub.appendChild(el("div", "sh-label", "Follow-up note" + (f.followupBy ? " · " + f.followupBy : "")));
      sub.appendChild(el("div", "", f.followupNote || "No note"));
      body.appendChild(sub);
    }

    // Actions
    const actions = el("div", "sh-actions");
    if (!f.status) actions.appendChild(shBtn("sh-primary", "I’ll reach out", function (b) { shCare(f, "claim", null, b); }));
    if (f.status === "claimed" && f.mine) {
      actions.appendChild(shBtn("sh-reach", "Mark reached", function (b) { shCare(f, "reached", null, b); }));
      actions.appendChild(shBtn("sh-ghost", "Release", function (b) { shCare(f, "release", null, b); }));
    }
    if (f.status === "claimed" && !f.mine) actions.appendChild(el("span", "sh-note", f.elder + " is reaching out this round."));
    if (f.status === "reached") actions.appendChild(shBtn("sh-ghost", "Undo reached", function (b) { shCare(f, "undo", null, b); }));
    const flagForm = el("div", "sh-sub");
    flagForm.hidden = true;
    const flagInput = el("input");
    flagInput.id = "sh-fn-" + f.id;
    flagInput.maxLength = 140;
    flagInput.placeholder = "e.g. Call back after surgery next week";
    const flagWho = el("select");
    flagWho.id = "sh-fp-" + f.id;
    flagWho.setAttribute("aria-label", "Who is this about");
    shOptions(flagWho, adults, f.primaryId);
    if (!f.followup) actions.appendChild(shBtn("sh-flag", "Needs follow-up", function () { flagForm.hidden = false; flagInput.focus(); }));
    else actions.appendChild(shBtn("", "Follow-up done", function (b) { shCare(f, "resolve", null, b); }));
    body.appendChild(actions);

    // Follow-up form
    const flagLabel = el("label", "", "What needs follow-up?");
    flagLabel.htmlFor = flagInput.id;
    flagForm.appendChild(flagLabel);
    const flagRow = el("div", "sh-row");
    flagRow.appendChild(flagWho);
    flagForm.appendChild(flagRow);
    flagForm.appendChild(flagInput);
    flagForm.appendChild(el("div", "sh-note", "Saved to this person’s Elder Notes in Planning Center the next morning."));
    const flagBtns = el("div", "sh-row");
    flagBtns.appendChild(shBtn("sh-flag", "Flag for follow-up", async function (b) {
      const v = flagInput.value.trim();
      flagInput.value = "";
      const ok = await shCare(f, "flag", { note: v, personId: flagWho.value }, b);
      if (!ok) flagInput.value = v;
    }));
    flagBtns.appendChild(shBtn("sh-ghost", "Cancel", function () { flagForm.hidden = true; }));
    flagForm.appendChild(flagBtns);
    body.appendChild(flagForm);

    // Quick note
    const noteBox = el("div", "sh-sub");
    const noteLabel = el("label", "", "Quick note");
    noteLabel.htmlFor = "sh-nt-" + f.id;
    noteBox.appendChild(noteLabel);
    if (f.notes.length) {
      const list = el("div", "sh-nlist");
      f.notes.forEach(function (n) {
        const item = el("div", "sh-nitem");
        const meta = el("div", "sh-meta");
        meta.appendChild(el("b", "sh-pname sh-pname-s", n.by));
        meta.appendChild(document.createTextNode(" · about " + n.about + " · " + shFmt(n.createdAt) + (n.kind === "followup" ? " · follow-up" : "")));
        item.appendChild(meta);
        item.appendChild(el("div", "sh-ptext", n.text));
        const chipRow = el("div");
        chipRow.appendChild(shNoteChip(n));
        item.appendChild(chipRow);
        list.appendChild(item);
      });
      noteBox.appendChild(list);
    }
    const noteWho = el("select");
    noteWho.id = "sh-np-" + f.id;
    noteWho.setAttribute("aria-label", "Who is this note about");
    shOptions(noteWho, adults, f.primaryId);
    const noteWhoRow = el("div", "sh-row");
    noteWhoRow.appendChild(noteWho);
    noteBox.appendChild(noteWhoRow);
    const noteText = el("textarea");
    noteText.id = "sh-nt-" + f.id;
    noteText.maxLength = 1000;
    noteText.placeholder = "e.g. Talked after church; new job starts in November.";
    noteBox.appendChild(noteText);
    const noteRow = el("div", "sh-row sh-between");
    const check = el("label", "sh-check");
    check.htmlFor = "sh-nc-" + f.id;
    const noteToPC = el("input");
    noteToPC.type = "checkbox";
    noteToPC.id = "sh-nc-" + f.id;
    check.appendChild(noteToPC);
    check.appendChild(document.createTextNode(" Save to Elder Notes in Planning Center"));
    noteRow.appendChild(check);
    noteRow.appendChild(shBtn("", "Save note", async function (b) {
      const t = noteText.value.trim();
      if (!t) { toast("Write the note first."); noteText.focus(); return; }
      const pc = noteToPC.checked;
      b.disabled = true;
      const r = await shWrite("shSaveNote", { familyId: f.id, personId: noteWho.value, text: t, toPC: pc });
      b.disabled = false;
      if (r.error !== undefined) { if (r.error) { toast("Couldn’t save the note. " + r.error); shLoad(true); } return; }
      noteText.value = "";
      noteToPC.checked = false;
      toast(pc ? "Note saved. It goes to Elder Notes tomorrow morning." : "Note saved on the dashboard.");
      shRender();
    }));
    noteBox.appendChild(noteRow);
    body.appendChild(noteBox);

    // Prayer request for the prayer team
    const prayBox = el("div", "sh-sub");
    const prayLabel = el("label", "", "Prayer request for the prayer team");
    prayLabel.htmlFor = "sh-pt-" + f.id;
    prayBox.appendChild(prayLabel);
    const prayWho = el("select");
    prayWho.id = "sh-pp-" + f.id;
    shOptions(prayWho, adults, "");
    const prayWhoRow = el("div", "sh-row");
    prayWhoRow.appendChild(prayWho);
    prayBox.appendChild(prayWhoRow);
    const prayText = el("textarea");
    prayText.id = "sh-pt-" + f.id;
    prayText.maxLength = 1000;
    prayText.placeholder = "How can we pray for them?";
    prayBox.appendChild(prayText);
    const prayRow = el("div", "sh-row");
    prayRow.appendChild(shBtn("", "Send to prayer team", async function (b) {
      const t = prayText.value.trim();
      if (!t) { toast("Write the request first."); prayText.focus(); return; }
      b.disabled = true;
      const r = await shWrite("shSavePrayer", { familyId: f.id, personId: prayWho.value, text: t });
      b.disabled = false;
      if (r.error !== undefined) { if (r.error) { toast("Couldn’t save the request. " + r.error); shLoad(true); } return; }
      prayText.value = "";
      toast("Prayer request saved for the prayer team.");
      shRender();
    }));
    prayRow.appendChild(el("span", "sh-note", "Added to the Prayer Request form in Planning Center within a day."));
    prayBox.appendChild(prayRow);
    body.appendChild(prayBox);

    body.appendChild(el("div", "sh-note", f.lastReached
      ? "Last reached " + shFmt(f.lastReached) + (f.lastReachedBy ? " by " + f.lastReachedBy : "")
      : "Not reached yet in this rotation"));
    det.appendChild(body);
    return det;
  }

  /* ---- the four tabs ---- */

  function shEmptyBox(text) { return el("div", "sh-empty", text); }

  /** "Dec 20 – 26" or "Dec 27 – Jan 2" (plain days, formatted in UTC so the phone's timezone never shifts them). */
  function shWeekRange(startYmd, endYmd) {
    if (!YMD_RE.test(String(startYmd || "")) || !YMD_RE.test(String(endYmd || ""))) return "";
    const fmt = function (ymd, o) { return new Date(ymd + "T00:00:00Z").toLocaleDateString(undefined, Object.assign({ timeZone: "UTC" }, o)); };
    const md = { month: "short", day: "numeric" };
    const sameYear = startYmd.slice(0, 4) === endYmd.slice(0, 4);
    if (sameYear && startYmd.slice(5, 7) === endYmd.slice(5, 7)) return fmt(startYmd, md) + " – " + fmt(endYmd, { day: "numeric" });
    if (sameYear) return fmt(startYmd, md) + " – " + fmt(endYmd, md);
    const mdy = { month: "short", day: "numeric", year: "numeric" };
    return fmt(startYmd, mdy) + " – " + fmt(endYmd, mdy);
  }

  /** Progress ring (SVG, no library). */
  function shRing(pct, label) {
    const R = 44, C = 2 * Math.PI * R;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "sh-ring");
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", label);
    const mk = function (cls) {
      const c = document.createElementNS(SVG_NS, "circle");
      c.setAttribute("class", cls);
      c.setAttribute("cx", "50");
      c.setAttribute("cy", "50");
      c.setAttribute("r", String(R));
      c.setAttribute("fill", "none");
      svg.appendChild(c);
      return c;
    };
    mk("sh-ring-track");
    const bar = mk("sh-ring-bar");
    bar.setAttribute("transform", "rotate(-90 50 50)");
    bar.setAttribute("stroke-dasharray", (C * pct / 100).toFixed(2) + " " + C.toFixed(2));
    return svg;
  }

  /** Dashboard header of the This week tab: title, week range, progress card with day strip, "Who's reaching out". */
  function shWeekHeader(d, n) {
    const wrap = el("div", "sh-dash");
    wrap.appendChild(el("h2", "sh-dash-title", "This week"));
    const row = el("div", "sh-dash-row");
    row.appendChild(el("span", "sh-dash-range", shWeekRange(d.week.key, d.week.end)));
    row.appendChild(el("span", "sh-dash-sub", "New list Sunday" + (n.nCo ? " · " + n.nCo + " carried over" : "")));
    wrap.appendChild(row);

    const card = el("section", "sh-dcard");
    card.setAttribute("aria-label", "Families to pray for and reach this week");
    const taken = n.claimed + n.reached;
    const pctClaimed = n.total ? Math.round(100 * taken / n.total) : 0;
    const head = el("div", "sh-dcard-head");
    const left = el("div", "sh-dcard-left");
    left.appendChild(el("div", "sh-dcard-label", "Families to pray for and reach"));
    const big = el("div", "sh-dcard-big");
    big.appendChild(el("b", "", String(n.reached)));
    big.appendChild(el("span", "", " / " + n.total));
    left.appendChild(big);
    left.appendChild(el("div", "sh-dcard-label", "reached so far"));
    head.appendChild(left);
    const ringBox = el("div", "sh-ringbox");
    ringBox.appendChild(shRing(pctClaimed, pctClaimed + " percent claimed: " + taken + " of " + n.total + " families"));
    const mid = el("div", "sh-ring-text");
    mid.setAttribute("aria-hidden", "true");
    mid.appendChild(el("b", "", pctClaimed + "%"));
    mid.appendChild(el("span", "", "claimed"));
    ringBox.appendChild(mid);
    head.appendChild(ringBox);
    card.appendChild(head);

    const tiles = el("div", "sh-tiles");
    [["r", n.reached, "Reached"], ["c", n.claimed, "Claimed"], ["o", n.open, "Open"]].forEach(function (t) {
      const tile = el("div", "sh-tile");
      tile.appendChild(el("b", "", String(t[1])));
      const lab = el("span", "sh-tile-label");
      lab.appendChild(el("span", "sh-dot " + t[0]));
      lab.appendChild(document.createTextNode(t[2]));
      tile.appendChild(lab);
      tiles.appendChild(tile);
    });
    card.appendChild(tiles);
    if (d.week.lateWeek && n.open) card.appendChild(el("p", "sh-dcard-late", "Unclaimed families carry over to next week."));

    const today = localYmd();
    const strip = el("ol", "sh-days");
    strip.setAttribute("aria-label", "Days of this week");
    for (let i = 0; i < 7; i++) {
      const ymd = addDaysYmd(d.week.key, i);
      const dt = new Date(ymd + "T00:00:00Z");
      const li = el("li", "sh-day" + (ymd === today ? " today" : ""));
      if (ymd === today) li.setAttribute("aria-current", "date");
      li.appendChild(el("span", "", "SMTWTFS".charAt(dt.getUTCDay())));
      li.appendChild(el("b", "", String(dt.getUTCDate())));
      strip.appendChild(li);
    }
    card.appendChild(strip);
    wrap.appendChild(card);

    const who = el("section", "sh-who");
    who.setAttribute("aria-label", "Who’s reaching out");
    who.appendChild(el("h3", "sh-who-h", "Who’s reaching out"));
    const grid = el("ul", "sh-who-grid");
    Object.keys(n.per).forEach(function (name) {
      const first = firstName(name) || name;
      const li = el("li", "sh-who-item");
      li.appendChild(el("span", "sh-who-av", first.charAt(0).toUpperCase()));
      li.appendChild(el("span", "sh-who-name", first));
      li.appendChild(el("b", "sh-who-n", String(n.per[name])));
      grid.appendChild(li);
    });
    who.appendChild(grid);
    wrap.appendChild(who);
    return wrap;
  }

  function shWeekPane(d) {
    const byId = {};
    d.families.forEach(function (f) { byId[f.id] = f; });
    const co = {};
    d.week.carried.forEach(function (id) { co[id] = true; });
    const fs = d.week.families.map(function (id) { return byId[id]; }).filter(Boolean);
    const nCo = fs.filter(function (f) { return co[f.id]; }).length;
    const reached = fs.filter(function (f) { return f.status === "reached"; }).length;
    const claimed = fs.filter(function (f) { return f.status === "claimed"; }).length;
    const open = fs.length - reached - claimed;
    const per = {};
    d.elders.forEach(function (e) { per[e.name] = 0; });
    fs.forEach(function (f) { if (f.elder) per[f.elder] = (per[f.elder] || 0) + 1; });
    const rank = { "": 0, claimed: 1, reached: 2 };
    const sorted = fs.slice().sort(function (a, b) {
      return (rank[a.status] - rank[b.status]) || ((co[b.id] ? 1 : 0) - (co[a.id] ? 1 : 0)) || a.name.localeCompare(b.name);
    });

    const header = shWeekHeader(d, { total: fs.length, reached: reached, claimed: claimed, open: open, nCo: nCo, per: per });

    const list = el("div", "sh-list");
    if (!sorted.length) list.appendChild(shEmptyBox("No member families on this week’s list."));
    sorted.forEach(function (f) { list.appendChild(shFamCard(f, { week: true, carried: !!co[f.id] })); });
    return [header, list];
  }

  /** "Needs attention": families and Journey candidates the team is losing track of (computed on the server, newest bundle). */
  function shAttentionBlock(d) {
    const a = d.attention || { total: 0, items: [] };
    const box = el("section", "sh-att");
    box.setAttribute("aria-label", "Needs attention");
    const head = el("h3", "sh-h3", "Needs attention");
    if (a.total) head.appendChild(el("span", "sh-att-count", String(a.total)));
    box.appendChild(head);
    if (!a.items.length) {
      box.appendChild(shEmptyBox("Nobody is drifting. Every family has been touched recently."));
      return box;
    }
    box.appendChild(el("div", "sh-note", a.total > a.items.length
      ? "Showing the " + a.items.length + " most overdue of " + a.total + "."
      : "Most overdue first."));
    const list = el("div", "sh-list");
    a.items.forEach(function (it) {
      const row = el("button", "sh-att-row");
      row.type = "button";
      row.dataset.kind = it.kind;
      row.appendChild(el("span", "sh-att-name", it.name));
      row.appendChild(el("span", "sh-att-reason", it.reason));
      if (it.also && it.also.length) row.appendChild(el("span", "sh-att-also", "Also: " + it.also.join(", ")));
      row.appendChild(el("span", "sh-att-last", it.lastBy
        ? "Last touched by " + it.lastBy + (shFmt(it.lastAt) ? " · " + shFmt(it.lastAt) : "")
        : (it.kind === "candidate" ? "Nobody has followed up yet" : "Nobody has touched them yet")));
      row.addEventListener("click", function () {
        if (it.kind === "candidate") { setHash("shepherding/class"); shRender(); return; }
        // Same card as everywhere else: open the family on All families (search narrowed to the name).
        state.shQ = it.name;
        state.shAllFilter = "all";
        state.shOpen[it.id] = true;
        setHash("shepherding/all");
        shRender();
        const card = document.querySelector("#shBody details.sh-fam[open]");
        if (card && card.scrollIntoView) card.scrollIntoView({ block: "center" });
      });
      list.appendChild(row);
    });
    box.appendChild(list);
    return box;
  }

  function shFollowPane(d) {
    const out = [];
    out.push(shAttentionBlock(d));
    out.push(el("h3", "sh-h3", "Needs follow-up"));
    const fl = el("div", "sh-list");
    const flagged = d.families.filter(function (f) { return f.followup; });
    if (!flagged.length) fl.appendChild(shEmptyBox("Nobody is flagged for follow-up right now."));
    flagged.forEach(function (f) { fl.appendChild(shFamCard(f, { showWeek: true })); });
    out.push(fl);
    out.push(el("h3", "sh-h3", "Prayer requests"));
    const pr = el("div", "sh-list");
    if (!d.prayer.length) pr.appendChild(shEmptyBox("Prayer requests added from a family card show up here and go to the prayer team’s form in Planning Center."));
    d.prayer.forEach(function (p) {
      const card = el("div", "sh-pr");
      const meta = el("div", "sh-meta");
      meta.appendChild(el("b", "sh-pname sh-pname-s", p.personName));
      meta.appendChild(document.createTextNode(" · from " + p.by + " · " + shFmt(p.createdAt)));
      card.appendChild(meta);
      card.appendChild(el("p", "", p.text));
      const chipRow = el("div");
      chipRow.appendChild(shChip(p.status === "sent" ? "reached" : "claimed", p.status === "sent" ? "In Planning Center" : "Waiting to send"));
      card.appendChild(chipRow);
      pr.appendChild(card);
    });
    out.push(pr);
    return out;
  }

  function shAllPane(d) {
    const q = state.shQ.toLowerCase();
    let fs = d.families.filter(function (f) {
      return !q || f.name.toLowerCase().indexOf(q) !== -1 || f.people.some(function (p) { return p.name.toLowerCase().indexOf(q) !== -1; });
    });
    if (state.shAllFilter === "mine") fs = fs.filter(function (f) { return f.mine; });
    if (state.shAllFilter === "never") fs = fs.filter(function (f) { return !f.lastReached; });

    const bar = el("div", "sh-toolbar");
    const search = el("input");
    search.id = "sh-q";
    search.type = "search";
    search.placeholder = "Search a family or person";
    search.value = state.shQ;
    search.setAttribute("aria-label", "Search a family or person");
    search.addEventListener("input", function () { state.shQ = search.value; shRender(); });
    bar.appendChild(search);
    const seg = el("div", "sh-seg");
    seg.setAttribute("role", "group");
    [["all", "All " + d.families.length], ["mine", "Mine"], ["never", "Not reached yet"]].forEach(function (x) {
      const b = el("button", "", x[1]);
      b.type = "button";
      b.setAttribute("aria-pressed", String(state.shAllFilter === x[0]));
      b.addEventListener("click", function () { state.shAllFilter = x[0]; shRender(); });
      seg.appendChild(b);
    });
    bar.appendChild(seg);
    const note = el("div", "sh-note", "Each week lists " + d.config.perWeek + " families. Families nobody claims stay on the next week’s list, and only claimed spots are filled with new families. You can still claim any family here.");
    const list = el("div", "sh-list");
    if (!fs.length) list.appendChild(shEmptyBox("No families match."));
    fs.forEach(function (f) { list.appendChild(shFamCard(f, { showWeek: true })); });
    return [bar, note, list];
  }

  function shClassPane(d) {
    let cs = d.candidates.slice();
    if (state.shClassFilter !== "all") {
      const want = state.shClassFilter === "open" ? "" : state.shClassFilter;
      cs = cs.filter(function (c) { return c.status === want; });
    }
    const cnt = function (k) { return d.candidates.filter(function (c) { return c.status === k; }).length; };
    const sum = el("div", "sh-summary");
    const top = el("div");
    top.appendChild(el("h2", "sh-h2", "Journey Class Invitations"));
    top.appendChild(el("div", "sh-note", d.candidates.length + " regular attenders (6+ months) to consider inviting"));
    sum.appendChild(top);
    sum.appendChild(el("div", "sh-note", "“Since” is the date they were added to Planning Center, which is the closest record available. Some have attended far longer, and some may have stopped coming, so look over the list before inviting."));
    const stats = el("div", "sh-stats");
    [cnt("") + " not invited", cnt("invited") + " invited", cnt("coming") + " coming", cnt("notnow") + " not now"].forEach(function (t) {
      stats.appendChild(el("span", "", t));
    });
    sum.appendChild(stats);

    const seg = el("div", "sh-seg");
    seg.setAttribute("role", "group");
    [["all", "All"], ["open", "Not invited"], ["invited", "Invited"], ["coming", "Coming"], ["notnow", "Not now"]].forEach(function (x) {
      const b = el("button", "", x[1]);
      b.type = "button";
      b.setAttribute("aria-pressed", String(state.shClassFilter === x[0]));
      b.addEventListener("click", function () { state.shClassFilter = x[0]; shRender(); });
      seg.appendChild(b);
    });
    const list = el("div", "sh-list");
    if (!cs.length) list.appendChild(shEmptyBox("Nobody in this view."));
    cs.forEach(function (c) {
      const card = el("div", "sh-pr");
      const head = el("div", "sh-row sh-between");
      head.appendChild(el("b", "sh-pname", c.name));
      head.appendChild(el("span", "sh-meta", "Since " + shFmt(c.since) + (c.household ? " · " + c.household + " household" : "")));
      card.appendChild(head);
      const contacts = el("div", "sh-row");
      if (c.phone) contacts.appendChild(shContact(c.phone));
      if (c.email) contacts.appendChild(shContact(c.email));
      card.appendChild(contacts);
      const row = el("div", "sh-row");
      const inv = el("div", "sh-seg");
      SH_INV.forEach(function (x) {
        const b = el("button", "", x[1]);
        b.type = "button";
        b.setAttribute("aria-pressed", String(c.status === x[0]));
        b.addEventListener("click", async function () {
          const r = await shWrite("shSetInvite", { candidateId: c.id, status: x[0] });
          if (r.error !== undefined) { if (r.error) { toast("Couldn’t save. " + r.error); shLoad(true); } return; }
          shRender();
        });
        inv.appendChild(b);
      });
      row.appendChild(inv);
      if (c.by && c.status) row.appendChild(el("span", "sh-meta", c.by + " · " + shFmt(c.updatedAt)));
      card.appendChild(row);
      list.appendChild(card);
    });
    return [sum, seg, list];
  }

  /** Draws the whole screen: the verse, the four tabs, then the open tab. Typed drafts and focus survive a redraw. */
  function shRender() {
    const d = state.sh;
    if (!d) return;
    const tab = shTab();
    $("shSkel").hidden = true;
    $("shDemo").hidden = !d.demo;
    const body = $("shBody");
    body.hidden = false;
    const drafts = {}, checks = {};
    Array.prototype.forEach.call(body.querySelectorAll("textarea,input[id^=sh-fn-],select[id^=sh-np-],select[id^=sh-fp-],select[id^=sh-pp-]"),
      function (x) { if (x.value) drafts[x.id] = x.value; });
    Array.prototype.forEach.call(body.querySelectorAll("input[id^=sh-nc-]"), function (x) { if (x.checked) checks[x.id] = true; });
    const act = document.activeElement && body.contains(document.activeElement) ? document.activeElement : null;
    const focusId = act ? act.id : "";
    const caret = act && act.id === "sh-q" ? act.value.length : 0;

    body.textContent = "";
    body.appendChild(el("p", "sh-verse", "“Feed the flock of God which is among you.” 1 Peter 5:2"));
    const nav = el("nav", "sh-tabs");
    nav.setAttribute("role", "tablist");
    const flagged = d.families.filter(function (f) { return f.followup; }).length;
    SH_TAB_LIST.forEach(function (x) {
      const b = el("button", "", x[1]);
      b.type = "button";
      b.id = "sh-tab-" + x[0];
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(x[0] === tab));
      if (x[0] === "follow" && flagged) b.appendChild(el("span", "sh-badge", String(flagged)));
      b.addEventListener("click", function () { setHash("shepherding/" + x[0]); shRender(); });
      nav.appendChild(b);
    });
    body.appendChild(nav);

    if (!d.families.length) {
      body.appendChild(el("div", "sh-empty sh-status", "The roster hasn’t been loaded yet. It fills in from Planning Center on the next sync."));
    } else {
      const pane = el("section", "sh-pane");
      const nodes = { week: shWeekPane, follow: shFollowPane, all: shAllPane, class: shClassPane }[tab](d);
      nodes.forEach(function (n) { pane.appendChild(n); });
      body.appendChild(pane);
    }
    // Large text can make the tabs wider than the phone: keep the open one in view (without scrolling the page).
    const cur = nav.querySelector("[aria-selected=true]");
    if (cur) nav.scrollLeft = Math.max(0, cur.offsetLeft - (nav.clientWidth - cur.offsetWidth) / 2);

    Object.keys(drafts).forEach(function (id) { const x = document.getElementById(id); if (x) x.value = drafts[id]; });
    Object.keys(checks).forEach(function (id) { const x = document.getElementById(id); if (x) x.checked = true; });
    Array.prototype.forEach.call(body.querySelectorAll("input[id^=sh-fn-]"), function (inp) {
      if (drafts[inp.id] && inp.parentNode) inp.parentNode.hidden = false;
    });
    if (focusId) {
      const x = document.getElementById(focusId);
      if (x) {
        x.focus();
        if (x.id === "sh-q") x.setSelectionRange(caret, caret);
      }
    }
  }

  /* ---------------- bottom sheets ---------------- */

  const sheetFocusStack = [];
  let confirmRun = null;
  let confirmBusy = false;
  // Content sheets (one at a time) + the confirm sheet that can stack on top of them.
  const CONTENT_SHEETS = ["personSheet", "designSheet", "eventSheet", "projectSheet", "taskSheet",
    "cgGroupSheet", "cgMemberSheet", "cgGuestSheet", "cgGuideSheet", "cgPickerSheet", "cgRoleSheet", "jcSheet"];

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
    // ?mock=1&screen=code|home|projects|project|updates|me|people|design|calendar|groups|mygroup|all-groups|group|guide|
    // guidepage|groups-admin
    // jumps straight to a screen for visual checks (&screen=project opens the "Christmas Eve service" fixture; &project=<id>
    // picks another; &screen=group opens "Northside" (&group=<id>); &screen=guidepage opens the first guide page (&page=<id>)).
    const screen = MOCK ? params.get("screen") : null;
    if (screen && ROUTES[screen]) {
      store.set(TOKEN_KEY, MOCK_TOKEN);
      let hash = screen;
      if (screen === "project") hash = "project/" + encodeURIComponent(params.get("project") || "mock-project-1");
      else if (screen === "group") hash = "group/" + encodeURIComponent(params.get("group") || "mock-group-1");
      else if (screen === "guidepage") hash = "guide/" + encodeURIComponent(params.get("page") || "mock-guide-1");
      else if (screen === "journey") hash = "journey/" + encodeURIComponent(params.get("tab") || "dashboard");
      else if (screen === "shepherding") hash = "shepherding/" + encodeURIComponent(params.get("tab") || "week");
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
