import {
  fetchSwipes, fetchInsights, fetchCalendar, computeAttendance,
  applyBadge, maybeNotifyLeave, maybeNotifyHeadsUp, maybeNotifyBreak,
  saveCache, loadCache, requestAutoLogin, getAutoLoginSettings,
  fmtAge, fmtDuration, fmtClock, clockFromSeconds, todayStr, monthStartStr, applyTheme,
  DEFAULT_REQUIRED_MINUTES, DEFAULT_LEAVE_MINUTES, DEFAULT_HEADSUP_MINUTES,
} from "./shared.js";

const $ = (id) => document.getElementById(id);
const get = (keys) => chrome.storage.local.get(keys);
const defaultTenant = "mavenvista";
const dateFromKey = (key) => new Date(key + "T00:00:00");
const fullDate = (date) => date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
const icon = (name) => '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
const text = (id, value) => { $(id).textContent = value; };
const setVisible = (id, visible) => { $(id).hidden = !visible; };

const views = ["today", "month", "settings"];
const liveModes = ["till", "worked", "breakLeft", "breakTaken"];
const pastModes = ["worked", "breakTaken"];
let settings = {};
let currentView = "today";
let selectedDay = todayStr();
let month = dateFromKey(monthStartStr(new Date()));
let selectedMonthDay = selectedDay;
let loadedDay;
let loadedMonth;
let centerKey = "till";
let dailyData;
let liveData;
let dailyRequest = 0;
let monthRequest = 0;
let previewRequest = 0;
let dailySyncAt;
let isSetup = false;
let dailyStale = false;
let settingsObserver;

const requiredSeconds = () => (settings.requiredMinutes || DEFAULT_REQUIRED_MINUTES) * 60;
const leaveMinutes = () => settings.leaveMinutes ?? DEFAULT_LEAVE_MINUTES;
const headsUp = () => settings.headsUpMinutes ?? DEFAULT_HEADSUP_MINUTES;
const linked = () => !!(settings.subdomain && settings.empId);

function attendance(data, key) {
  const countLive = key === todayStr();
  const options = countLive ? { countLive, leaveMinutes: leaveMinutes() } : { countLive };
  if (!countLive) {
    const past = computeAttendance(data, requiredSeconds(), options);
    options.now = past.lastSwipe || dateFromKey(key);
  }
  return computeAttendance(data, requiredSeconds(), options);
}

function paintShell() {
  applyTheme(settings.theme, settings.accent, settings.colors);
  isSetup = !linked();
  $("app").classList.toggle("connected", !isSetup);
  text("brandName", isSetup ? "greytHR Time Remaining" : "greytHR");
  text("tenant", settings.subdomain || "");
  setVisible("tenant", !isSetup);
  setVisible("setupBadge", isSetup);
  setVisible("refresh", !isSetup);
  setVisible("navigation", !isSetup);
  setVisible("dateNav", !isSetup);
  setVisible("footer", !isSetup);
  if (!isSetup && !$("settingsFrame").hasAttribute("src")) $("settingsFrame").src = "options.html?popup";
  updateBadgePreview();
  paintSync();
}

function updateBadgePreview() {
  const visible = !isSetup && settings.badgeEnabled !== false && liveData;
  if (visible) {
    const r = attendance(liveData, todayStr());
    text("headerBadge", r.canLeave ? "✓ Ready" : fmtDuration(r.tillLeaveSec ?? r.remainingSec));
    $("headerBadge").title = r.canLeave ? "Ready to leave" : "Time until earliest leave";
  }
  setVisible("headerBadge", visible);
}

function paintSync() {
  const at = Math.max(dailySyncAt || 0, settings.lastBgStatus === "ok" ? settings.lastBgRunAt || 0 : 0);
  const paused = settings.lastBgStatus === "expired" && (!at || settings.lastBgRunAt > at);
  text("syncStatus", isSetup ? "" : paused ? "Sync paused" : at ? "Synced " + fmtAge(at) : "Waiting for sync");
  $("syncStatus").title = "Background auto-refresh runs every minute.";
}

