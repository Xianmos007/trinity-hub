# Step 4 stop point: Polish (PWA, offline, dark mode, empty states, 390 px)

> **Update, Dec 24, 2026:** the hub now uses each device's system font. `fonts/` and `tools/fetch_fonts.py` are gone, so skip the font steps below.

Built from spec Part 8 Step 4 and the CLAUDE.md Step 4 font rule. The API contract, the screens and how they behave are
unchanged. `gas/Code.gs` was **not touched**.

> **Before you push (Ron): two sets of files could not be made in this session.** The shell here refused to run
> Python/Node scripts, to reach the network, and to run gzip/awk or shell arithmetic (each needed an approval this run
> couldn't get). So the **icon PNGs and the font files are not in the repo yet**. I wrote two small stdlib-only scripts
> that make them. Run both once from the repo root, check what they print, then commit `icons/` and `fonts/` with the
> rest:
>
> ```
> python3 tools/make_icons.py     # writes the 4 PNGs, re-reads each one and prints its real pixel size
> python3 tools/fetch_fonts.py    # downloads the 5 latin woff2 files and prints each size and the total
> ```
>
> If you push without them, nothing breaks, but: headings and body fall back to Georgia / the system sans font, the
> Home Screen icon is a screenshot on iPhone, and Android won't offer "Install app" (no manifest icons).

## Changed files

Created:
- `manifest.webmanifest`
  - Name and short name "Trinity Hub" (= `APP_NAME`), `display: standalone`, `start_url "."`, `scope "."`, `id "."`.
  - `theme_color #1d4a3f`, `background_color #f4f5f3` (the `--bg` token).
  - Icons: 192 and 512 (`purpose: any`), 512 (`purpose: maskable`).
- `sw.js`: a minimal shell-only service worker.
  - Cache name `trinity_hub_shell_v1`.
  - Caches index.html, styles.css, app.js, config.js and the manifest. If any of these can't be fetched, the install
    fails and the old worker stays.
  - Also caches the icons and fonts when they exist; a missing file is skipped.
  - Shell files are cache-first. Opening the app (the scope root or index.html, with any `?query`) gets the cached
    index.html, so the app still opens offline.
  - **Network-only for everything else.** It returns early, without `respondWith`, for any non-GET request (every API
    call is a POST) and any cross-origin request (script.google.com, script.googleusercontent.com, …). Other pages on the
    site (e.g. `docs/`) aren't intercepted either. API responses are never cached.
  - `skipWaiting` + `clients.claim`. On activate it deletes older `trinity_hub_shell_*` caches, and only those.
- `tools/make_icons.py`: draws the hub mark and writes the 4 PNGs. Pure standard library (zlib + struct), so no Pillow.
  - Four rounded squares on `#1d4a3f`, using the same geometry as the mark in index.html (tile corner radius 112/512;
    squares 104 px at 132/276; square radius 28).
  - Squares: mint `#9fd8bd` on one diagonal, sage `#d6eadf` and on-brand `#d7e6df` on the other.
  - `apple-touch-icon.png` 180×180: a full-bleed opaque square (iOS rounds the corners).
  - `icon-192.png` and `icon-512.png`: a rounded tile with transparent corners.
  - `icon-maskable-512.png`: full bleed. The mark's farthest corner is 175 px from the centre; the safe circle's radius
    is 205 px (40%), so the mark sits inside the centre 80%. The script prints this check.
- `tools/fetch_fonts.py`: downloads the latin-subset woff2 files into `fonts/`.
  - Files: `dm-sans-latin-400/500/600/700.woff2` and `source-serif-4-latin-600.woff2`.
  - Those are the weights styles.css uses: DM Sans 400 (body), 500, 600 and 700; Source Serif 4 600 (headings,
    `.empty-title`, `.me-name`, the code slots).
  - Source: Fontsource's static files on jsDelivr. If that fails, it falls back to the latin block of the Google Fonts
    css2 API.
  - It checks each file starts with `wOF2` and prints each size and the total. Expect roughly 15–25 KB per file,
    about 100 KB in all. I couldn't download them, so I can't give the real sizes.
- `docs/step4-handoff.md` (this file).

Modified:
- `index.html`
  - **CSP tightened:** `style-src 'self'; font-src 'self'`. Added `worker-src 'self'`. Removed
    `https://fonts.googleapis.com` and `https://fonts.gstatic.com`. `connect-src` is unchanged (Apps Script only).
  - Removed both Google Fonts preconnects and the Google Fonts stylesheet link.
  - New PWA/iOS tags:
    - Two `theme-color` tags: `#f4f5f3` for light and `#0e1412` for dark (the dark background differs).
    - `mobile-web-app-capable` and `apple-mobile-web-app-capable`.
    - `apple-mobile-web-app-status-bar-style: default` (see the choices below).
    - `apple-mobile-web-app-title "Trinity Hub"`.
    - The manifest link and the `apple-touch-icon` link.
  - The viewport tag already had `viewport-fit=cover`. Checked, unchanged.
  - New offline banner (`#netBanner`) between the top bar and `<main>`, with a Retry button. It reuses the
    `hintcard warn` look and `btn sage sm`.
- `styles.css`
  - Five `@font-face` rules (`font-display: swap`) at the top. The fallback stacks in `--serif`/`--sans` are unchanged.
  - A new Step 4 block:
    - The sticky offline banner (z-index 30: under the sheets, above the tab bar).
    - Side safe-area padding for `.app` and `.sheet`, so landscape on a notch iPhone stays clear.
    - Overflow fixes: long words in the Home welcome title, person names and sheet titles now wrap. Link chips and
      chip names now actually ellipsize; before, a long link label could push the card wider than the phone.
    - Toast radius is 24 px. A one-line toast looks the same; a two-line toast is now a rounded rectangle instead of
      text spilling past the pill ends.
    - Dark-mode fixes (below).
- `app.js`
  - `api()` now wraps the unchanged call (renamed `apiCall`) and records whether the hub was reachable. The request
    and response handling is unchanged.
  - The banner shows when:
    - the phone is offline (`navigator.onLine === false` / the `offline` event), or
    - the last call couldn't reach the hub (`fetch` threw, i.e. client code `network`).
  - It clears on the next call that gets any reply, or on the `online` event. If the app couldn't start (the full-screen
    "Can't reach the hub" view), coming back online retries by itself.
  - The banner never shows over that full-screen error view, which already has Try again. Existing toasts and inline
    errors are unchanged.
  - Retry makes one light `me` call:
    - Reached: the banner clears and the current screen reloads (`route()`).
    - Still unreachable: the existing network toast.
    - Still offline: "Still offline. Tap Retry once you're back online."
    - Signed out: the existing signed-out handling.
  - Service worker registration, guarded: only over https, never in `?mock=1`, and only if `serviceWorker` is supported.
    Errors are swallowed, so the app works without it.
  - New mock switch `&fail=network`: every call except `getHome` fails as "network" until the banner's Retry is tapped.
    Use it to see the banner.
  - Empty state: Projects "All" with no active projects now always has a line of text (it used to be blank for anyone
    who can't create projects).

Not changed: `gas/Code.gs`, `config.js`, `docs/api.md` (nothing contract-visible changed), `docs/spec.md`.

## GAS redeploy required?

**No.** `gas/Code.gs` is unchanged, so there's no Apps Script paste, no runTests and no new deployment version.

## What I verified, and how

All checks were by reading. No script, linter or browser ran in this session (see the note at the top).
- **Read in full first:** docs/spec.md, CLAUDE.md, docs/api.md, index.html, styles.css, app.js and config.js.
- **CSP vs. what the page loads:**
  - Scripts: only `config.js` and `app.js` (self).
  - Styles: only `styles.css` (self). There's no inline `<style>` or `style=` attribute in index.html. The only style
    writes in app.js are `element.style.transform` on progress bars, which CSP allows.
  - Fonts: `fonts/*.woff2` (self).
  - Images: `icons/*` (self) and the inline SVG sprite.
  - Manifest: self. Worker: `sw.js` (self).
  - API: `connect-src` (unchanged).
  - `grep` found no `googleapis`/`gstatic` left in index.html, styles.css, app.js or sw.js.
- **No innerHTML:** `grep innerHTML app.js` finds nothing. All new text (banner text, toasts) goes through
  `textContent`.
- **localStorage:** no new keys. The SW uses the Cache API (prefix `trinity_hub_shell_`), not localStorage.
- **Static data:** the new files hold no people, emails, roles or project data. `APP_NAME` stays in config.js. The app
  name is also written literally in the manifest and the `apple-mobile-web-app-title` tag, because both are read before
  any script runs.
- **sw.js read through:**
  - POSTs and cross-origin requests return before `respondWith`, so the browser handles them as if there were no worker.
  - Only exact shell URLs (query ignored) are served from the cache.
  - Activate deletes only older versions with this app's prefix. That matters because `xianmos007.github.io` is shared
    with cg-leaders.
- **app.js read through:**
  - The new code runs only after boot, so the `let`/`const` it needs are already set.
  - `$("netBanner")`, `$("netText")` and `$("netRetry")` exist in index.html.
  - `mockNetDown` is declared before anything uses it.
  - Retry can't be tapped while a sheet is open: the scrim covers the banner.
- **Dark mode audit** (by reading every colour in styles.css and app.js; app.js sets no colours). Every screen uses the
  tokens, which have dark values. Hard-coded light colours appear only on brand-green surfaces (white text, the mint
  bar, the `#f6d58e` overdue label, the white switch knob) and still read correctly on the dark brand green. The
  Planning Center badge, calendar dots, pills, banners, tab bar, sheets and sign-in all use tokens. Two real problems,
  both fixed:
  - The Me "Assignment emails" switch: on dark, "on" (brand `#1f5245`) and "off" (`#27312d`) were nearly the same
    colour. "On" now uses the accent in dark.
  - The role checkboxes in the person sheet: a checked box in brand green almost vanished on the dark card. Now accent
    in dark.

  Light mode is unchanged.
- **Empty states audit** (by reading every list renderer). Each already had a specific empty state:
  - Projects: none yet, and per filter Mine / All / Done.
  - Project with no tasks, and a project that isn't available.
  - Updates.
  - Design requests: none yet, and per filter Open / Taken / Done.
  - Calendar: a month day with nothing on it, and a week day with nothing planned.
  - Upcoming: nothing coming up (with the right line for editors and non-editors).
  - People: none, and a person with no devices.
  - Home: This week with no tasks or project, and Home with no areas.

  One gap, fixed: Projects "All" with no text. There is no search anywhere in the app, so there are no search-result
  states to add.
- **390 px audit: static only.** I did **not** render any screen. There's no headless browser here, and Node/Python
  couldn't run. So none of these screens has been looked at, light or dark: sign-in (email and code), Home, Me, People
  and roles, Design requests, Calendar (Month, Week, Upcoming), Projects, project detail, Updates, every sheet, the
  banner.

  What I checked by reading the CSS (content width 358 px):
  - Title bars: back + title + "+" leaves about 246 px for the title.
  - Segmented controls: 3 × ~116 px.
  - Calendar: month cells are ~46 × 48 px. The nav title has about 150 px, so a cross-year week title wraps to two
    lines; it doesn't overflow.
  - Tab bar: 4 × ~85 × 56 px, with safe-area padding at the bottom.
  - Sheets: up to 92vh tall, with bottom safe-area padding. The time fields are ~165 px each.
  - Tap targets: everything tappable is at least 44 px. That covers buttons (`.btn.sm` 44, `.btn` 48), `.icon-btn` 44,
    round checks 44, link chips 44, segment buttons 44, calendar days ~46×48, event/update/person rows ≥ 56, This week
    rows 52, and setting rows 64.

  The overflow fixes listed under styles.css came from this audit.

## Before you deploy (Ron)

1. Run `python3 tools/make_icons.py` and `python3 tools/fetch_fonts.py` (see the top of this file). Check that each
   icon prints its expected size (180, 192, 512, 512) and that all 5 fonts downloaded. Commit `icons/` and `fonts/`.
2. **New rule from now on:** shell files are cache-first. Every later front-end deploy (index.html, styles.css, app.js,
   config.js, manifest, icons, fonts) must also bump `CACHE` in `sw.js` (`trinity_hub_shell_v1` → `_v2` …). If you
   don't, phones keep the old app. For this first Step 4 deploy, `v1` is right.
3. Optional local check: serve the folder over http and open `index.html?mock=1&screen=home` at 390 px, light and
   `&theme=dark`. Add `&fail=network`, go to Projects, and you should see the banner; Retry clears it. The service worker
   doesn't run on http or in mock mode, so to see it, check the live https site in DevTools › Application.

## What Cristian must do

Nothing on the backend: no Apps Script, Sheet or config change. After Ron pushes:
- **Remove the old Home Screen icon and add Trinity Hub to the Home Screen again** (Safari › Share › Add to Home
  Screen). iOS only reads the new icon and app title when the app is added. Expect to sign in once more with an emailed
  code: iOS gives each Home Screen app its own storage, so removing the old one also removes its sign-in.
- If Safari shows old styling, close the app fully and reopen it, or reload once in Safari.

## Phone test checklist for Cristian

1. **Install and look.** Add Trinity Hub to the Home Screen. The icon should be four rounded squares on dark green, and
   the label "Trinity Hub". Open it: no Safari bars, and the headings use the serif font. Switch the phone to Dark Mode
   and check Home, Calendar and Me (the Assignment emails switch should clearly show on and off).
2. **Offline.** Turn on Airplane Mode and open the app from the Home Screen. It still opens, with a calm "Can't reach the
   hub" screen if it was fully closed, or the amber "You're offline" banner on a screen you already had open. Turn
   Airplane Mode off. The banner goes away (or tap Retry) and the screen loads.
3. **Nothing else changed.** Sign-in, ticking a task, adding an event and taking a design request all work as before.
   Planning Center events still show their badge.

## Choices you should know about

- **Status bar style `default`, not `black-translucent`.** Translucent would put white status-bar text over the light
  `#f4f5f3` background, where it can't be read. With `default`, iOS keeps the status bar out of the page.
- **`theme-color` follows the page background** (light `#f4f5f3`, dark `#0e1412`). The browser bar blends into the app.
  The manifest's `theme_color` is the brand green, as asked; the page tags win while the app is open.
- **Cache-first for the shell, including the page itself.** This keeps index.html and app.js from the same version, so
  you never get new HTML with old JS. The cost is the `CACHE` bump on every deploy (see above).
- **Self-hosted fonts are the latin subset.** Characters outside it (rare in names) fall back to the next font in the
  stack, character by character.

## Open items (honest list)

- Icon PNGs and font files: not generated or downloaded here. Run the two scripts (above). Their output (sizes, pixel
  dimensions, total font KB) is the real verification, and I haven't seen it.
- No `node --check` on app.js or sw.js (the shell refused it). The new code was checked by reading only.
- No rendered 390 px light/dark check of any screen (no browser). Please do the optional local check above, or check
  on the phone.
- `docs/api.md`'s header still says "Step 4 (PWA polish) is not built yet". I left api.md untouched as asked, because
  nothing contract-visible changed. `&fail=network` is documented here and in the mock comment in app.js, not in api.md's
  mock section.
- `tools/` is served by GitHub Pages like every other file. It holds only the two generator scripts (no data).
