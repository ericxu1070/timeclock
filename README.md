# Restaurant Time Clock

A self-contained kiosk web app for clocking employees in and out with a
personal PIN. Every punch writes a row to a Google Sheet in real time.
No subscriptions, no backend server — Google Apps Script (free) is the backend.

```
[Tablet kiosk]  →  [Google Apps Script web app]  →  [Google Sheet]
```

| File | What it is |
|------|------------|
| `index.html` | The entire kiosk app (HTML + CSS + JS, one file) |
| `Code.gs` | The Apps Script backend, pasted into your Google Sheet |
| `.env.example` | Template for `.env` — holds your `SCRIPT_URL` config |
| `.nojekyll` | Makes GitHub Pages serve the `.env` dotfile |
| `tablet-setup.html` | Staff-facing guide for pairing a tablet and reading the kiosk |
| `timeclock-plan.md` | Full design document |

---

## Setup (one time, ~15 minutes)

### 1. Create the Google Sheet

Create a new Google Sheet with **three tabs**, named exactly:

**`Punches`** — row 1 headers:

| Timestamp | Employee Name | Employee ID | Action | Date |
|---|---|---|---|---|

**`Employees`** — row 1 headers, row 2 is the reserved admin row:

| ID | Name | PIN Hash |
|---|---|---|
| 0 | \_\_admin\_\_ | *(paste admin PIN hash — see step 2)* |

> **The admin row must be exactly this shape — all three cells filled:**
> - **A2 must be the number `0`.** The backend recognizes the admin row
>   *only* by `ID = 0`. If you leave the ID blank, the admin PIN won't
>   work; if you use any other number, the row shows up on the kiosk as a
>   regular employee.
> - **B2** is just a label — `__admin__` or anything readable.
> - **C2** is the 64-character **hash** from step 2, not the PIN itself.
>   Paste it with no spaces before or after.
>
> Don't add regular employees by hand — the kiosk list stays empty until
> you add them through the in-app admin panel (step 6), which fills in
> IDs and hashes for you.

**`PayPeriod`** — config cells and headers:

- `A1`: `PAY_START`, `B1`: first day of the current pay period (e.g. `2026-06-08`)
- `A2`: `PAY_END`, `B2`: last day of the period (e.g. `2026-06-21`)
- Row 3 headers (8 columns): `Employee Name | Total Hours | Total (h:m) | Regular Hours | Regular (h:m) | Overtime Hours | Overtime (h:m) | Notes`

  The `Hours` columns are decimal (e.g. `38.50`) for multiplying by wage;
  the `(h:m)` columns are the same value shown readably (e.g. `38h 30m`).

A fourth tab, **`Status`**, is created and hidden automatically the first time
the app runs. It caches each employee's current IN/OUT state so the kiosk
never has to read the whole punch history to answer "who is on the clock".
Don't edit it by hand: it is rebuilt from `Punches` every 30 minutes and
whenever you tap **Resync from sheet** in the admin panel.

### 2. Generate your admin PIN hash

Open any browser, press F12 → Console, paste this with your chosen 4-digit PIN:

```js
crypto.subtle.digest("SHA-256", new TextEncoder().encode("1234"))
  .then(b => console.log(Array.from(new Uint8Array(b))
  .map(x => x.toString(16).padStart(2, "0")).join("")));
```

Copy the 64-character output into cell `C2` of the `Employees` sheet.
Raw PINs are never stored anywhere — only SHA-256 hashes.

### 3. Deploy the Apps Script

1. In the Sheet: **Extensions → Apps Script**
2. Delete the placeholder code, paste in the contents of `Code.gs`, save
3. **Project Settings (gear icon) → Time zone** — set to the restaurant's
   timezone. All punch timestamps use the **server clock in this timezone**,
   so a misconfigured tablet can't record wrong times.
4. **Deploy → New deployment → Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
5. Authorize when prompted, then copy the **Web app URL**

> Updating the script later: use **Deploy → Manage deployments → ✏️ → New
> version** on the *existing* deployment. Creating a brand-new deployment
> changes the URL and breaks the frontend.

### 4. Add the pay period trigger