function showDayState(title, message, { error = false, action, busy = false } = {}) {
  const el = $("state");
  setVisible("dailyContent", false);
  setVisible("notice", false);
  el.className = "card state" + (error ? " error" : "");
  el.setAttribute("aria-busy", String(busy));
  el.replaceChildren();
  const heading = document.createElement("h2");
  heading.textContent = title;
  el.append(heading);
  if (message) {
    const description = document.createElement("p");
    description.className = "subtle";
    description.textContent = message;
    el.append(description);
  }
  if (action) el.append(portalAction(action, true));
  setVisible("state", true);
}

function portalAction(label, primary = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = primary ? "primary" : "text-button";
  button.textContent = label;
  button.addEventListener("click", () => openPortal());
  return button;
}

function showNotice(title, message, expired = false, action = false) {
  const el = $("notice");
  el.className = "notice" + (expired ? " error" : "");
  const heading = document.createElement("strong");
  heading.textContent = title;
  const description = document.createElement("span");
  description.className = "subtle";
  description.textContent = message;
  el.replaceChildren(heading, description);
  if (action) el.append(portalAction("Sign in to greytHR"));
  setVisible("notice", true);
}

function shiftStatus(r, live) {
  const overBreak = live && r.breakBudgetSec != null && r.breakTakenSec > r.breakBudgetSec + 0.5;
  if (live && r.canLeave && !r.lastIsOut) return ["Ready to leave", "ready", "✓"];
  if (live && r.completed && !r.canLeave) return ["Work done · Waiting", "waiting", "◷"];
  if (live && overBreak) return ["Over break", "over", "!"];
  if (live && r.lastIsOut && !r.completed) return ["On break", "break", "Ⅱ"];
  if (live && r.clockedIn) return ["Clocked in", "working", "●"];
  return [r.lastIsOut ? "Clocked out" : "Open swipe", "off", "○"];
}

function renderMetrics(r, live) {
  const over = r.breakBudgetSec != null && r.breakTakenSec > r.breakBudgetSec + 0.5;
  const breakLeft = over ? "+" + fmtDuration(r.breakTakenSec - r.breakBudgetSec) : fmtDuration(r.breakLeftSec);
  const netLeft = r.completed ? "Target met" : fmtDuration(r.remainingSec) + " net left";
  const modes = live ? liveModes : pastModes;
  const mode = modes.includes(centerKey) ? centerKey : modes[0];
  const metric = {
    till: ["Till earliest leave", fmtDuration(r.tillLeaveSec ?? r.remainingSec)],
    worked: ["Worked", fmtDuration(r.workedSec)],
    breakLeft: [over ? "Over break" : "Break left", r.breakLeftSec == null ? "—" : breakLeft],
    breakTaken: ["Break taken", fmtDuration(r.breakTakenSec)],
  }[mode];
  const [status, tone, symbol] = shiftStatus(r, live);
  text("statusPill", symbol + " " + status);
  $("statusPill").dataset.tone = tone;
  text("shiftTarget", fmtDuration(r.requiredSec) + " shift");
  text("centerLabel", metric[0]);
  text("centerValue", metric[1]);
  $("metricButton").setAttribute("aria-label", metric.join(", ") + ". Show next metric");
  if ($("modeDots").dataset.mode !== mode) {
    $("modeDots").innerHTML = modes.map((key) => key === mode ? '<span class="active"></span>' : "<span></span>").join("");
    $("modeDots").dataset.mode = mode;
  }

  const end = live ? r.earliestLeave : r.lastSwipe;
  text("leaveLabel", live ? "Leave at" : r.lastIsOut ? "Last out" : "Last swipe");
  text("leaveAt", fmtClock(end));
  const percent = Math.round(r.progress * 100);
  const breakPercent = live && r.breakBudgetSec > 0
    ? 100 * r.breakTakenSec / (r.requiredSec + r.breakBudgetSec)
    : 0;
  $("workProgress").setAttribute("aria-valuenow", percent);
  $("workedBar").style.width = percent + "%";
  $("breakBar").style.width = Math.min(100 - percent, breakPercent) + "%";
  text("progressStart", fmtClock(r.firstIn));
  text("progressLabel", percent + "% done");
  text("progressEnd", fmtClock(end));
  text("worked", fmtDuration(r.workedSec));
  text("workedDetail", netLeft);
  text("breakLabel", live ? over ? "Over break" : "Break left" : "Break taken");
  text("breakValue", live && r.breakLeftSec != null ? breakLeft : fmtDuration(r.breakTakenSec));
  text("breakDetail", live && r.breakBudgetSec != null
    ? fmtDuration(r.breakTakenSec) + " of " + fmtDuration(r.breakBudgetSec) + " used"
    : countLabel(r.breakCount, "break"));
  text("firstIn", fmtClock(r.firstIn));
  text("firstDetail", live ? "First swipe today" : "First swipe");
  const reminder = live && !r.canLeave && r.earliestLeave && settings.notificationsEnabled !== false && headsUp() > 0;
  text("extraLabel", live ? "Reminder" : "Required");
  text("extraValue", live
    ? reminder ? fmtClock(new Date(r.earliestLeave.getTime() - headsUp() * 60000)) : "—"
    : fmtDuration(r.requiredSec));
  text("extraDetail", live
    ? reminder ? headsUp() + "m heads-up" : r.canLeave ? "Ready to leave" : "Heads-up off"
    : netLeft);
}

