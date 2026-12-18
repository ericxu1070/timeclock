/**
 * Restaurant Time Clock — Google Apps Script backend
 *
 * Deploy: Deploy → New deployment → Web app
 *   Execute as: Me
 *   Who has access: Anyone
 *
 * IMPORTANT: set the script timezone to the restaurant's timezone
 * (Project Settings → Time zone) — all stored timestamps use it.
 *
 * Sheets expected in the bound spreadsheet:
 *   Punches:   Timestamp | Employee Name | Employee ID | Action | Date
 *   Employees: ID | Name | PIN Hash        (row with ID=0 is the admin PIN)
 *   PayPeriod: B1 = PAY_START, B2 = PAY_END, headers in row 3, data from row 4
 *
 * Access control: every request must carry a device token issued by
 * PAIR_DEVICE (which costs the admin PIN). Tokens live in Script Properties,
 * never in the page source, so the public deployment URL on its own reveals
 * nothing and cannot punch anybody in.
 */

var SHEET_PUNCHES = "Punches";
var SHEET_EMPLOYEES = "Employees";
var SHEET_PAYPERIOD = "PayPeriod";
var SHEET_STATUS = "Status";

var PROP_TOKENS = "DEVICE_TOKENS";
var PROP_THROTTLE = "PIN_THROTTLE";
var PROP_PAIR = "PAIR_THROTTLE";

// PIN brute-force policy. A 4-digit PIN is only 10,000 guesses, so the
// server — not the kiosk UI — has to be the thing that counts failures.
var MAX_FAILS = 5;
var LOCKOUT_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------- dispatch

function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    if (p.action !== "GET_STATE") return jsonOut({ status: "error", error: "unknown_action" });
    if (!tokenValid(p.token)) return jsonOut({ status: "error", error: "unpaired" });
    return getState();
  } catch (err) {
    return jsonOut({ status: "error", error: String(err) });
  }
}

function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);

    // Pairing is the one action a brand-new tablet can call without a token.
    if (data.action === "PAIR_DEVICE") return pairDevice(data);

    if (!tokenValid(data.deviceToken))
      return jsonOut({ status: "error", error: "unpaired" });

    switch (data.action) {
      case "PUNCH":
        var pinGate = guardPin("emp:" + data.employeeId, function () {
          return verifyPin(data.employeeId, data.pinHash);
        });
        if (pinGate) return pinGate;
        return recordPunch(data);

      case "VERIFY_ADMIN":
        var adminGate = guardAdmin(data.adminPinHash);
        if (adminGate) return adminGate;
        return jsonOut({ status: "ok" });

      case "ADD_EMPLOYEE":
        return withAdmin(data, addEmployee);

      case "DELETE_EMPLOYEE":
        return withAdmin(data, deleteEmployee);

      case "SET_EMPLOYEE_PIN":
        return withAdmin(data, setEmployeePin);

      case "PURGE_PUNCHES":
        return withAdmin(data, purgePunches);

      case "CHANGE_ADMIN_PIN":
        return withAdmin(data, changeAdminPin);

      case "UNPAIR_ALL":
        return withAdmin(data, unpairAll);

      case "RESYNC":
        return withAdmin(data, function () {
          rebuildStatus();
          return getState();
        });

      default:
        return jsonOut({ status: "error", error: "unknown_action" });
    }
  } catch (err) {
    return jsonOut({ status: "error", error: String(err) });
  }
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

// Runs fn(data) only if the admin PIN checks out and isn't locked out.
function withAdmin(data, fn) {
  var gate = guardAdmin(data.adminPinHash);
  if (gate) return gate;
  return fn(data);
}

// ---------------------------------------------------------------- throttle
//
// One JSON blob in Script Properties keyed by "emp:<id>" / "admin".
// Failure volume is tiny, so a lock around the read-modify-write is cheap
// and keeps concurrent failures from losing an increment.

function throttleRead() {
  var raw = PropertiesService.getScriptProperties().getProperty(PROP_THROTTLE);
  if (!raw) return {};
  try {
    var o = JSON.parse(raw);
    return o && typeof o === "object" ? o : {};
  } catch (err) {
    return {};
  }
}

