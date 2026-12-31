/* Trinity Hub service worker (Step 4). Shell-only cache; the API is strictly network-only.

   - Caches only the static shell below (same origin). Never caches API responses, never touches POSTs, and never
     intercepts any cross-origin request (script.google.com, script.googleusercontent.com, ...): those go straight to
     the network as if there were no service worker.
   - Shell files are cache-first, so a deploy reaches phones only when CACHE changes. On every front-end deploy
     (index.html, styles.css, app.js, config.js, manifest, icons) bump the version number below.
   - Opening the app (index.html or the scope root, with any ?query) is served from the cached index.html, so the app
     still opens offline; the data screens then show the offline banner.
   - On activate, every older trinity_hub_shell_* cache is deleted. */
"use strict";

const CACHE = "trinity_hub_shell_v16"; // v16: same files again, the church address kept serving old copies (Dec 31); v15: same files as v14, for phones whose v14 saved old files before the church address had refreshed; v14: weekly discussion questions in Community Groups; v13: "Mark project done" button (Dec 28); v12: UI cleanup, system fonts (Dec 24); v11: Shepherding This week dashboard header (Dec 20); v10: Shepherding "Needs attention" list (Dec 20); v9: Preaching calendar area (elders only, read-only; Dec 19); v8: Shepherding styles + docs pass (Dec 19; v7 was the same area without its stylesheet, never deployed); v7: Shepherding area (elders only, demo data); v6: Community Groups people linking + roles from the family list (Dec 16); v5: Journey Class area; v4: security batch 1 (Me › Your devices, read-only group view, https links); v3: Community Groups tab bar + old-app look (Dec 11); v2: Part 2 front end
const CACHE_PREFIX = "trinity_hub_shell_";

// Needed for the app to open at all: install fails (and the old worker stays) if one of these can't be fetched.
const CORE = ["./index.html", "./styles.css", "./app.js", "./config.js", "./manifest.webmanifest"];
// Nice to have offline. A missing file here is skipped instead of failing the install.
const EXTRA = [
  "./icons/apple-touch-icon.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png"
];

const SCOPE = self.registration.scope; // e.g. https://xianmos007.github.io/trinity-hub/
const abs = function (p) { return new URL(p, SCOPE).href; };
const SHELL = {};
CORE.concat(EXTRA).forEach(function (p) { SHELL[abs(p)] = true; });
const INDEX = abs("./index.html");
const APP_PAGES = {};
APP_PAGES[SCOPE] = true;
APP_PAGES[INDEX] = true;

self.addEventListener("install", function (event) {
  event.waitUntil(caches.open(CACHE).then(function (cache) {
    // cache: "reload" skips the HTTP cache so a new version never stores stale copies.
    const get = function (p) {
      return fetch(new Request(abs(p), { cache: "reload" })).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status + " for " + p);
        return cache.put(abs(p), res);
      });
    };
    return Promise.all(CORE.map(get)).then(function () {
      return Promise.all(EXTRA.map(function (p) { return get(p).catch(function () { /* optional */ }); }));
    });
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf(CACHE_PREFIX) === 0 && k !== CACHE; })
      .map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener("fetch", function (event) {
  const req = event.request;
  if (req.method !== "GET") return;                      // POSTs (every API call) are never touched
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;       // cross-origin (Apps Script API etc.): network only
  const key = url.origin + url.pathname;                 // ignore ?mock=1 etc.; the hash never reaches here

  if (req.mode === "navigate") {
    if (!APP_PAGES[key]) return;                         // other pages on the site (docs/...) are not ours
    event.respondWith(caches.match(INDEX).then(function (hit) {
      return hit || fetch(req).catch(offlinePage);
    }));
    return;
  }

  if (!SHELL[key]) return;                               // anything else on the origin: network as usual
  event.respondWith(caches.match(key).then(function (hit) {
    if (hit) return hit;
    return fetch(req).then(function (res) {
      if (res.ok && res.type === "basic") {
        const copy = res.clone();
        caches.open(CACHE).then(function (cache) { cache.put(key, copy); });
      }
      return res;
    });
  }));
});

/** Only when the shell was never cached and the network is down (first visit offline). No inline script or style. */
function offlinePage() {
  return new Response("You're offline, and Trinity Hub hasn't been saved on this phone yet. " +
    "Connect to the internet and open it again.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