function countLabel(count, unit) {
  return count + " " + unit + (count === 1 ? "" : "s");
}

function swipeRow(start, end, label, sec, tone, glyph) {
  return '<div class="swipe-row" data-tone="' + tone + '">' + icon(glyph) +
    '<div><strong class="mono">' + fmtClock(start) + " → " + end +
    '</strong><small>' + label + '</small></div><strong class="mono">' + sec + '</strong></div>';
}

function renderTimeline(r, live) {
  const rows = [];
  let previousOut;
  for (const segment of r.segments) {
    if (previousOut && segment.in > previousOut) {
      rows.push(swipeRow(previousOut, fmtClock(segment.in), "Break taken",
        fmtDuration((segment.in - previousOut) / 1000), "break", "clock"));
    }
    rows.push(swipeRow(segment.in, segment.open ? live ? "Now" : "—" : fmtClock(segment.out),
      segment.open ? live ? "Active session" : "Open swipe" : "Work session",
      segment.open && !live ? "—" : fmtDuration(segment.sec), segment.open ? "working" : "off", "clock"));
    previousOut = segment.out;
  }
  if (live && r.lastIsOut && !r.canLeave && !r.completed && r.lastSwipe) {
    rows.push(swipeRow(r.lastSwipe, "Now", "Break in progress",
      fmtDuration((Date.now() - r.lastSwipe.getTime()) / 1000), "break", "clock"));
  }
  setVisible("swipes", rows.length > 0);
  text("swipeSummary", countLabel(r.segments.length, "session") + " · " +
    countLabel(rows.length - r.segments.length, "break"));
  $("timeline").innerHTML = rows.join("");
}

function renderDay() {
  if (!dailyData || !computeAttendance(dailyData, 1).hasData) return;
  const live = selectedDay === todayStr() && !dailyStale;
  const r = attendance(dailyData, selectedDay);
  setVisible("state", false);
  setVisible("dailyContent", true);
  renderMetrics(r, selectedDay === todayStr());
  renderTimeline(r, selectedDay === todayStr());
  if (live) {
    applyBadge(r, settings.badgeEnabled);
    maybeNotifyLeave(r);
    maybeNotifyHeadsUp(r, headsUp());
  }
}

function updateDayNav() {
  const current = selectedDay === todayStr();
  text("dateLabel", fullDate(dateFromKey(selectedDay)));
  $("dateLabel").dateTime = selectedDay;
  setVisible("todayBadge", current);
  setVisible("jumpToday", !current);
  $("nextDay").disabled = current;
}

