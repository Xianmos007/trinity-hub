/* Trinity Hub — front end (Step 1: sign-in + bare home).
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
    "not-configured": "This app isn’t connected yet (the API address in config.js is missing)."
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

  const MOCK_CODE = "123456";
  const MOCK_TOKEN = "mock_token_0000000000000000000000000000000000";
  const MOCK_ME = {
    id: "mock-person-1",
    name: "Sample Pastor",
    email: "pastor@example.org",
    roles: ["pastor", "elder", "design"],
    assignmentEmails: true
  };
  const MOCK_AREAS = [
    { key: "projects", title: "Projects", state: "built" },
    { key: "shepherding", title: "Shepherding", state: "soon" },
    { key: "community_groups", title: "Community Groups", state: "soon" },
    { key: "design_requests", title: "Design requests", state: "soon" },
    { key: "calendar", title: "Calendar", state: "soon" },
    { key: "journey_class", title: "Journey Class", state: "soon" }
  ];

  function mockApi(body) {
    return new Promise(function (resolve) {
      setTimeout(function () {
        switch (body.action) {
          case "requestCode":
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email || "").trim())) {
              resolve({ ok: false, error: "validation-error", message: "Please enter a valid email address." });
            } else {
              resolve({ ok: true, message: "If that email is on our list, a code is on its way." });
            }
            break;
          case "verifyCode":
            if (body.code === MOCK_CODE) {
              resolve({ ok: true, token: MOCK_TOKEN, me: MOCK_ME, areas: MOCK_AREAS });
            } else {
              resolve({ ok: false, error: "invalid-code", message: MESSAGES["invalid-code"], triesLeft: 4 });
            }
            break;
          case "me":
            resolve(body.token === MOCK_TOKEN
              ? { ok: true, me: MOCK_ME, areas: MOCK_AREAS }
              : { ok: false, error: "signed-out", message: "Please sign in again." });
            break;
          case "signOut":
            resolve(body.token === MOCK_TOKEN ? { ok: true } : { ok: false, error: "signed-out" });
            break;
          default:
            resolve({ ok: false, error: "validation-error", message: "Unknown action." });
        }
      }, 450);
    });
  }

  /* ---------------- DOM helpers ---------------- */

  const $ = function (id) { return document.getElementById(id); };
  const views = ["viewLoading", "viewError", "viewSignIn", "viewHome"];

  function show(viewId) {
    views.forEach(function (v) { $(v).hidden = v !== viewId; });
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
      showHome(res.me);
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

  /* ---------------- bare home ---------------- */

  function showHome(me) {
    const name = String((me && me.name) || "");
    const first = name.split(/\s+/)[0] || name;
    $("homeFirst").textContent = first;
    $("signedInAs").textContent = "Signed in as " + name;
    const avatar = $("avatar");
    avatar.textContent = (first.charAt(0) || "·").toUpperCase();
    avatar.classList.add("on");

    const pills = $("rolePills");
    pills.textContent = "";
    const roles = Array.isArray(me && me.roles) ? me.roles : [];
    const labels = roles.map(function (r) { return ROLE_LABELS[r]; }).filter(Boolean);
    if (!labels.length) labels.push("Team member");
    labels.forEach(function (label) {
      const span = document.createElement("span");
      span.className = "pill ok";
      span.textContent = label;
      pills.appendChild(span);
    });
    show("viewHome");
  }

  $("signOutBtn").addEventListener("click", async function () {
    const btn = $("signOutBtn");
    setBusy(btn, true);
    const res = await api("signOut", { token: store.get(TOKEN_KEY) || "" });
    setBusy(btn, false);
    // Server revokes first; only then clear the phone. A dead token is already signed out.
    if (res.ok || res.error === "signed-out") {
      store.del(TOKEN_KEY);
      showSignIn();
      toast("Signed out.");
    } else {
      toast(messageFor(res));
    }
  });

  /* ---------------- boot ---------------- */

  if (typeof APP_NAME === "string" && APP_NAME) document.title = APP_NAME;

  async function boot() {
    // ?mock=1&screen=code|home jumps straight to a screen for visual checks.
    if (MOCK && params.get("screen") === "home") store.set(TOKEN_KEY, MOCK_TOKEN);
    if (MOCK && params.get("screen") === "code") {
      store.del(TOKEN_KEY);
      pendingEmail = "pastor@example.org";
      showSignIn({ step: "code" });
      return;
    }

    const token = store.get(TOKEN_KEY);
    if (!token) { showSignIn(); return; }
    show("viewLoading");
    const res = await api("me", { token: token });
    if (res.ok) { showHome(res.me); return; }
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