// Seconds left on a lockout, or 0 if the key is free to try.
function throttleRemaining(key) {
  var entry = throttleRead()[key];
  if (!entry || !entry.until) return 0;
  var left = entry.until - Date.now();
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

function throttleFail(key) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var state = throttleRead();
    var now = Date.now();

    // Prune entries that are neither locked nor recently active, so the
    // blob can't grow without bound.
    for (var k in state) {
      var s = state[k];
      if ((s.until || 0) < now && (s.last || 0) < now - LOCKOUT_MS) delete state[k];
    }

    var e = state[key] || { n: 0 };
    e.n = e.last && e.last > now - LOCKOUT_MS ? e.n + 1 : 1;
    e.last = now;
    if (e.n >= MAX_FAILS) {
      e.until = now + LOCKOUT_MS;
      e.n = 0;
    }
    state[key] = e;
    PropertiesService.getScriptProperties().setProperty(PROP_THROTTLE, JSON.stringify(state));
  } finally {
    lock.releaseLock();
  }
}

function throttleClear(key) {
  var state = throttleRead();
  if (!state[key]) return;
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    state = throttleRead();
    delete state[key];
    PropertiesService.getScriptProperties().setProperty(PROP_THROTTLE, JSON.stringify(state));
  } finally {
    lock.releaseLock();
  }
}

/**
 * Checks a PIN behind the lockout counter. Returns a ContentService error
 * response if the caller should be rejected, or null if the PIN was good.
 * Callers must not already hold the script lock — throttleFail takes it.
 */
function guardPin(key, verifyFn) {
  var wait = throttleRemaining(key);
  if (wait > 0) return jsonOut({ status: "error", error: "locked", retryAfter: wait });

  if (!verifyFn()) {
    throttleFail(key);
    var now = throttleRemaining(key);
    if (now > 0) return jsonOut({ status: "error", error: "locked", retryAfter: now });
    return jsonOut({ status: "error", error: "bad_pin" });
  }

  throttleClear(key);
  return null;
}

function guardAdmin(adminPinHash) {
  return guardPin("admin", function () {
    return verifyAdmin(adminPinHash);
  });
}

// ---------------------------------------------------------------- pairing

function tokenList() {
  var raw = PropertiesService.getScriptProperties().getProperty(PROP_TOKENS);
  if (!raw) return [];
  try {
    var a = JSON.parse(raw);
    return Array.isArray(a) ? a : [];
  } catch (err) {
    return [];
  }
}

function tokenValid(token) {
  if (!token) return false;
  var list = tokenList();
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].token === token) return true;
  }
  return false;
}

// PAIR_DEVICE is the one action open to anyone who knows the public URL, so
// it gets its own throttle, separate from the admin panel's. The failure
// counter never decays and is cleared only by a correct PIN. Every 5th
// failure locks pairing for LOCKOUT_MS * 2^(n/5 - 1), capped at 24 hours,
// so a stranger is held to about 5 guesses a day once the ramp is done and
// cannot lock the real admin out of the admin panel. The whole check runs
// under the script lock so parallel requests cannot share one attempt.
// To reset by hand, delete the PAIR_THROTTLE script property.
function pairGate(adminPinHash) {
  var props = PropertiesService.getScriptProperties();
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var st = {};
    try {
      st = JSON.parse(props.getProperty(PROP_PAIR) || "{}") || {};
    } catch (err) {
      st = {};
    }
    var now = Date.now();
    var left = (st.until || 0) - now;
    if (left > 0) return jsonOut({ status: "error", error: "locked", retryAfter: Math.ceil(left / 1000) });

    if (verifyAdmin(adminPinHash)) {
      props.deleteProperty(PROP_PAIR);
      return null;
    }

    st.n = (st.n || 0) + 1;
    if (st.n % 5 === 0) {
      var ms = Math.min(LOCKOUT_MS * Math.pow(2, st.n / 5 - 1), 24 * 3600 * 1000);
      st.until = now + ms;
      props.setProperty(PROP_PAIR, JSON.stringify(st));
      return jsonOut({ status: "error", error: "locked", retryAfter: Math.ceil(ms / 1000) });
    }
    props.setProperty(PROP_PAIR, JSON.stringify(st));
    return jsonOut({ status: "error", error: "bad_pin" });
  } finally {
    lock.releaseLock();
  }
}

