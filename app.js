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

  // Placeholder people only (example.org). Extra switches: &as=pastor|elder|design|member picks who you are,
  // &empty=1 shows the empty This week state, &quota=ok hides the low-quota banner, &fail=prefs makes the
  // Assignment emails toggle fail (to see the revert + toast).
  const MOCK_CODE = "123456";
  const MOCK_TOKEN = "mock_token_0000000000000000000000000000000000";
  const MOCK_ROLES = ["pastor", "elder", "group_leader", "design", "calendar"];
  const MOCK_AREA_CONFIG = [
    { key: "projects", title: "Projects", roles: "*", state: "built" },
    { key: "shepherding", title: "Shepherding", roles: ["pastor", "elder"], state: "soon" },
    { key: "community_groups", title: "Community Groups", roles: ["pastor", "elder", "group_leader"], state: "soon" },
    { key: "design_requests", title: "Design requests", roles: ["pastor", "elder", "design"], state: "soon" },
    { key: "calendar", title: "Calendar", roles: ["pastor", "elder", "calendar"], state: "soon" },
    { key: "journey_class", title: "Journey Class", roles: ["pastor", "elder"], state: "soon" }
  ];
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
  const MOCK_AS = { pastor: "mock-person-1", elder: "mock-person-2", design: "mock-person-3", member: "mock-person-5" };
  const mockMeId = MOCK_AS[params.get("as")] || MOCK_AS.pastor;
  let mockSeq = 100;

  function mockPerson(id) { return mockPeople.filter(function (p) { return p.id === id; })[0] || null; }
  function mockAreasFor(roles) {
    return MOCK_AREA_CONFIG.filter(function (a) {
      return a.roles === "*" || a.roles.some(function (r) { return roles.indexOf(r) !== -1; });
    }).map(function (a) { return { key: a.key, title: a.title, state: a.state }; });
  }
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
        return { ok: true, token: MOCK_TOKEN, me: mockPublicMe(me), areas: mockAreasFor(me.roles) };
      }
      case "me": {
        const me = mockAuth(body);
        return me ? { ok: true, me: mockPublicMe(me), areas: mockAreasFor(me.roles) } : SIGNED_OUT;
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
          areas: mockAreasFor(me.roles),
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
          roleAreas: MOCK_ROLES.map(function (r) { return { role: r, areas: mockAreasFor([r]) }; })
            .concat([{ role: null, areas: mockAreasFor([]) }])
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
      default:
        return { ok: false, error: "validation-error", message: "Unknown action." };
    }
  }

  function mockApi(body) {
    const delay = body.action === "getHome" || body.action === "listPeopleAdmin" ? 700 : 450;
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(mockHandle(body)); }, delay);
    });
  }

  /* ---------------- DOM helpers ---------------- */

  const $ = function (id) { return document.getElementById(id); };
  const views = ["viewLoading", "viewError", "viewSignIn", "viewHome", "viewProjects", "viewUpdates", "viewMe", "viewPeople"];
  // Views that belong to the signed-in app: they get the bottom tab bar. Only Home keeps the brand top bar.
  const TAB_VIEWS = { viewHome: true, viewProjects: true, viewUpdates: true, viewMe: true, viewPeople: true };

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

  /* ---------------- session state ---------------- */

  const state = { me: null, areas: [], device: null, home: null, homeAt: 0, people: null };
  const HOME_STALE_MS = 60 * 1000;
  let homeSeq = 0;
  let peopleSeq = 0;

  function token() { return store.get(TOKEN_KEY) || ""; }
  function hasRole(r) { return !!(state.me && Array.isArray(state.me.roles) && state.me.roles.indexOf(r) !== -1); }
  function isPastor() { return hasRole("pastor"); }

  function applySession(res) {
    if (res && res.me) state.me = res.me;
    if (res && Array.isArray(res.areas)) state.areas = res.areas;
    if (res && res.device) state.device = res.device;
    const avatar = $("avatar");
    avatar.textContent = initials(state.me && state.me.name);
    avatar.classList.add("on");
    avatar.disabled = false;
  }

  function resetSession() {
    closeAllSheets();
    state.me = null;
    state.areas = [];
    state.device = null;
    state.home = null;
    state.homeAt = 0;
    state.people = null;
    homeSeq++;
    peopleSeq++;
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
    applySession(res);
    route();
  }

  /* ---------------- router (#home, #projects, #updates, #me, #people) ---------------- */

  const ROUTES = { home: "viewHome", projects: "viewProjects", updates: "viewUpdates", me: "viewMe", people: "viewPeople" };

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
    closeAllSheets();
    show(ROUTES[name]);
    const tab = name === "people" ? "me" : name;
    Array.prototype.forEach.call($("tabbar").querySelectorAll("a"), function (a) {
      if (a.dataset.tab === tab) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    if (name === "home") enterHome();
    else if (name === "me") enterMe();
    else if (name === "people") loadPeople();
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
  const AREA_ROUTES = { projects: "#projects" };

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

    renderAreas(due);
    $("areasHint").hidden = isPastor() || hasRole("elder");
    $("homeSkel").hidden = true;
    $("homeBody").hidden = false;
  }

  function renderAreas(due) {
    const grid = $("areaGrid");
    grid.textContent = "";
    (state.areas || []).forEach(function (a) {
      const href = a.state === "built" ? AREA_ROUTES[a.key] : null;
      const tile = el(href ? "a" : "div", "area" + (href ? "" : " soon"));
      if (href) tile.href = href;
      else tile.setAttribute("aria-disabled", "true");
      const chip = el("span", "tile");
      chip.appendChild(icon(AREA_ICONS[a.key] ? a.key : "area"));
      tile.appendChild(chip);
      tile.appendChild(el("span", "area-title", a.title));
      let sub = "Coming soon";
      if (href) sub = due > 0 ? due + " due this week" : "Projects and tasks";
      tile.appendChild(el("span", "area-sub", sub));
      grid.appendChild(tile);
    });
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
      const areas = Array.isArray(ra.areas) ? ra.areas : [];
      const sig = areas.map(function (a) { return a.key; }).join(",");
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
        return a.title + (a.state === "soon" ? " (soon)" : "");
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

  /* ---------------- bottom sheets ---------------- */

  const sheetFocusStack = [];
  let confirmRun = null;
  let confirmBusy = false;

  ["personSheet", "confirmSheet"].forEach(function (id) { $(id).tabIndex = -1; });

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
    if ($("personSheet").hidden && $("confirmSheet").hidden) {
      scrim.hidden = true;
      document.body.classList.remove("sheet-open");
    }
    const back = sheetFocusStack.pop();
    if (back && typeof back.focus === "function" && document.body.contains(back) && !back.closest("[hidden]")) back.focus();
  }

  function closeAllSheets() {
    closeSheet($("confirmSheet"));
    closeSheet($("personSheet"));
    sheetFocusStack.length = 0;
    confirmRun = null;
  }

  function topSheet() {
    if (!$("confirmSheet").hidden) return $("confirmSheet");
    if (!$("personSheet").hidden) return $("personSheet");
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

  $("personSheet").querySelector("[data-close]").addEventListener("click", function () {
    closeSheet($("personSheet"));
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
    // ?mock=1&screen=code|home|projects|updates|me|people jumps straight to a screen for visual checks.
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