function setDayData(data) {
  dailyData = data;
  if (selectedDay === todayStr()) liveData = computeAttendance(data, 1).hasData ? data : undefined;
  updateBadgePreview();
  setVisible("notice", false);
  if (computeAttendance(data, 1).hasData) renderDay();
  else showDayState("No swipes recorded", selectedDay === todayStr()
    ? "Use the day arrows to check past attendance."
    : "No attendance swipes are available for this date.");
}

async function loadDay() {
  updateDayNav();
  if (!linked()) return showSetup();
  const id = ++dailyRequest;
  const key = selectedDay;
  if (loadedDay !== key) {
    dailyData = undefined;
    showDayState("Loading attendance…", "", { busy: true });
  }
  loadedDay = key;
  const cached = (await loadCache().catch(() => ({})))[key];
  if (id !== dailyRequest) return;
  dailyStale = !!cached;
  if (cached) setDayData(cached.data);
  else if (!dailyData) showDayState("Loading attendance…", "", { busy: true });
  try {
    const data = await fetchSwipes(settings.subdomain, settings.empId, key);
    if (id !== dailyRequest) return;
    dailyStale = false;
    dailySyncAt = Date.now();
    paintSync();
    setDayData(data);
    await saveCache(key, data).catch(() => {});
    if (id === dailyRequest && key === todayStr()) {
      maybeNotifyBreak(attendance(data, key));
      if (!liveData) applyBadge(attendance(data, key), settings.badgeEnabled);
    }
  } catch (error) {
    if (id !== dailyRequest) return;
    const expired = error.code === 401;
    const auto = expired ? await getAutoLoginSettings().catch(() => null) : null;
    if (id !== dailyRequest) return;
    const retrying = auto && auto.enabled && auto.failCount < 3;
    if (retrying) requestAutoLogin(settings.subdomain, "popup-401").catch(() => {});
    const title = expired ? "greytHR session expired" : "Couldn’t refresh attendance";
    const message = expired
      ? retrying ? "Signing you back in automatically." : "Sign in to resume attendance updates."
      : "Check your connection, then refresh.";
    const action = expired && !retrying;
    if (cached) showNotice(title, message + " Last synced " + fmtAge(cached.at) + ".", expired, action);
    else showDayState(title, message, { error: true, action: action ? "Sign in to greytHR" : null });
  }
}

function changeDay(delta) {
  const day = dateFromKey(selectedDay);
  day.setDate(day.getDate() + delta);
  if (todayStr(day) > todayStr()) return;
  selectedDay = todayStr(day);
  loadDay();
}

const calendarStatuses = {
  P: ["present", "P", "Present"],
  A: ["absent", "A", "Absent"],
  H: ["holiday", "H", "Holiday"],
  O: ["off", "–", "Week off"],
};

function calendarStatus(info = {}) {
  const status = info.session1hLabel || info.session2hLabel || info.dayType?.code;
  return calendarStatuses[status] || ["", "", ""];
}

function monthSummary(insights) {
  if (!insights) return "";
  const status = insights.monthlyStatusInfo;
  const values = [
    ["Present", status ? Math.round(status.P || 0) : "—"],
    ["Absent", status ? Math.round(status.A || 0) : "—"],
    ["Late-ins", Number.isFinite(Number(insights.lateInDays)) && insights.lateInDays != null ? Number(insights.lateInDays) : "—"],
    ["Avg in", clockFromSeconds(insights.avgInTime)],
    ["Avg out", clockFromSeconds(insights.avgOutTime)],
    ["Avg work", insights.avgActualWorkHours == null ? "—" : fmtDuration(insights.avgActualWorkHours)],
  ];
  return '<section class="summary-grid" aria-label="Monthly summary">' + values.map(([label, value]) =>
    '<div class="card tile"><span>' + label + '</span><strong class="mono">' + value + '</strong></div>'
  ).join("") + "</section>";
}

