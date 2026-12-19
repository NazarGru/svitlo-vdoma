// Світло вдома: віджет графіка погодинних відключень Тернопільобленерго для Scriptable (iPhone).
// Дані беруться з того ж сервера, що й сайт poweron.toe.com.ua (неофіційний доступ).
// Натисни на віджет, щоб оновити графік або змінити адресу.
// icon-color: yellow; icon-glyph: bolt;

// ---------- налаштування ----------
const DEFAULT = { cityName: "Шумськ", streetName: "Котляревського", house: "5-А" };
// Звідки скрипт сам оновлюється (раз на кілька годин). Нова версія = інший VERSION у файлі на GitHub.
const UPDATE_URL = "https://raw.githubusercontent.com/NazarGru/svitlo-vdoma/main/Svitlo-vdoma.js";
const VERSION = "2026-12-19.5";
const SHORT_V = "в." + VERSION.split(".").pop();
const REFRESH_MINUTES = 15;
const WARN_MINUTES = 15; // за скільки хвилин попереджати про вимкнення

const API = "https://api-poweron.toe.com.ua/api";
const SITE = "https://poweron.toe.com.ua";
const TZ = "Europe/Kyiv";
const C = {
  bg: new Color("#14142B"), ink: Color.white(), gray: new Color("#FFFFFF", 0.72), muted: new Color("#FFFFFF", 0.55),
  sun: new Color("#F5C400"), sunSoft: new Color("#F5C400", 0.5), track: new Color("#F5C400", 0.22), dot: Color.white(),
};
const STATE = ["Світло є", "Світла немає", "Перемикання"];

// ---------- файли ----------
const fm = FileManager.local();
const DIR = fm.joinPath(fm.documentsDirectory(), "svitlo-vdoma");
if (!fm.fileExists(DIR)) fm.createDirectory(DIR, true);
const CFG = fm.joinPath(DIR, "address.json"), CACHE = fm.joinPath(DIR, "cache.json"), NOTIF = fm.joinPath(DIR, "notifications-off");
const readJSON = p => { try { return fm.fileExists(p) ? JSON.parse(fm.readString(p)) : null; } catch (e) { return null; } };
const writeJSON = (p, v) => fm.writeString(p, JSON.stringify(v));