function pairDevice(data) {
  var gate = pairGate(data.adminPinHash);
  if (gate) return gate;

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var list = tokenList();
    var token = Utilities.getUuid() + Utilities.getUuid().replace(/-/g, "");
    list.push({
      token: token,
      label: String(data.label || "Tablet").slice(0, 40),
      paired: fmtTimestamp(new Date()),
    });
    PropertiesService.getScriptProperties().setProperty(PROP_TOKENS, JSON.stringify(list));
    return jsonOut({ status: "ok", deviceToken: token });
  } finally {
    lock.releaseLock();
  }
}

// Revokes every paired device. Use if a tablet is lost or stolen; every
// kiosk (including this one) then has to re-pair with the admin PIN.
function unpairAll(data) {
  PropertiesService.getScriptProperties().deleteProperty(PROP_TOKENS);
  return jsonOut({ status: "ok" });
}

// ---------------------------------------------------------------- helpers

function getSheet(name) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet) throw new Error("Missing sheet: " + name);
  return sheet;
}

function employeeRows() {
  return getSheet(SHEET_EMPLOYEES).getDataRange().getValues().slice(1);
}

// Stored hashes are pasted into the sheet by hand, so tolerate stray
// whitespace and case rather than silently failing to match.
function normHash(v) {
  return String(v == null ? "" : v).trim().toLowerCase();
}

function verifyPin(employeeId, pinHash) {
  if (String(employeeId) === "0") return false; // admin row is not a punchable employee
  var given = normHash(pinHash);
  if (given.length !== 64) return false;
  var rows = employeeRows();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === String(employeeId)) return normHash(rows[i][2]) === given;
  }
  return false;
}

function verifyAdmin(adminPinHash) {
  var given = normHash(adminPinHash);
  if (given.length !== 64) return false;
  var rows = employeeRows();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === "0") return normHash(rows[i][2]) === given;
  }
  return false;
}

function toDate(v) {
  return v instanceof Date ? v : new Date(v);
}

function fmtTimestamp(d) {
  return Utilities.formatDate(d, Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm:ss");
}

function fmtDate(d) {
  return Utilities.formatDate(d, Session.getScriptTimeZone(), "yyyy-MM-dd");
}

// Decimal hours -> readable "Xh Ym" (e.g. 38.5 -> "38h 30m"),
// rounded to the nearest whole minute.
function hoursToHM(decimalHours) {
  var totalMin = Math.round(decimalHours * 60);
  var h = Math.floor(totalMin / 60);
  var m = totalMin % 60;
  return h + "h " + m + "m";
}

/**
 * Punch rows as [Timestamp, Name, ID, Action], header excluded.
 * Reads four columns instead of getDataRange() so the payload doesn't carry
 * the redundant Date column on every poll.
 */
function punchValues(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, 4).getValues();
}

/**
 * Newest punch per employee id, chosen BY TIMESTAMP.
 *
 * Row order is deliberately not trusted. The sheet is a user-facing
 * document: managers sort it, and the payroll instructions tell them to add
 * correcting OUT rows by hand. A single sort on the Action column would make
 * every employee's physically-last row their last OUT and show an empty
 * "on the clock" list all day. Ties fall back to row order.
 */
function lastPunchById(rows) {
  var last = {};
  for (var i = 0; i < rows.length; i++) {
    var id = String(rows[i][2]);
    if (id === "") continue;
    var ts = toDate(rows[i][0]);
    if (isNaN(ts.getTime())) continue;
    var prev = last[id];
    if (!prev || ts >= prev.ts)
      last[id] = { action: String(rows[i][3]), ts: ts, name: String(rows[i][1]) };
  }
  return last;
}

// ---------------------------------------------------------------- status cache
//
// WHY THIS EXISTS: "who is on the clock" is one row per employee, but it used
// to be derived by reading the whole punch history on every request. That is
// O(all punches ever) on the hot path — tens of thousands of cells shipped out
// of Sheets to produce one word per person — so the kiosk got measurably
// slower every week it ran, and worst under load when it matters most.
//
// The Status sheet holds that answer directly: bounded by headcount, not by
// history. Punches remains the source of truth; Status is a derived cache
// rebuilt from it on the pay-period trigger and on demand, so a manager's
// hand-edit to Punches still wins.

function getOrCreateStatusSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_STATUS);
  if (sh) return sh;
  try {
    sh = ss.insertSheet(SHEET_STATUS);
    sh.appendRow(["Employee ID", "Name", "Action", "Timestamp"]);
    sh.hideSheet(); // derived data — hidden so nobody edits it by hand
    return sh;
  } catch (err) {
    // Two first-ever requests can race to create it; insertSheet throws on
    // the loser. Whoever won already made it.
    var existing = ss.getSheetByName(SHEET_STATUS);
    if (existing) return existing;
    throw err;
  }
}