function renderMonth(calendar, insights) {
  const key = monthStartStr(month).slice(0, 7);
  const today = todayStr();
  const weekdays = ["M", "T", "W", "T", "F", "S", "S"].map((d) => "<span>" + d + "</span>").join("");
  const cells = calendar.entries.filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry.date));
  const startOffset = cells.length ? (dateFromKey(cells[0].date).getDay() + 6) % 7 : 0;
  const days = cells.map((entry) => {
    const [status, mark, label] = calendarStatus(entry.info);
    const day = Number(entry.date.slice(8, 10));
    const date = entry.date;
    const outside = date.slice(0, 7) !== key ? " outside" : "";
    return '<button type="button" class="day ' + status + outside + '" data-date="' + date +
      '" aria-pressed="' + (date === selectedMonthDay) + '" aria-label="' + date +
      (label ? ", " + label : "") + '"' + (date === today ? ' aria-current="date"' : "") +
      (date > today ? " disabled" : "") + '>' + day + (mark ? '<i aria-hidden="true">' + mark + '</i>' : "") + '</button>';
  }).join("");
  const legend = Object.values(calendarStatuses).map(([className, mark, label]) =>
    '<span><b class="' + className + '">' + mark + '</b> ' + label + '</span>'
  ).join("");
  $("monthPanel").innerHTML = '<section class="card calendar" aria-label="Attendance calendar">' +
    '<div class="weekdays" aria-hidden="true">' + weekdays + '</div><div class="calendar-days">' +
    '<span aria-hidden="true"></span>'.repeat(startOffset) +
    days + '</div><div class="legend">' + legend + '</div></section>' +
    '<section class="card row month-day"><div><h2 id="previewDate"></h2><p id="previewDetail" class="subtle" role="status"></p></div>' +
    '<button id="viewDay" type="button" class="text-button">View day →</button></section>' + monthSummary(insights);
  $("viewDay").addEventListener("click", () => {
    selectedDay = selectedMonthDay;
    setView("today");
    $("todayTab").focus({ preventScroll: true });
  });
  $("monthPanel").querySelectorAll(".day:not(:disabled)").forEach((button) =>
    button.addEventListener("click", () => selectMonthDay(button.dataset.date))
  );
  selectMonthDay(selectedMonthDay);
}

async function selectMonthDay(key) {
  const id = ++previewRequest;
  selectedMonthDay = key;
  $("monthPanel").querySelectorAll(".day[aria-pressed]").forEach((day) => {
    day.setAttribute("aria-pressed", String(day.dataset.date === key));
  });
  text("previewDate", fullDate(dateFromKey(key)) + (key === todayStr() ? " · Today" : ""));
  text("previewDetail", "Loading day…");
  function paint(data) {
    const r = attendance(data, key);
    text("previewDetail", r.hasData ? "In " + fmtClock(r.firstIn) + " · Worked " + fmtDuration(r.workedSec) : "No swipes recorded");
  }
  const cached = (await loadCache())[key];
  if (id !== previewRequest) return;
  if (cached) paint(cached.data);
  try {
    const data = await fetchSwipes(settings.subdomain, settings.empId, key);
    if (id === previewRequest) paint(data);
  } catch {
    if (id === previewRequest && !cached) text("previewDetail", "Day details unavailable");
  }
}

async function loadMonth() {
  const id = ++monthRequest;
  ++previewRequest;
  const date = month;
  const key = monthStartStr(date);
  loadedMonth = key;
  text("monthLabel", date.toLocaleDateString([], { month: "long", year: "numeric" }));
  const panel = $("monthPanel");
  $("nextMonth").disabled = monthStartStr(date) === monthStartStr(new Date());
  panel.innerHTML = '<div class="card state" role="status">Loading month…</div>';
  try {
    const [data, insights] = await Promise.all([
      fetchCalendar(settings.subdomain, settings.empId, date.getFullYear(), date.getMonth() + 1),
      fetchInsights(settings.subdomain, settings.empId, key).catch(() => null),
    ]);
    if (id !== monthRequest) return;
    if (!data.calendar?.entries?.length) {
      panel.innerHTML = '<div class="card state">No attendance calendar for this month.</div>';
      return;
    }
    renderMonth(data.calendar, insights);
  } catch (error) {
    if (id !== monthRequest) return;
    panel.innerHTML = '<div class="card state error"><h2>Couldn’t load month</h2></div>';
    const state = panel.firstElementChild;
    if (error.code === 401) state.append(portalAction("Sign in to greytHR", true));
    else {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "secondary";
      retry.textContent = "Retry";
      retry.addEventListener("click", loadMonth);
      state.append(retry);
    }
  }
}

