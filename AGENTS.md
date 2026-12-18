# Timeclock (Bento.Clock)

Kiosk web app for restaurant staff to clock in and out with a PIN. Static
frontend on GitHub Pages, Google Apps Script backend writing to a Google Sheet.
No build step, no package manager, no test suite.

## Layout

- `index.html`: the whole kiosk app (HTML, CSS, JS inline). Reads `SCRIPT_URL` from `.env` at runtime.
- `Code.gs`: Apps Script backend (`doGet`/`doPost`, PIN throttle, device-token pairing, punches, payroll in `updatePayPeriod`).
- `.env`: committed on purpose; holds only `SCRIPT_URL` (Pages can serve only committed files). `.env.example` is the template.
- `.nojekyll`: lets Pages serve the `.env` dotfile.
- `tablet-setup.html`: staff-facing pairing guide.
- `timeclock-plan.md`: design document. `README.md`: setup, security model, troubleshooting.

## Deploy

- `Code.gs`: paste into the Sheet's Extensions, Apps Script editor, then Deploy, Manage deployments, edit the existing deployment, New version. A new deployment changes the URL and breaks the kiosk. Set the script time zone to the restaurant's.
- `index.html` plus `.env` (and `.nojekyll`): push to the GitHub Pages branch; Pages serves them as-is.
- Already paired tablets keep working after a backend redeploy; re-pair only after Unpair all.
- The pay period trigger (`updatePayPeriod`, every 30 minutes) is set up once in the Apps Script UI.

## Checks (no real tests exist)

- Inline JS syntax: extract the `<script>` body of `index.html` to a temp `.js` file and run `node --check` on it.
- `Code.gs`: copy to a temp `.js` file and run `node --check`. It cannot run locally without mocking `SpreadsheetApp`, `PropertiesService`, `LockService`, `ContentService`, `Utilities`.

## Auth model

Every request except `PAIR_DEVICE` needs a device token. Tokens are minted by `PAIR_DEVICE` (admin PIN required), stored in Script Properties (`DEVICE_TOKENS`; pairing attempts throttle in `PAIR_THROTTLE`) and the tablet's `localStorage`. Never put secrets in `.env`, `index.html`, or the repo.

## Do not

- Do not change sheet names, column order, or the admin row (ID 0) shape without updating `Code.gs`, `README.md`, and the plan together.
- Do not send PIN hashes to the browser or log them.
- Do not create a new Apps Script deployment; version the existing one.
- Do not edit the live Google Sheet or Apps Script project from an agent.