// Returns the cached map, or null if the cache has never been built.
function statusRead() {
  var sh = getOrCreateStatusSheet();
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return null;
  var rows = sh.getRange(2, 1, lastRow - 1, 4).getValues();
  var m = {};
  for (var i = 0; i < rows.length; i++) {
    var id = String(rows[i][0]);
    if (id === "") continue;
    m[id] = { action: String(rows[i][2]), ts: toDate(rows[i][3]), name: String(rows[i][1]) };
  }
  return m;
}

// Full rebuild from the authoritative Punches sheet. Slow and O(history), so
// it runs on the 30-minute trigger and on explicit admin resync — never on
// the request path unless the cache is missing entirely.
function rebuildStatus() {
  var last = lastPunchById(punchValues(getSheet(SHEET_PUNCHES)));
  var sh = getOrCreateStatusSheet();

  var out = [];
  for (var id in last) {
    out.push([Number(id), last[id].name, last[id].action, fmtTimestamp(last[id].ts)]);
  }
  out.sort(function (a, b) {
    return a[0] - b[0];
  });

  var lastRow = sh.getLastRow();
  if (lastRow > 1) sh.getRange(2, 1, lastRow - 1, 4).clearContent();
  if (out.length > 0) sh.getRange(2, 1, out.length, 4).setValues(out);
  return last;
}

// Cheap read for the request path, with a one-time lazy build.
function currentStatus() {
  var m = statusRead();
  if (m === null && getSheet(SHEET_PUNCHES).getLastRow() > 1) m = rebuildStatus();
  return m || {};
}

// Writes one employee's row in place. Two small ranged calls regardless of
// how much punch history exists.
function statusWrite(id, name, action, ts) {
  var sh = getOrCreateStatusSheet();
  var lastRow = sh.getLastRow();
  var target = -1;
  if (lastRow > 1) {
    var ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === String(id)) { target = i + 2; break; }
    }
  }
  var row = [Number(id), String(name || ""), action, ts];
  if (target > 0) sh.getRange(target, 1, 1, 4).setValues([row]);
  else sh.appendRow(row);
}

// ---------------------------------------------------------------- GET_STATE

function getState() {
  var empRows = employeeRows();
  var last = currentStatus();

  var employees = [];
  for (var j = 0; j < empRows.length; j++) {
    var empId = String(empRows[j][0]);
    if (empId === "" || empId === "0") continue; // skip blanks and the admin row
    var lp = last[empId];
    var emp = {
      id: Number(empId),
      name: String(empRows[j][1]),
      status: lp && lp.action === "IN" ? "IN" : "OUT",
    };
    if (emp.status === "IN") emp.clockedInAt = fmtTimestamp(lp.ts);
    employees.push(emp);
  }

  // serverTime lets the kiosk correct for a wrong tablet clock or timezone
  // when it renders elapsed shift time.
  return jsonOut({
    status: "ok",
    serverTime: fmtTimestamp(new Date()),
    employees: employees,
  });
}

// ---------------------------------------------------------------- PUNCH