function changeMonth(delta) {
  month = new Date(month.getFullYear(), month.getMonth() + delta, 1);
  selectedMonthDay = monthStartStr(month) === monthStartStr(new Date()) ? todayStr() : todayStr(month);
  loadMonth();
}

function setView(view) {
  if (!linked()) view = "today";
  const changed = currentView !== view;
  currentView = view;
  for (const name of views) {
    $(name + "Tab").setAttribute("aria-pressed", String(name === view));
    setVisible(name + "View", name === view);
  }
  $("navigation").style.setProperty("--tab-index", views.indexOf(view));
  if (changed) $("viewScroller").scrollTop = 0;
  if (view === "today") {
    if (!linked() || loadedDay !== selectedDay) loadDay();
    else renderDay();
  }
  if (view === "month" && loadedMonth !== monthStartStr(month)) loadMonth();
  if (view === "settings") fitSettingsFrame($("settingsFrame").contentDocument?.querySelector(".settings-shell"));
}

function fitSettingsFrame(shell) {
  if (shell?.offsetHeight) $("settingsFrame").style.height = shell.offsetHeight + "px";
}

function validTenant(value) {
  return /^[a-z\d][a-z\d-]{0,62}$/i.test(value);
}

function showSetup() {
  if ($("setupForm")) return;
  setVisible("dateNav", false);
  setVisible("notice", false);
  setVisible("dailyContent", false);
  $("state").className = "setup";
  $("state").setAttribute("aria-live", "off");
  $("state").removeAttribute("aria-busy");
  $("state").replaceChildren($("setupTemplate").content.cloneNode(true));
  setVisible("state", true);
  $("setupTenant").value = settings.subdomain || defaultTenant;
  $("setupForm").addEventListener("submit", connect);
}

async function connect(event) {
  event.preventDefault();
  const tenant = $("setupTenant").value.trim().toLowerCase();
  if (!validTenant(tenant)) {
    $("setupTenant").reportValidity();
    return;
  }
  const user = $("setupUser").value.trim();
  const pass = $("setupPass").value;
  if (event.submitter === $("setupManual") || (!user && !pass)) {
    await chrome.storage.local.set({ subdomain: tenant });
    openPortal(tenant);
    return;
  }
  if (!user || !pass) {
    text("setupHint", "Enter both your login and password, or sign in manually.");
    (!user ? $("setupUser") : $("setupPass")).focus();
    return;
  }
  $("setupConnect").disabled = true;
  text("setupConnect", "Connecting…");
  text("setupHint", "Signing you in… this popup updates when your account is linked.");
  await chrome.storage.local.set({ subdomain: tenant, gtUser: user, gtPass: pass, autoLogin: true, autoLoginFailCount: 0 });
  await chrome.storage.local.remove("autoLoginLastAttempt");
  try {
    await chrome.runtime.sendMessage({ type: "GT_START_AUTOLOGIN", subdomain: tenant });
  } catch {
    chrome.tabs.create({ url: "https://" + tenant + ".greythr.com/", active: false });
  }
}

function openPortal(tenant = settings.subdomain) {
  const host = validTenant(tenant || "") ? tenant : defaultTenant;
  return chrome.tabs.create({ url: "https://" + host + ".greythr.com/v3/portal/ess/attendance/attendance-info" });
}

