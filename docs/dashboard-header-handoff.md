# Shepherding "This week" dashboard header (Dec 20, 2026)

Front end only. The owner supplied a screenshot of the old Shepherding page header and asked for it to replace the old "This week" summary block.

## What changed
- `app.js`: `shWeekPane` now builds its header with `shWeekHeader` (new), plus helpers `shWeekRange` and `shRing`. The family list below it is untouched. The other `.sh-summary` block (another tab) is untouched.
- `styles.css`: new `.sh-dash*`, `.sh-dcard*`, `.sh-ring*`, `.sh-tile*`, `.sh-days/.sh-day`, `.sh-who*` rules at the end of the file. They reuse the existing `--sh-*` variables, so light and dark follow the existing Shepherding theme. The card uses `--sh-brand`. The ring and the dot colours are fixed light-on-green values so they read in both modes.
- `sw.js`: cache version v10 to v11.
- No change to `gas/Code.gs`, `docs/api.md`, any action, CSP, fonts or origins. No redeploy of Apps Script is needed.

## Behaviour
- Title "This week", then the week range (`Dec 20 – 26`, `Dec 27 – Jan 2`, with years only if the week spans two years), then "New list Sunday" with "· N carried over" only when N > 0.
- Green card: reached / total, "reached so far", SVG ring (claimed + reached over total, with an aria-label stating the numbers), three tiles (Reached, Claimed, Open), and the late-week line "Unclaimed families carry over to next week." when `lateWeek` and open > 0.
- Day strip: S M T W T F S with dates. Today (the device's current date) gets a dark pill. Nothing is highlighted if today is outside the week.
- "Who's reaching out": two columns from `d.elders`, with an initial avatar, first name (`firstName`) and the existing per-elder count. Names come from the data, none are hardcoded.
- The title and numbers use a condensed system font stack (Arial Narrow, falling back to the Helvetica/Arial stack). No font was added, so the look is close to the screenshot's condensed face but not identical.

## Verification
- `node --check app.js` was NOT run: the shell in this session required approval for it and it was not granted. Please run `node --check app.js` before pushing.
- The only match for the HTML-injection API in `app.js` is the existing comment; the new code uses `createElement` / `textContent` only.
- A real-name grep of the changed files and this handoff: none.
- Not done: a visual check in a browser at 390px, light and dark (no browser in this shell). Please check with `?mock=1` on a phone: no horizontal overflow, ring, tiles, today pill, two elder columns.

## Cleanup
- `.scratch-header/` (the screenshot) was deleted and must never be committed.