function recordPunch(data) {
  if (data.punchType !== "IN" && data.punchType !== "OUT")
    return jsonOut({ status: "error", error: "invalid_punch_type" });

  // Warm the cache BEFORE taking the lock. A rebuild is O(history); doing it
  // inside the lock would serialise the whole shift-change rush behind one
  // slow read and push later punches past waitLock's timeout.
  currentStatus();

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getSheet(SHEET_PUNCHES);
    var lp = (statusRead() || {})[String(data.employeeId)];
    var current = lp && lp.action === "IN" ? "IN" : "OUT";

    // Punches must alternate. A kiosk showing stale state would otherwise
    // let someone punch IN twice, and updatePayPeriod would silently
    // undercount the shift. Rejecting here also makes a double-tap or a
    // retried request after a dropped response harmless.
    if (current === data.punchType) {
      return jsonOut({
        status: "error",
        error: current === "IN" ? "already_in" : "already_out",
        status_now: current,
        since: lp ? fmtTimestamp(lp.ts) : null,
      });
    }

    // Server clock is the source of truth; the tablet's clock is ignored.
    var now = new Date();
    var ts = fmtTimestamp(now);
    sheet.appendRow([
      ts,
      String(data.employeeName || ""),
      Number(data.employeeId),
      data.punchType,
      fmtDate(now),
    ]);
    statusWrite(data.employeeId, data.employeeName, data.punchType, ts);
    return jsonOut({ status: "ok", timestamp: ts });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- admin: employees

function addEmployee(data) {
  var name = String(data.name || "").trim();
  var pinHash = normHash(data.pinHash);
  if (!name || pinHash.length !== 64)
    return jsonOut({ status: "error", error: "invalid_input" });

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var rows = employeeRows();
    var maxId = 0;
    for (var i = 0; i < rows.length; i++) {
      var n = Number(rows[i][0]);
      if (!isNaN(n) && n > maxId) maxId = n;
    }
    var newId = maxId + 1;
    getSheet(SHEET_EMPLOYEES).appendRow([newId, name, pinHash]);
    return jsonOut({ status: "ok", employee: { id: newId, name: name, status: "OUT" } });
  } finally {
    lock.releaseLock();
  }
}

function deleteEmployee(data) {
  var idStr = String(data.employeeId);
  if (idStr === "0") return jsonOut({ status: "error", error: "cannot_delete_admin" });

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var empSheet = getSheet(SHEET_EMPLOYEES);
    var rows = empSheet.getDataRange().getValues();
    var rowIndex = -1;
    var name = "";
    for (var i = 1; i < rows.length; i++) {
      if (String(rows[i][0]) === idStr) {
        rowIndex = i + 1;
        name = String(rows[i][1]);
        break;
      }
    }
    if (rowIndex === -1) return jsonOut({ status: "error", error: "not_found" });

    // Close an open shift so their hours stay countable after deletion.
    var punchSheet = getSheet(SHEET_PUNCHES);
    var lp = currentStatus()[idStr];
    if (lp && lp.action === "IN") {
      var now = new Date();
      var outTs = fmtTimestamp(now);
      punchSheet.appendRow([outTs, name, Number(idStr), "OUT", fmtDate(now)]);
      statusWrite(idStr, name, "OUT", outTs);
    }

    empSheet.deleteRow(rowIndex);
    return jsonOut({ status: "ok" });
  } finally {
    lock.releaseLock();
  }
}

function setEmployeePin(data) {
  var newHash = normHash(data.newPinHash);
  if (newHash.length !== 64) return jsonOut({ status: "error", error: "invalid_input" });
  if (String(data.employeeId) === "0")
    return jsonOut({ status: "error", error: "use_change_admin_pin" });

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet(SHEET_EMPLOYEES);
    var rows = sheet.getDataRange().getValues();
    for (var i = 1; i < rows.length; i++) {
      if (String(rows[i][0]) === String(data.employeeId)) {
        sheet.getRange(i + 1, 3).setValue(newHash);
        return jsonOut({ status: "ok" });
      }
    }
    return jsonOut({ status: "error", error: "not_found" });
  } finally {
    lock.releaseLock();
  }
}

