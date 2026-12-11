# Community Groups Leaders

A phone-friendly web app for Trinity Community Church community group leaders:
short lessons with quizzes, a guide library and shared materials, each leader's
group with team roles and member statuses, a people picker grouped by family,
and a new-guests handoff list for connectors.

## How it works
- The page here is static (HTML/CSS/JS) and served by GitHub Pages.
- It holds **no** people, groups, codes, lessons or materials. Those live in a
  private Google Sheet and are served by a bound Google Apps Script web app,
  which returns data only after a valid sign-in code or device token.
- Leaders pick their name and enter their code once per device; the device is
  then remembered. Codes can be reset and devices revoked from the Sheet.

The API endpoint is set in `index.html` (the `API` constant).