In Apps Script: **Triggers (clock icon) → Add Trigger**
- Function: `updatePayPeriod`
- Event source: Time-driven → Minutes timer → **Every 30 minutes**

### 5. Configure and host the frontend

1. Copy `.env.example` to `.env` and paste the Web app URL after
   `SCRIPT_URL=`. `index.html` itself never needs editing.
2. Host the files anywhere static — GitHub Pages is free: create a repo,
   upload `index.html`, `.env`, and `.nojekyll`, enable Pages in repo
   settings. (`.nojekyll` is required — without it GitHub Pages skips
   dotfiles and the app can't load `.env`.)
3. Open the page — it will ask you to **pair this tablet** (see step 6)

> **What the `.env` file is (and isn't).** Browsers have no environment
> variables, so the app fetches `.env` from the host at runtime. Keeping the
> URL there (with `.env` in `.gitignore`) keeps it out of your committed
> source — useful if the repo is public. It is **not** hidden from visitors:
> anything the page can fetch, a visitor can fetch. That's fine for
> `SCRIPT_URL` (the browser needs it anyway, and all actions are PIN-gated
> server-side), but never put real secrets in it.

### 6. Pair the tablet, then add employees

On first open the page shows **Pair this tablet**. Tap it and enter the admin
PIN. The server issues that device a token, which the tablet stores locally
and sends with every request from then on. You only do this once per device.

Until a tablet is paired it can't see the roster or record anything, so the
deployment URL on its own is useless to anyone who finds it.

Then tap the **gear icon** (bottom-left) → enter your admin PIN → **Add
employee**. Each employee gets a name and their own 4-digit PIN. Done.

### 7. Tablet kiosk mode

- **Android**: install Fully Kiosk Browser (free), point it at your page URL,
  enable *Keep Screen On* and *Motion Detection / Wake*
- **iPad**: open the page in Safari, then enable **Guided Access**
  (Settings → Accessibility → Guided Access, triple-click to lock)

---

## Daily use

- **Clock out** (home screen): shows everyone currently on the clock with
  live elapsed time. Tap your name → enter PIN.
- **Clock in**: tap the orange **+ Clock In** button → tap your name → PIN.
- Wrong PIN: the dots shake; 3 misses in a row shows "see a manager".

## Admin panel (gear icon)

- **Employees** — see live status, reset anyone's PIN, delete (two-tap
  confirm; an open shift is auto-closed with an OUT punch so hours count)
- **Resync from sheet** — applies hand-edits to `Punches` immediately instead
  of waiting for the next 30-minute rebuild
- **Add employee** — name + PIN
- **Change admin PIN**
- **Purge punch history** — permanently deletes punches *before* a chosen
  date. Run only after payroll for those periods is finalized and exported.
- **Unpair all tablets** — revokes every device token, including this one.
  Use if a tablet is lost or stolen; each tablet must then re-pair.

## Payroll

The `PayPeriod` tab refreshes every 30 minutes with each employee's total,
regular, and overtime time for the window in `B1`/`B2` — shown both as
decimal hours (for wage math) and as readable `Xh Ym`.

- **Overtime** is computed per 7-day workweek anchored to `PAY_START`
  (federal FLSA rule), not on the period total. If your legal workweek
  starts on a fixed weekday, set `PAY_START` on that weekday.
- The **Notes** column flags anyone still on the clock (or who missed a
  clock-out). Fix a missed clock-out by adding a correcting `OUT` row
  directly in the `Punches` sheet.
- At period end: export/copy the `PayPeriod` data, then update `B1`/`B2`
  for the new period.

## Security model (short version)

- Only SHA-256 PIN hashes are stored; raw PINs never leave the device.
- Hashes are **never sent to the browser** — the server verifies every
  punch and every admin action against the `Employees` sheet.
- **Every request needs a device token.** Tokens are issued only in exchange
  for the admin PIN and live in the tablet's `localStorage` plus the script's
  properties. They are never in `.env`, the page source, or the repo, so the
  deployment URL by itself reveals nothing and cannot punch anyone in.
- **PIN attempts are rate-limited server-side**: 5 failures on one employee
  (or on the admin PIN) locks that PIN for 5 minutes. The kiosk's 3-strike
  message is only cosmetic; this is the control that actually holds, because
  a 4-digit PIN is just 10,000 guesses.
- `.env` still holds `SCRIPT_URL`, and anything the page can fetch a visitor
  can fetch. That's fine; the URL is no longer sufficient for anything.

### What the device token stops, and what it doesn't

Stops: anyone on the internet who only knows the public `SCRIPT_URL` (it is
committed in `.env`). Without a valid token they cannot read the roster, punch
anyone in or out, or run any admin action. Every reply is just `unpaired`.
The only unauthenticated action is `PAIR_DEVICE`, which needs the admin PIN.
It has its own lockout, separate from the admin panel's: the failure count
never resets except on a correct PIN, and every 5th failure locks pairing for
5, 10, 20, ... minutes, capped at 24 hours. Once the ramp is done a stranger
gets about 5 guesses a day, so the 10,000-PIN space takes years to cover, and
their guesses cannot lock you out of the admin panel. The admin row (ID 0)
also cannot be guessed through the punch action.

Does not stop:

- **Someone who has the admin PIN.** They can pair their own device.
- **A tablet that is lost or stolen while paired.** Its token works until you
  tap **Unpair all tablets** (then re-pair the rest).
- **A patient, lucky guesser.** About 5 guesses a day is slow, not impossible.
  A 4-digit PIN stays a weak secret. A stronger option is a long random
  pairing code kept in Script Properties instead of the admin PIN.
- **Pairing lockout nuisance.** A stranger can keep pairing locked (up to 24
  hours), so you could not pair a new tablet until it expires. To reset it
  sooner, delete the `PAIR_THROTTLE` script property. Already paired tablets
  and the admin panel keep working.
- **Anyone who can read the tablet's `localStorage` or the Script Properties.**
  Tokens are stored there in plain text.

Deploying this version: redeploy `Code.gs` as a new version of the existing
web app (Deploy, Manage deployments, edit, New version). No new Script
Properties are set by hand and already paired tablets keep working.


## Troubleshooting

**The kiosk is slow to load, and got slower over time**

Fixed in the current version, but worth knowing: the app used to read the
entire `Punches` sheet on every status check, so load time grew with your
punch history. It now reads the small `Status` tab instead, which is sized by
headcount rather than history. If it is still slow:

- The first request after a quiet period pays an Apps Script **cold start**
  of a few seconds. This is normal and unavoidable on the free tier.
- Check the `Status` tab exists and has one row per employee. If it's empty,
  tap **Resync from sheet**.

**Nobody shows as clocked in, but people are on shift**

- Tap **Resync from sheet** in the admin panel. This rebuilds statuses from
  the real punch history.
- Check nobody **sorted the `Punches` sheet**. Sorting is safe now (statuses
  are chosen by timestamp, not row position), but it used to flip everyone to
  OUT, so it's worth confirming the data itself looks right.
- Check the header's **"Synced Xm ago"** label. If it's amber or red the
  tablet has lost contact with the server, and the list you're looking at is
  frozen rather than accurate.

**"Already clocked in" when tapping clock in**

The sheet says they're already on the clock, so the punch was refused instead
of writing a duplicate (duplicates silently shorten paid hours). The kiosk
resyncs itself right after showing this. If the sheet is genuinely wrong, add
a correcting row in `Punches` and tap **Resync from sheet**.

**Admin PIN doesn't unlock the panel**
- Check cell `A2` in `Employees` is the number `0` — a blank or different
  ID is the usual cause.
- Check `C2` holds the 64-character hash (not the raw PIN), with no
  leading/trailing spaces.
- Sheet edits take effect immediately — no redeploy needed. Just retry.

**The admin shows up as an employee on the kiosk**
- Its ID isn't `0`. Set `A2` to `0` and it disappears from the kiosk.

**Kiosk shows no employees**
- Normal until you add them via the admin panel (gear icon → Add
  employee). The hand-made admin row is the only row that should ever be
  entered directly in the sheet.

## Known limitations (by design)

- No daily/California-style overtime (weekly 40h only)
- No offline queue — if wifi drops, the app shows "No connection" and the
  punch is not recorded
- No break tracking
- Employees can't change their own PIN (admin does it)