function changeAdminPin(data) {
  var newHash = normHash(data.newAdminPinHash);
  if (newHash.length !== 64) return jsonOut({ status: "error", error: "invalid_input" });

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet(SHEET_EMPLOYEES);
    var rows = sheet.getDataRange().getValues();
    for (var i = 1; i < rows.length; i++) {
      if (String(rows[i][0]) === "0") {
        sheet.getRange(i + 1, 3).setValue(newHash);
        return jsonOut({ status: "ok" });
      }
    }
    return jsonOut({ status: "error", error: "admin_row_missing" });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- admin: purge

function purgePunches(data) {
  var cutoff = new Date(data.before);
  if (isNaN(cutoff.getTime())) return jsonOut({ status: "error", error: "invalid_date" });

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet(SHEET_PUNCHES);
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return jsonOut({ status: "ok", deleted: 0 });

    // Rewrite kept rows in one batch instead of deleting row-by-row
    // (deleteRow is one API call per row and crawls on large sheets).
    var kept = [];
    var deleted = 0;
    for (var i = 1; i < values.length; i++) {
      var d = toDate(values[i][4]); // column E = Date
      if (d < cutoff) deleted++;
      else kept.push(values[i]);
    }
    if (deleted > 0) {
      sheet.getRange(2, 1, values.length - 1, values[0].length).clearContent();
      if (kept.length > 0)
        sheet.getRange(2, 1, kept.length, values[0].length).setValues(kept);
      // Purging can remove the punches the cache was derived from.
      rebuildStatus();
    }
    return jsonOut({ status: "ok", deleted: deleted });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- pay period

/**
 * Recomputes the PayPeriod summary. Run on a time-driven trigger
 * (Triggers → Add → updatePayPeriod → Time-driven → every 30 minutes).
 *
 * Overtime is computed PER 7-DAY WORKWEEK anchored to PAY_START (FLSA
 * rule), not on the pay-period total — a bi-weekly period with 35h/35h
 * has zero overtime. Each shift is attributed to the week its IN falls in.
 */
function updatePayPeriod() {
  // Reconcile the status cache against the real punch history on the same
  // trigger. This is where a manager's hand-edit or an accidental sort of the
  // Punches sheet gets picked up, off the request path where it can't hurt
  // kiosk latency.
  try {
    rebuildStatus();
  } catch (err) {
    // Never let a cache rebuild block payroll from being recomputed.
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var punches = ss.getSheetByName(SHEET_PUNCHES);
  var summary = ss.getSheetByName(SHEET_PAYPERIOD);

  var payStart = new Date(summary.getRange("B1").getValue());
  var payEnd = new Date(summary.getRange("B2").getValue());
  if (isNaN(payStart.getTime()) || isNaN(payEnd.getTime())) return;
  payEnd.setHours(23, 59, 59); // include the full end day

  var rows = punches.getDataRange().getValues().slice(1);

  var byEmployee = {};
  for (var i = 0; i < rows.length; i++) {
    var ts = toDate(rows[i][0]);
    if (isNaN(ts.getTime())) continue;
    if (ts < payStart || ts > payEnd) continue;
    var name = String(rows[i][1]);
    if (!byEmployee[name]) byEmployee[name] = [];
    byEmployee[name].push({ ts: ts, action: String(rows[i][3]) });
  }

  var MS_PER_WEEK = 7 * 24 * 3600000;
  var results = [];
  for (var name2 in byEmployee) {
    var list = byEmployee[name2];
    list.sort(function (a, b) {
      return a.ts - b.ts;
    });

    var weekHours = {};
    var openIn = null;
    var anomalies = 0;
    for (var j = 0; j < list.length; j++) {
      var p = list[j];
      if (p.action === "IN") {
        // A second IN with no OUT between is bad data (historically from a
        // double-tap on a stale card). Keep the EARLIER one so the shift
        // isn't shortened, and surface it rather than silently absorbing it.
        if (openIn) anomalies++;
        else openIn = p.ts;
      } else if (p.action === "OUT") {
        if (!openIn) {
          anomalies++; // OUT with no matching IN
          continue;
        }
        var hours = (p.ts - openIn) / 3600000;
        var week = Math.floor((openIn - payStart) / MS_PER_WEEK);
        weekHours[week] = (weekHours[week] || 0) + hours;
        openIn = null;
      }
    }

    var total = 0,
      regular = 0,
      overtime = 0;
    for (var w in weekHours) {
      var h = weekHours[w];
      total += h;
      regular += Math.min(h, 40);
      overtime += Math.max(0, h - 40);
    }

    var notes = [];
    if (openIn) notes.push("On the clock since " + fmtTimestamp(openIn));
    if (anomalies)
      notes.push("CHECK: " + anomalies + " unmatched punch" + (anomalies === 1 ? "" : "es"));

    // Columns: Name | Total Hours | Total (h:m) | Regular Hours | Regular (h:m)
    //        | Overtime Hours | Overtime (h:m) | Notes
    results.push([
      name2,
      total.toFixed(2),    hoursToHM(total),
      regular.toFixed(2),  hoursToHM(regular),
      overtime.toFixed(2), hoursToHM(overtime),
      notes.join(" · "),
    ]);
  }

  results.sort(function (a, b) {
    return a[0].localeCompare(b[0]);
  });

  // Clear old data rows generously, then write the fresh set (8 columns).
  var lastRow = summary.getLastRow();
  var clearRows = Math.max(lastRow - 3, results.length, 1);
  summary.getRange(4, 1, clearRows, 8).clearContent();
  if (results.length > 0) summary.getRange(4, 1, results.length, 8).setValues(results);
}