$("prevDay").addEventListener("click", () => changeDay(-1));
$("nextDay").addEventListener("click", () => changeDay(1));
$("jumpToday").addEventListener("click", () => {
  if (selectedDay !== todayStr()) {
    selectedDay = todayStr();
    loadDay();
    $("dateLabel").focus({ preventScroll: true });
  }
});
$("prevMonth").addEventListener("click", () => changeMonth(-1));
$("nextMonth").addEventListener("click", () => changeMonth(1));
$("todayTab").addEventListener("click", () => {
  selectedDay = todayStr();
  setView("today");
});
$("monthTab").addEventListener("click", () => {
  if (!loadedMonth) {
    month = dateFromKey(monthStartStr(dateFromKey(selectedDay)));
    selectedMonthDay = selectedDay;
  }
  setView("month");
});
$("settingsTab").addEventListener("click", () => setView("settings"));
$("refresh").addEventListener("click", () => {
  if (currentView === "month") loadMonth();
  else loadDay();
});
$("openPortal").addEventListener("click", (event) => {
  event.preventDefault();
  openPortal();
});
$("metricButton").addEventListener("click", () => {
  const modes = selectedDay === todayStr() ? liveModes : pastModes;
  const current = modes.includes(centerKey) ? modes.indexOf(centerKey) : 0;
  centerKey = modes[(current + 1) % modes.length];
  chrome.storage.local.set({ centerKey });
  renderDay();
});
$("settingsFrame").addEventListener("load", () => {
  settingsObserver?.disconnect();
  const shell = $("settingsFrame").contentDocument?.querySelector(".settings-shell");
  if (shell) {
    fitSettingsFrame(shell);
    settingsObserver = new ResizeObserver(() => fitSettingsFrame(shell));
    settingsObserver.observe(shell);
  }
});

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  applyTheme(settings.theme, settings.accent, settings.colors);
});

const settingKeys = [
  "theme", "accent", "colors", "subdomain", "empId", "requiredMinutes", "leaveMinutes",
  "headsUpMinutes", "notificationsEnabled", "badgeEnabled", "centerKey", "lastBgRunAt", "lastBgStatus",
];

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const wasLinked = linked();
  for (const key of settingKeys) {
    if (changes[key]) settings[key] = changes[key].newValue;
  }
  if (changes.autoLoginFailCount && $("setupConnect") &&
      changes.autoLoginFailCount.newValue > (changes.autoLoginFailCount.oldValue || 0)) {
    $("setupConnect").disabled = false;
    text("setupConnect", "Connect & start tracking");
    text("setupHint", "Sign-in failed. Check your login and password, then try again.");
  }
  if (!wasLinked && linked()) {
    $("state").setAttribute("aria-live", "polite");
    paintShell();
    return setView("today");
  }
  if (wasLinked && (changes.subdomain || changes.empId)) {
    ++dailyRequest;
    ++monthRequest;
    ++previewRequest;
    loadedDay = undefined;
    loadedMonth = undefined;
    dailyData = undefined;
    liveData = undefined;
    dailySyncAt = undefined;
    paintShell();
    if (!linked() || currentView === "today") return setView("today");
    if (currentView === "month") return loadMonth();
    return;
  }
  if (settingKeys.some((key) => changes[key])) paintShell();
  const newCache = changes.cache?.newValue;
  const cachedToday = newCache?.[todayStr()];
  if (cachedToday && cachedToday.at !== changes.cache.oldValue?.[todayStr()]?.at) {
    liveData = computeAttendance(cachedToday.data, 1).hasData ? cachedToday.data : undefined;
    dailySyncAt = cachedToday.at;
  }
  const cached = newCache?.[selectedDay];
  if (cached && cached.at !== changes.cache.oldValue?.[selectedDay]?.at && linked()) {
    dailyStale = false;
    setDayData(cached.data);
  }
});

async function init() {
  settings = await get(settingKeys);
  centerKey = settings.centerKey || centerKey;
  const cache = await loadCache();
  const cachedToday = cache[todayStr()];
  if (cachedToday && computeAttendance(cachedToday.data, 1).hasData) liveData = cachedToday.data;
  paintShell();
  setView("today");
  setInterval(() => {
    updateBadgePreview();
    paintSync();
    if (currentView === "today" && selectedDay === todayStr()) renderDay();
  }, 1000);
}

init();