// ---------- API ----------
async function api(path, headers = {}) {
  const r = new Request(API + path);
  r.timeoutInterval = 20;
  r.headers = Object.assign({ Accept: "application/ld+json, application/json", Origin: SITE, Referer: SITE + "/" }, headers);
  const j = await r.loadJSON();
  const code = r.response && r.response.statusCode;
  if (code && code >= 400) throw new Error("HTTP " + code);
  return j;
}
const members = j => (Array.isArray(j) ? j : j && Array.isArray(j["hydra:member"]) ? j["hydra:member"] : []);
const norm = s => String(s == null ? "" : s).toLowerCase().replace(/[\s.\-'’]/g, "")
  .replace(/a/g, "а").replace(/e/g, "е").replace(/i/g, "і").replace(/o/g, "о").replace(/c/g, "с").replace(/p/g, "р").replace(/x/g, "х");
const getCities = q => api(`/pw_cities?pagination=false&name=${encodeURIComponent(q)}`).then(members);
const getStreets = id => api(`/pw_streets?pagination=false&city.id=${id}`).then(members);
const getBuildings = (c, s) => api(`/pw-accounts/building-names?cityId=${c}&streetId=${s}`).then(j => (j && Array.isArray(j.buildingNames) ? j.buildingNames : []));
const notInSchedule = v => !v || /не входить/i.test(String(v));
async function groupOf(cityId, streetId, b) {
  if (notInSchedule(b.chergGpv)) return null;
  let groups = [];
  try {
    const j = await api(`/pw-accounts/building-groups?cityId=${cityId}&streetId=${streetId}&buildingNames=${encodeURIComponent(b.buildingName)}`);
    groups = (j && j.buildingGroups) || [];
  } catch (e) { groups = []; }
  const main = String(b.chergGpv);
  const hit = groups.find(g => String(g.chergGpv) === main || String(g.chergGpv).startsWith(main + "."));
  return hit ? String(hit.chergGpv) : main;
}
async function resolveDefault() {
  const cities = await getCities(DEFAULT.cityName);
  const city = cities.find(c => norm(c.name) === norm(DEFAULT.cityName)) || cities[0];
  if (!city) throw new Error("Не знайдено населений пункт " + DEFAULT.cityName);
  const street = (await getStreets(city.id)).find(s => norm(s.name).replace(/^вул/, "") === norm(DEFAULT.streetName));
  if (!street) throw new Error("Не знайдено вулицю " + DEFAULT.streetName);
  const b = (await getBuildings(city.id, street.id)).find(x => norm(x.buildingName) === norm(DEFAULT.house));
  if (!b) throw new Error("Не знайдено будинок " + DEFAULT.house);
  return { cityId: city.id, cityName: city.name, streetId: street.id, streetName: street.name, house: b.buildingName, group: await groupOf(city.id, street.id, b) };
}
async function getAddress() {
  let a = readJSON(CFG);
  if (!a || !a.cityId || !a.group) { a = await resolveDefault(); writeJSON(CFG, a); }
  return a;
}
const addrKey = a => `${a.cityId}/${a.streetId}/${a.house}/${a.group}`;

// ---------- дата за Києвом ----------
const ymd = d => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const shiftDay = (key, n) => { const [y, m, d] = key.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const minuteNow = d => { const p = {}; for (const x of new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(d)) p[x.type] = +x.value; return p.hour * 60 + p.minute; };
const hm = s => { s = s % 48; return String(Math.floor(s / 2)).padStart(2, "0") + ":" + (s % 2 ? "30" : "00"); };
const hours = n => (n % 2 ? (n - 1) / 2 + ",5 год" : n / 2 + " год");
const dur = n => (n === 1 ? "30 хв" : hours(n));

// ---------- графік ----------
async function fetchDays(a) {
  const today = ymd(new Date());
  const q = `/a_gpv_g?before=${encodeURIComponent(shiftDay(today, 1) + "T23:59:59+00:00")}&after=${encodeURIComponent(shiftDay(today, -1) + "T12:00:00+00:00")}`
    + `&group[]=${encodeURIComponent(a.group)}&time=${encodeURIComponent("" + a.cityId + a.streetId + a.house)}`;
  const key = Data.fromString(`${a.cityId}/${a.streetId}/${a.house}`).toBase64String();
  const list = members(await api(q, { "X-debug-key": key }));
  const best = {};
  for (const m of list) {
    const k = String((m && m.dateGraph) || "").slice(0, 10);
    if (k && (!best[k] || String(m.dateCreate) > String(best[k].dateCreate))) best[k] = m;
  }
  const days = {};
  for (const k in best) {
    const times = best[k].dataJson && best[k].dataJson[a.group] && best[k].dataJson[a.group].times;
    if (!times) continue;
    const s = new Array(48).fill("0");
    for (const [t, v] of Object.entries(times)) {
      const [h, m] = t.split(":").map(Number), i = h * 2 + (m >= 30 ? 1 : 0);
      if (i >= 0 && i < 48) s[i] = String(v) === "1" ? "1" : String(v) === "10" ? "2" : "0";
    }
    days[k] = s.join("");
  }
  return days;
}
async function loadData(a) {
  const cache = readJSON(CACHE);
  try {
    const days = await fetchDays(a);
    const data = { key: addrKey(a), at: Date.now(), days };
    if (cache && cache.key === data.key) data.changed = scheduleChanges(cache.days || {}, days);
    writeJSON(CACHE, data);
    return data;
  } catch (e) {
    if (cache && cache.key === addrKey(a)) return Object.assign({}, cache, { offline: true });
    return { key: addrKey(a), at: 0, days: {}, offline: true, error: String(e.message || e) };
  }
}
function view(data) {
  const now = new Date(), today = ymd(now), a = data.days[today], b = data.days[shiftDay(today, 1)];
  const seq = [...(a ? a.split("").map(Number) : new Array(48).fill(null)), ...(b ? b.split("").map(Number) : new Array(48).fill(null))];
  const i = Math.min(47, Math.floor(minuteNow(now) / 30)), code = seq[i];
  let j = i + 1; while (j < 96 && seq[j] === code) j++;
  const next = code == null || j >= 96 || seq[j] == null ? null : j;
  const events = [];
  for (let s = 0; s < 96; s++) {
    if (!seq[s]) continue;
    let e = s; while (e < 96 && seq[e]) e++;
    const offs = []; for (let k = s; k < e; k++) if (seq[k] === 1) offs.push(k);
    if (e > i) events.push({ s, e, offS: offs.length ? offs[0] : null, offE: offs.length ? offs[offs.length - 1] + 1 : null, off: offs.length, now: s <= i && i < e });
    s = e;
  }
  return { a, b, seq, i, code, next, events, minute: minuteNow(now) };
}
const when = j => (j >= 48 ? "завтра " : "") + hm(j);
function nextLine(v) {
  if (v.code == null) return "графіка на сьогодні немає";
  if (v.next == null) return "до кінця доби";
  const to = v.seq[v.next];
  return (to === 0 ? "увімкнення о " : to === 1 ? "вимкнення о " : v.code === 1 ? "можливе увімкнення о " : "можливе вимкнення о ") + when(v.next);
}
const stateText = v => (v.code == null ? "Без графіка" : STATE[v.code]);
const tomorrowLine = v => {
  if (!v.b) return "Завтра: графіка ще немає";
  const n = v.events.filter(x => x.e > 48).length;
  return "Завтра: " + (n ? n + (n < 5 ? " вимкнення" : " вимкнень") : "без вимкнень");
};

// ---------- сповіщення ----------
const notifOn = () => !fm.fileExists(NOTIF);
// Що змінилося в графіку на сьогодні й завтра (порівняння з попереднім завантаженням).
function scheduleChanges(oldDays, newDays) {
  const today = ymd(new Date()), tomorrow = shiftDay(today, 1), out = [];
  if (oldDays[today] && newDays[today] && oldDays[today] !== newDays[today]) out.push("today");
  if (!oldDays[tomorrow] && newDays[tomorrow]) out.push("tomorrow-new");
  else if (oldDays[tomorrow] && newDays[tomorrow] && oldDays[tomorrow] !== newDays[tomorrow]) out.push("tomorrow");
  return out;
}
function offRanges(str) {
  const r = []; if (!str) return r;
  for (let s = 0; s < 48; s++) { if (str[s] !== "1") continue; let e = s; while (e < 48 && str[e] === "1") e++; r.push(hm(s) + "–" + (e === 48 ? "24:00" : hm(e))); s = e; }
  return r;
}
async function notifyNow(title, body, id) {
  const n = new Notification(); n.title = title; n.body = body; n.threadIdentifier = "svitlo"; n.identifier = id; n.sound = "default";
  n.openURL = URLScheme.forRunningScript();
  await n.schedule();
}
// Ставить у систему сповіщення на найближчу добу за графіком. iOS покаже їх у потрібний час, навіть коли Scriptable закритий.
async function planNotifications(a, data) {
  const pending = await Notification.allPending();
  const old = pending.filter(n => String(n.identifier).startsWith("svitlo-plan-")).map(n => n.identifier);
  if (old.length) Notification.removePending(old);
  if (!notifOn() || data.offline) return;
  const today = ymd(new Date());
  if (data.changed && data.changed.length) {
    const t = data.days[today], tm = data.days[shiftDay(today, 1)];
    const lines = [];
    if (data.changed.includes("today")) lines.push("Сьогодні: " + (offRanges(t).join(", ") || "без вимкнень"));
    if (data.changed.includes("tomorrow-new") || data.changed.includes("tomorrow")) lines.push("Завтра: " + (offRanges(tm).join(", ") || "без вимкнень"));
    await notifyNow(data.changed.includes("tomorrow-new") && !data.changed.includes("today") ? "Опубліковано графік на завтра" : "Графік оновився", lines.join("\n") + "\nЧерга " + a.group, "svitlo-change-" + Date.now());
  }
  const v = view(data), now = Date.now(), base = now - v.minute * 60000 - new Date().getSeconds() * 1000;
  const at = j => new Date(base + j * 30 * 60000);
  let count = 0;
  for (let j = 1; j < 96 && count < 24; j++) {
    const from = v.seq[j - 1], to = v.seq[j];
    if (from == null || to == null || from === to) continue;
    const t = at(j), list = [];
    if (to === 1 && from === 0) list.push([new Date(t - WARN_MINUTES * 60000), "Через " + WARN_MINUTES + " хв вимкнення світла", "О " + hm(j) + " за графіком (черга " + a.group + ")"]);
    if (to === 2 && from === 0) list.push([new Date(t - WARN_MINUTES * 60000), "Через " + WARN_MINUTES + " хв можливе вимкнення", "З " + hm(j) + " перемикання, світло може зникнути"]);
    if (to === 1) list.push([t, "Світло вимкнули", "За графіком до " + hm(nextOf(v.seq, j))]);
    if (to === 0) list.push([t, "Світло увімкнули", "За графіком, черга " + a.group]);
    for (const [when2, title, body] of list) {
      if (when2.getTime() <= now + 30000) continue;
      const n = new Notification(); n.title = title; n.body = body; n.threadIdentifier = "svitlo"; n.sound = "default";
      n.identifier = "svitlo-plan-" + when2.getTime() + "-" + count; n.openURL = URLScheme.forRunningScript();
      n.setTriggerDate(when2); await n.schedule(); count++;
    }
  }
}
const nextOf = (seq, j) => { let k = j; while (k < 96 && seq[k] === seq[j]) k++; return k; };

// ---------- малюнок: кільце доби ----------
function dialImage(v, d, lw) {
  const ctx = new DrawContext();
  ctx.size = new Size(d, d); ctx.opaque = false; ctx.respectScreenScale = true;
  const cx = d / 2, cy = d / 2, r = d / 2 - lw / 2 - 2;
  const arc = (from, to, color, width) => {
    const p = new Path(), steps = Math.max(2, Math.ceil((to - from) / 2));
    for (let k = 0; k <= steps; k++) {
      const a = (from + (to - from) * k / steps) * Math.PI / 180, pt = new Point(cx + r * Math.cos(a), cy + r * Math.sin(a));
      if (k === 0) p.move(pt); else p.addLine(pt);
    }
    ctx.addPath(p); ctx.setStrokeColor(color); ctx.setLineWidth(width); ctx.strokePath();
  };
  arc(0, 360, C.track, lw);
  const day = v.seq.slice(0, 48);
  for (let s = 0; s < 48; s++) {
    if (day[s] == null || day[s] === 1) continue;
    let e = s; while (e < 48 && day[e] === day[s]) e++;
    arc(-90 + s * 7.5, -90 + e * 7.5, day[s] === 0 ? C.sun : C.sunSoft, day[s] === 0 ? lw : lw * 0.45);
    s = e - 1;
  }
  const a = (-90 + v.minute / 30 * 7.5) * Math.PI / 180, dot = lw + 4;
  ctx.setFillColor(C.dot);
  ctx.fillEllipse(new Rect(cx + r * Math.cos(a) - dot / 2, cy + r * Math.sin(a) - dot / 2, dot, dot));
  return ctx.getImage();
}
function addDial(parent, v, d, lw, labels) {
  const st = parent.addStack();
  st.size = new Size(d, d); st.layoutVertically(); st.centerAlignContent();
  st.backgroundImage = dialImage(v, d, lw);
  const row = (fn) => { const h = st.addStack(); h.addSpacer(); fn(h); h.addSpacer(); };
  st.addSpacer(labels ? lw + 2 : null);
  if (labels) { row(h => { const t = h.addText("0"); t.font = Font.systemFont(11); t.textColor = C.muted; }); st.addSpacer(); }
  row(h => {
    const sym = SFSymbol.named(v.code === 0 ? "bolt.fill" : "bolt.slash.fill");
    const img = h.addImage(sym.image); const s = Math.round(d * 0.22);
    img.imageSize = new Size(s, s); img.tintColor = v.code === 0 ? C.sun : C.ink;
  });
  if (labels) { st.addSpacer(); row(h => { const t = h.addText("12"); t.font = Font.systemFont(11); t.textColor = C.muted; }); }
  st.addSpacer(labels ? lw + 2 : null);
  return st;
}
// ---------- малюнок: таблиця годин (кожна клітинка = година з двох половинок по 30 хв) ----------
const CELL = { 0: C.sun, 1: new Color("#3A3A72"), 2: new Color("#8C7A2E"), null: new Color("#FFFFFF", 0.08) };
function tableImage(v, from, cols, rows, W, H, long) {
  const ctx = new DrawContext();
  ctx.size = new Size(W, H); ctx.opaque = false; ctx.respectScreenScale = true;
  const gap = cols > 6 ? 3 : 5, cw = (W - gap * (cols - 1)) / cols, ch = (H - gap * (rows - 1)) / rows, fs = long ? 12 : 10;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const hour = r * cols + c, x = c * (cw + gap), y = r * (ch + gap);
    const s1 = v.seq[from + hour * 2], s2 = v.seq[from + hour * 2 + 1];
    ctx.setFillColor(CELL[s1 == null ? "null" : s1]); ctx.fillRect(new Rect(x, y, cw / 2, ch));
    ctx.setFillColor(CELL[s2 == null ? "null" : s2]); ctx.fillRect(new Rect(x + cw / 2, y, cw / 2, ch));
    if (from === 0 && Math.floor(v.i / 2) === hour) {
      const p = new Path(); p.addRect(new Rect(x + (v.i % 2 ? cw / 2 : 0) + 1, y + 1, cw / 2 - 2, ch - 2));
      ctx.addPath(p); ctx.setStrokeColor(Color.white()); ctx.setLineWidth(2); ctx.strokePath();
    }
    const light = s1 === 0 && s2 === 0;
    ctx.setFont(Font.boldRoundedSystemFont(fs)); ctx.setTextAlignedCenter();
    ctx.setTextColor(light ? new Color("#14142B") : Color.white());
    ctx.drawTextInRect(long ? String(hour).padStart(2, "0") + ":00" : String(hour), new Rect(x, y + (ch - fs * 1.25) / 2, cw, fs * 1.4));
  }
  return ctx.getImage();
}
function addLegend(parent, size) {
  const row = parent.addStack(); row.centerAlignContent();
  const item = (color, label) => {
    const dot = row.addStack(); dot.size = new Size(size, size); dot.backgroundColor = color; dot.cornerRadius = 2;
    row.addSpacer(4); text(row, label, size + 1, "regular", C.gray); row.addSpacer(10);
  };
  item(C.sun, "є світло"); item(CELL[1], "немає"); item(CELL[2], "перемикання");
  row.addSpacer();
  return row;
}

// Плашка «оновлено 13:05»: коли віджет востаннє отримав графік. Без зв'язку стає помаранчевою.
function updatedLabel(data) {
  if (!data.at) return data.offline ? "немає зв'язку" : "";
  const d = new Date(data.at), sameDay = ymd(d) === ymd(new Date());
  const t = new Intl.DateTimeFormat("uk-UA", sameDay ? { timeZone: TZ, hour: "2-digit", minute: "2-digit" } : { timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(d);
  return (data.offline ? "дані з " : "оновлено ") + t;
}
function addBadge(parent, data, size = 11) {
  const label = updatedLabel(data); if (!label) return null;
  const b = parent.addStack(); b.centerAlignContent();
  b.backgroundColor = data.offline ? new Color("#FF9F0A", 0.22) : new Color("#FFFFFF", 0.10);
  b.cornerRadius = 6; b.setPadding(2, 6, 2, 6);
  text(b, label, size, "semibold", data.offline ? new Color("#FFB340") : C.gray);
  return b;
}
const text = (stack, s, size, weight, color, lines = 1) => {
  const t = stack.addText(String(s));
  t.font = weight === "bold" ? Font.boldRoundedSystemFont(size) : weight === "semibold" ? Font.semiboldRoundedSystemFont(size) : Font.regularRoundedSystemFont(size);
  t.textColor = color; t.lineLimit = lines; t.minimumScaleFactor = 0.7;
  return t;
};

// ---------- віджет ----------
function buildWidget(a, data) {
  const v = view(data), fam = config.widgetFamily || "medium", w = new ListWidget();
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MINUTES * 60000);
  w.url = URLScheme.forRunningScript();

  if (fam === "accessoryCircular") {
    w.addAccessoryWidgetBackground = true;
    const s = w.addStack(); s.layoutVertically(); s.centerAlignContent();
    const r1 = s.addStack(); r1.addSpacer(); const img = r1.addImage(SFSymbol.named(v.code === 0 ? "bolt.fill" : "bolt.slash.fill").image); img.imageSize = new Size(16, 16); r1.addSpacer();
    const r2 = s.addStack(); r2.addSpacer(); text(r2, v.next == null ? "—" : hm(v.next), 13, "semibold", Color.white()); r2.addSpacer();
    return w;
  }
  if (fam === "accessoryRectangular") {
    text(w, stateText(v), 15, "semibold", Color.white());
    text(w, nextLine(v), 14, "regular", Color.white());
    text(w, "Черга " + a.group, 14, "regular", new Color("#FFFFFF", 0.6));
    return w;
  }
  if (fam === "accessoryInline") {
    text(w, (v.code == null ? "Світло: графіка немає" : stateText(v) + (v.next == null ? "" : " до " + hm(v.next))), 13, "regular", Color.white());
    return w;
  }

  w.backgroundColor = C.bg;
  const stateColor = v.code === 0 ? C.sun : C.ink;

  if (fam === "small") {
    w.setPadding(14, 14, 14, 14);
    const top = w.addStack(); top.centerAlignContent();
    addDial(top, v, 58, 8, false);
    top.addSpacer();
    const right = top.addStack(); right.layoutVertically();
    const r1 = right.addStack(); r1.addSpacer(); text(r1, "до", 14, "regular", C.gray);
    const r2 = right.addStack(); r2.addSpacer(); text(r2, v.code == null ? "—" : v.next == null ? "24:00" : hm(v.next), 18, "bold", C.ink);
    w.addSpacer();
    text(w, stateText(v), 18, "bold", stateColor);
    w.addSpacer(4);
    addBadge(w, data, 11);
    return w;
  }

  // medium: стан угорі, таблиця 2 x 12 годин
  if (fam === "medium") {
    w.setPadding(12, 14, 10, 14);
    const top = w.addStack(); top.centerAlignContent();
    addDial(top, v, 40, 6, false);
    top.addSpacer(10);
    const col = top.addStack(); col.layoutVertically();
    text(col, stateText(v), 18, "bold", stateColor);
    text(col, data.offline ? "немає зв'язку з обленерго" : nextLine(v), 13, "semibold", C.ink);
    top.addSpacer();
    const side = top.addStack(); side.layoutVertically();
    const s1 = side.addStack(); s1.addSpacer(); text(s1, "черга " + a.group + " · " + SHORT_V, 12, "regular", C.muted);
    side.addSpacer(3);
    const s2 = side.addStack(); s2.addSpacer(); addBadge(s2, data, 10);
    w.addSpacer(8);
    const img = w.addImage(tableImage(v, 0, 12, 2, 310, 54, false)); img.imageSize = new Size(310, 54);
    w.addSpacer(6);
    addLegend(w, 9);
    return w;
  }

  // large і більші: кільце + стан, таблиця 4 x 6 годин з часом у клітинках
  w.setPadding(14, 14, 14, 16);
  const head = w.addStack(); head.centerAlignContent();
  addDial(head, v, 96, 11, true);
  head.addSpacer(14);
  const col = head.addStack(); col.layoutVertically();
  text(col, `${a.streetName} ${a.house} · черга ${a.group} · ${SHORT_V}`, 13, "regular", C.muted);
  col.addSpacer(4);
  text(col, stateText(v), stateText(v).length > 9 ? 22 : 28, "bold", stateColor);
  col.addSpacer(4);
  text(col, nextLine(v), 15, "semibold", C.ink);
  col.addSpacer(4);
  text(col, tomorrowLine(v), 12, "regular", C.muted);
  head.addSpacer();

  w.addSpacer(12);
  const title = w.addStack(); title.centerAlignContent(); text(title, "Сьогодні по годинах", 14, "semibold", C.ink); title.addSpacer(); addBadge(title, data, 11);
  w.addSpacer(6);
  const img = w.addImage(tableImage(v, 0, 6, 4, 316, 150, true)); img.imageSize = new Size(316, 150);
  w.addSpacer(8);
  addLegend(w, 10);
  if (fam === "extraLarge" && v.b) {
    w.addSpacer(12);
    const t2 = w.addStack(); text(t2, "Завтра по годинах", 14, "semibold", C.ink); t2.addSpacer();
    w.addSpacer(6);
    const img2 = w.addImage(tableImage(v, 48, 6, 4, 316, 150, true)); img2.imageSize = new Size(316, 150);
  }
  w.addSpacer();
  return w;
}

// ---------- зміна адреси (у застосунку) ----------
async function ask(title, message, placeholder, value = "") {
  const al = new Alert(); al.title = title; al.message = message;
  al.addTextField(placeholder, value); al.addAction("Далі"); al.addCancelAction("Скасувати");
  return (await al.present()) === -1 ? null : al.textFieldValue(0).trim();
}
async function pick(title, items, label) {
  if (!items.length) return null;
  const al = new Alert(); al.title = title;
  const shown = items.slice(0, 40);
  for (const x of shown) al.addAction(label(x));
  al.addCancelAction("Скасувати");
  const i = await al.presentSheet();
  return i === -1 ? null : shown[i];
}
async function info(title, message) { const al = new Alert(); al.title = title; al.message = message; al.addAction("OK"); await al.present(); }

async function changeAddress() {
  const q = await ask("Населений пункт", "Введи назву або її початок", "Напр. Шумськ");
  if (!q) return null;
  const cities = await getCities(q);
  if (!cities.length) { await info("Не знайдено", "Немає населеного пункту «" + q + "» у базі обленерго."); return null; }
  const city = await pick("Населений пункт", cities, c => c.name + (c.otg && c.otg.name ? " (" + c.otg.name + ")" : ""));
  if (!city) return null;
  const sq = await ask("Вулиця", "Введи частину назви вулиці", "Напр. Котляревського");
  if (sq == null) return null;
  const all = await getStreets(city.id);
  const streets = all.filter(s => norm(s.name).includes(norm(sq))).sort((x, y) => String(x.name).localeCompare(String(y.name), "uk"));
  if (!streets.length) { await info("Не знайдено", "Немає такої вулиці в цьому населеному пункті."); return null; }
  const street = await pick("Вулиця", streets, s => s.name);
  if (!street) return null;
  const hq = await ask("Будинок", "Введи номер будинку (можна лише цифри)", "Напр. 5");
  if (hq == null) return null;
  const blds = (await getBuildings(city.id, street.id)).filter(b => norm(b.buildingName).startsWith(norm(hq)))
    .sort((x, y) => String(x.buildingName).localeCompare(String(y.buildingName), "uk", { numeric: true }));
  if (!blds.length) { await info("Не знайдено", "Немає такого будинку на цій вулиці."); return null; }
  const b = await pick("Будинок", blds, x => "буд. " + x.buildingName + (notInSchedule(x.chergGpv) ? " — не входить у графік" : " — черга " + x.chergGpv));
  if (!b) return null;
  const group = await groupOf(city.id, street.id, b);
  if (!group) { await info("Без графіка", "Ця адреса не входить у погодинні відключення."); return null; }
  const a = { cityId: city.id, cityName: city.name, streetId: street.id, streetName: street.name, house: b.buildingName, group };
  writeJSON(CFG, a);
  if (fm.fileExists(CACHE)) fm.remove(CACHE);
  await info("Готово", `${a.cityName}, ${a.streetName} ${a.house}\nчерга ${a.group}`);
  return a;
}
const STAMP = fm.joinPath(DIR, "update-check.txt");
// Перевіряє GitHub і, якщо там інша версія, замінює цей скрипт. Повертає новий номер версії або null.
async function selfUpdate(force) {
  if (!UPDATE_URL) return null;
  const last = fm.fileExists(STAMP) ? Number(fm.readString(STAMP)) || 0 : 0;
  if (!force && Date.now() - last < 6 * 3600000) return null;
  fm.writeString(STAMP, String(Date.now()));
  const r = new Request(UPDATE_URL + "?t=" + Date.now()); r.timeoutInterval = 15;
  const code = await r.loadString();
  const m = code.match(/const VERSION = "([^"]+)"/);
  if (!r.response || r.response.statusCode >= 400 || !m || !code.includes("Світло вдома")) throw new Error("bad update");
  if (m[1] === VERSION) return null;
  const path = module.filename, store = path.includes("Mobile Documents") ? FileManager.iCloud() : FileManager.local();
  store.writeString(path, code);
  return m[1];
}
async function updateScript() {
  try {
    const v = await selfUpdate(true);
    await info(v ? "Оновлено" : "Вже найновіша", v ? "Встановлено версію " + v + ". Віджет підхопить її сам." : "У тебе версія " + VERSION + ".");
  } catch (e) { await info("Не вдалося", "Не вдалося завантажити нову версію з GitHub."); }
}

// ---------- запуск ----------
if (config.runsInWidget || config.runsInAccessoryWidget) {
  try { await selfUpdate(false); } catch (e) {}
  let w;
  try { const a = await getAddress(), data = await loadData(a); w = buildWidget(a, data); try { await planNotifications(a, data); } catch (e) {} }
  catch (e) { w = new ListWidget(); w.backgroundColor = C.bg; text(w, "Світло вдома", 15, "semibold", C.ink); text(w, "Немає зв'язку з обленерго", 13, "regular", C.muted, 2); w.refreshAfterDate = new Date(Date.now() + 15 * 60000); }
  Script.setWidget(w);
} else {
  let a;
  try { a = await getAddress(); } catch (e) { a = null; }
  const al = new Alert();
  al.title = "Світло вдома";
  al.message = a ? `${a.cityName}, ${a.streetName} ${a.house} · черга ${a.group}` : "Адресу ще не вибрано";
  const acts = [];
  if (a) { al.addAction("Показати графік"); acts.push("show"); }
  al.addAction("Змінити адресу"); acts.push("change");
  al.addAction("Повернути " + DEFAULT.cityName + ", " + DEFAULT.streetName + " " + DEFAULT.house); acts.push("reset");
  al.addAction(notifOn() ? "Сповіщення: увімкнені (вимкнути)" : "Сповіщення: вимкнені (увімкнути)"); acts.push("notif");
  if (UPDATE_URL) { al.addAction("Оновити скрипт (зараз " + VERSION + ")"); acts.push("update"); }
  al.addCancelAction("Закрити");
  const i = await al.presentSheet();
  const act = i === -1 ? null : acts[i];
  if (act === "change") a = await changeAddress() || a;
  if (act === "reset") { if (fm.fileExists(CFG)) fm.remove(CFG); if (fm.fileExists(CACHE)) fm.remove(CACHE); a = await getAddress(); }
  if (act === "update") await updateScript();
  if (act === "notif") {
    if (notifOn()) { fm.writeString(NOTIF, "1"); const p = (await Notification.allPending()).filter(n => String(n.identifier).startsWith("svitlo-")).map(n => n.identifier); if (p.length) Notification.removePending(p); await info("Сповіщення вимкнені", "Більше не надсилатиму сповіщень про світло."); }
    else { fm.remove(NOTIF); if (a) await planNotifications(a, await loadData(a)); await info("Сповіщення увімкнені", "Попереджатиму за " + WARN_MINUTES + " хв до вимкнення, повідомлятиму про вимкнення, увімкнення і зміни графіка."); }
  }
  if (a && (act === "show" || act === "change" || act === "reset")) {
    const data = await loadData(a);
    try { await planNotifications(a, data); } catch (e) {}
    const w = buildWidget(a, data);
    await w.presentLarge();
  }
}
Script.complete();
