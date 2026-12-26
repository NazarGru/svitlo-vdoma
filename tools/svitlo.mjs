// Світло вдома: серверна перевірка графіків Тернопільобленерго для всіх черг населеного пункту і розсилка пуш-сповіщень.
// Запускається з GitHub Actions: `node tools/svitlo.mjs check` (за розкладом) або `subscribe` (з issue).
import fs from "node:fs";
import crypto from "node:crypto";

const API = "https://api-poweron.toe.com.ua/api";
const SITE = "https://poweron.toe.com.ua";
const TZ = "Europe/Kyiv";
const CONFIG = JSON.parse(fs.readFileSync("config.json", "utf8"));
const SCHEDULE_FILE = "docs/schedule.json";
const ADDR_FILE = "docs/addresses.json";
const SUBS_FILE = "subscriptions.json";
const ROLES_FILE = "docs/roles.json";
const STATS_FILE = "docs/stats.json";
const STATS_EVERY = 25 * 60e3; // статистика оновлюється раз на ~25 хв, щоб не робити коміт щоп'ять хвилин
let pushedOk = 0;
const ROLES = ["user", "premium", "admin", "super"]; // premium — користувач з платними сповіщеннями
const getsPush = s => s.role === "premium" || s.role === "admin" || s.role === "super";
const todayKyiv = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date());
// Преміум з терміном: після premiumUntil (останній оплачений день) — як звичайний користувач.
const effRole = u => (u.role ?? "user") === "premium" && u.premiumUntil && u.premiumUntil < todayKyiv() ? "expired" : u.role ?? "user";
// Короткий ідентифікатор пристрою: сторінка рахує такий самий зі своєї підписки.
const sid = endpoint => crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 12);
const isOwner = () => !!process.env.ISSUE_AUTHOR && process.env.ISSUE_AUTHOR === process.env.OWNER;
// Публічний список ролей для сторінки й адмінки: без адрес підписок і ключів.
function publishRoles(subs) {
  const users = subs.map(s => ({ id: sid(s.endpoint), name: s.name ?? "", role: s.role, address: s.address ?? "", group: s.group ?? "", added: s.added ?? "", kind: s.endpoint.includes("apple.com") ? "iPhone" : "Android" }));
  const prev = readJSON(ROLES_FILE, null);
  if (prev && JSON.stringify(prev.users) === JSON.stringify(users)) return;
  writeJSON(ROLES_FILE, { updated: new Date().toISOString(), users });
}
const loadSubs = () => readJSON(SUBS_FILE, []).map(s => ({ ...s, role: s.role ?? "admin" })); // старі підписки — адміни
const hello = sub => ({ title: "Сповіщення увімкнено ✅", body: `${sub.address} · черга ${lbl(sub.group)}. Напишу, щойно графік зміниться, і попереджу перед вимкненням.`, tag: "svitlo-hello" });
const ADDR_MAX_AGE = 7 * 864e5; // список адрес оновлюється раз на тиждень
const WARN = 15;                // за скільки хвилин попереджати
const WINDOW = 20;              // запуски йдуть раз на ~5 хв з затримками, тому вікно трохи ширше

const readJSON = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
const writeJSON = (p, v, pretty = true) => fs.writeFileSync(p, JSON.stringify(v, null, pretty ? 2 : 0) + "\n");

// ---------- API обленерго ----------
async function api(path, headers = {}) {
  const r = await fetch(API + path, { headers: { Accept: "application/ld+json, application/json", Origin: SITE, Referer: SITE + "/", "User-Agent": "Mozilla/5.0 (svitlo-vdoma)", ...headers } });
  if (!r.ok) throw new Error(`HTTP ${r.status} для ${path.split("?")[0]}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
const members = j => (Array.isArray(j) ? j : Array.isArray(j?.["hydra:member"]) ? j["hydra:member"] : []);
const norm = s => String(s ?? "").toLowerCase().replace(/[\s.\-'’]/g, "")
  .replace(/a/g, "а").replace(/e/g, "е").replace(/i/g, "і").replace(/o/g, "о").replace(/c/g, "с").replace(/p/g, "р").replace(/x/g, "х");
const validGroup = g => /^\d+\.\d+$/.test(String(g ?? ""));

// Список вулиць і будинків з чергами. houses: [назва, черга або null].
async function refreshAddresses(force) {
  const old = readJSON(ADDR_FILE, null);
  if (!force && old && Date.now() - Date.parse(old.updated) < ADDR_MAX_AGE) return old;
  const cities = members(await api(`/pw_cities?pagination=false&name=${encodeURIComponent(CONFIG.address.city)}`));
  const city = cities.find(x => norm(x.name) === norm(CONFIG.address.city)) ?? cities[0];
  if (!city) throw new Error("Не знайдено населений пункт " + CONFIG.address.city);
  const streets = [];
  for (const st of members(await api(`/pw_streets?pagination=false&city.id=${city.id}`))) {
    const list = (await api(`/pw-accounts/building-names?cityId=${city.id}&streetId=${st.id}`))?.buildingNames ?? [];
    const houses = list.map(b => [String(b.buildingName), validGroup(b.chergGpv) ? String(b.chergGpv) : null])
      .sort((x, y) => x[0].localeCompare(y[0], "uk", { numeric: true }));
    if (houses.length) streets.push({ id: st.id, name: st.name, houses });
  }
  streets.sort((x, y) => x.name.replace(/^\S+\.\s*/, "").localeCompare(y.name.replace(/^\S+\.\s*/, ""), "uk"));
  const data = { updated: new Date().toISOString(), cityId: city.id, city: city.name, streets };
  writeJSON(ADDR_FILE, data, false);
  console.log("Список адрес оновлено:", streets.length, "вулиць");
  return data;
}
// Для кожної черги одна адреса, через яку обленерго віддає її графік. Спершу адреса з налаштувань.
function representatives(addr) {
  const reps = {};
  const def = addr.streets.find(s => norm(s.name).replace(/^вул/, "") === norm(CONFIG.address.street))?.houses.find(h => norm(h[0]) === norm(CONFIG.address.house));
  const defSt = addr.streets.find(s => norm(s.name).replace(/^вул/, "") === norm(CONFIG.address.street));
  if (def?.[1]) reps[def[1]] = { streetId: defSt.id, house: def[0] };
  for (const s of addr.streets) for (const [house, g] of s.houses) if (g && !reps[g]) reps[g] = { streetId: s.id, house };
  return reps;
}
function findHouse(addr, streetId, house) {
  const s = addr.streets.find(x => String(x.id) === String(streetId));
  const h = s?.houses.find(x => x[0] === house);
  return s && h ? { street: s.name, house: h[0], group: h[1] } : null;
}

const ymd = d => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const shiftDay = (key, n) => { const [y, m, d] = key.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const hm = s => String(Math.floor(s / 2)).padStart(2, "0") + ":" + (s % 2 ? "30" : "00");
const minuteNow = () => { const p = {}; for (const x of new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date())) p[x.type] = +x.value; return p.hour * 60 + p.minute; };

async function fetchDays(cityId, rep, group, today) {
  const q = `/a_gpv_g?before=${encodeURIComponent(shiftDay(today, 1) + "T23:59:59+00:00")}&after=${encodeURIComponent(shiftDay(today, -1) + "T12:00:00+00:00")}`
    + `&group[]=${encodeURIComponent(group)}&time=${encodeURIComponent("" + cityId + rep.streetId + rep.house)}`;
  const key = Buffer.from(`${cityId}/${rep.streetId}/${rep.house}`).toString("base64");
  const list = members(await api(q, { "X-debug-key": key }));
  const best = {};
  for (const m of list) { const k = String(m?.dateGraph ?? "").slice(0, 10); if (k && (!best[k] || String(m.dateCreate) > String(best[k].dateCreate))) best[k] = m; }
  const days = {};
  for (const k of [today, shiftDay(today, 1)]) {
    const times = best[k]?.dataJson?.[group]?.times;
    if (!times) continue;
    days["@" + k] = String(best[k].dateCreate ?? "") + "#" + String(best[k].id ?? "").padStart(9, "0"); // версія запису обленерго
    const s = Array(48).fill("0");
    for (const [t, v] of Object.entries(times)) { const [h, m] = t.split(":").map(Number), i = h * 2 + (m >= 30 ? 1 : 0); if (i >= 0 && i < 48) s[i] = String(v) === "1" ? "1" : String(v) === "10" ? "2" : "0"; }
    days[k] = s.join("");
  }
  return days;
}
// ---------- Львів (Львівобленерго) ----------
// Графік на сьогодні й завтра лежить текстом: «Група 6.1. Електроенергії немає з 17:00 до 20:00.»
// Черги Львова зберігаємо з префіксом "lviv-", щоб не плутати з чергами Шумська.
const LVIV_URL = "https://api.loe.lviv.ua/api/menus?page=1&type=photo-grafic";
const LVIV_GROUPS = ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"].map(g => "lviv-" + g);
const isLviv = g => String(g ?? "").startsWith("lviv-");
const lbl = g => isLviv(g) ? String(g).slice(5) + " (Львів)" : String(g);
async function fetchLviv(today) {
  const tomorrow = shiftDay(today, 1);
  let j = null;
  for (let attempt = 1; attempt <= 3 && !j; attempt++) {
    try {
      const r = await fetch(LVIV_URL + "&t=" + Date.now(), { headers: { Accept: "application/json", "User-Agent": "svitlo-vdoma" }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      j = await r.json();
    } catch (e) { if (attempt === 3) throw new Error("Львівобленерго: " + e.message); await new Promise(r => setTimeout(r, 2000)); }
  }
  const menu = Array.isArray(j) ? j[0] : (j["hydra:member"] ?? [])[0];
  const items = (menu?.menuItems ?? []).filter(i => i.name === "Today" || i.name === "Tomorrow");
  if (!menu?.menuItems) throw new Error("Львівобленерго: незнайомий формат відповіді");
  const out = Object.fromEntries(LVIV_GROUPS.map(g => [g, {}]));
  for (const it of items) {
    const text = String(it.rawHtml || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
    const dm = text.match(/на (\d{2})\.(\d{2})\.(\d{4})/);
    if (!dm) continue;
    const key = `${dm[3]}-${dm[2]}-${dm[1]}`;
    if (key !== today && key !== tomorrow) continue;
    for (const g of LVIV_GROUPS) {
      const name = g.slice(5).replace(".", "\\.");
      const m = text.match(new RegExp("Група " + name + "\\.(.*?)(?=Група \\d\\.\\d|$)"));
      if (!m) continue;
      const sArr = Array(48).fill("0");
      for (const [, h1, m1, h2, m2] of m[1].matchAll(/з (\d{1,2}):(\d{2}) до (\d{1,2}):(\d{2})/g)) {
        const a = +h1 * 2 + (+m1 >= 30 ? 1 : 0), b = +h2 * 2 + (+m2 >= 30 ? 1 : 0) || 48;
        for (let k = a; k < Math.min(b, 48); k++) sArr[k] = "1";
      }
      out[g][key] = sArr.join("");
    }
  }
  // Немає графіка на сьогодні — у Львові сьогодні погодинних вимкнень немає.
  for (const g of LVIV_GROUPS) if (!out[g][today]) out[g][today] = "0".repeat(48);
  return out;
}
function offRanges(str) {
  const r = []; if (!str) return r;
  for (let s = 0; s < 48; s++) { if (str[s] !== "1") continue; let e = s; while (e < 48 && str[e] === "1") e++; r.push(hm(s) + "–" + (e === 48 ? "24:00" : hm(e))); s = e; }
  return r;
}

// ---------- пуші ----------
let webpush = null;
async function pushTo(subs, payload) {
  if (!subs.length) return [];
  if (!process.env.VAPID_PRIVATE_KEY) { console.log("Немає секрету VAPID_PRIVATE_KEY, пуші пропущено"); return []; }
  if (!webpush) { webpush = (await import("web-push")).default; webpush.setVapidDetails(CONFIG.vapidSubject, CONFIG.vapidPublicKey, process.env.VAPID_PRIVATE_KEY); }
  const gone = [];
  for (const s of subs) {
    // Тимчасові відмови Apple/Google (429, 5xx, мережа) — ще дві спроби з паузою.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), { TTL: 6 * 3600, urgency: "high" }); console.log("  →", s.endpoint.slice(0, 40)); pushedOk++; break; }
      catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { gone.push(s.endpoint); break; }
        const temporary = !e.statusCode || e.statusCode === 429 || e.statusCode >= 500;
        console.log("Помилка пушу", e.statusCode, `(спроба ${attempt})`, String(e.body ?? e.message).slice(0, 160));
        if (!temporary || attempt === 3) break;
        await new Promise(r => setTimeout(r, attempt * 1500));
      }
    }
  }
  return gone;
}

// Попередження і «вимкнули/увімкнули» за графіком однієї черги. sent — що вже надіслано, щоб не дублювати.
function transitions(group, today, days, sent) {
  const tomorrow = shiftDay(today, 1), nowMin = minuteNow();
  const seq = [...(days[today] ?? "").padEnd(48, "?"), ...(days[tomorrow] ?? "").padEnd(48, "?")].map(c => (c === "?" ? null : +c));
  const out = [];
  for (let j = 1; j < 96; j++) {
    const from = seq[j - 1], to = seq[j];
    if (from == null || to == null || from === to) continue;
    const delta = j * 30 - nowMin, day = j >= 48 ? tomorrow : today, key = `${day}-${group}-${j % 48}`;
    let k = j; while (k < 96 && seq[k] === to) k++;
    if (from === 0 && (to === 1 || to === 2) && delta > 0 && delta <= WINDOW && !sent[key + "-warn"])
      out.push([key + "-warn", { title: to === 1 ? `Через ${delta} хв вимкнення світла` : `Через ${delta} хв можливе вимкнення`, body: `${to === 1 ? "О" : "З"} ${hm(j % 48)} за графіком · черга ${lbl(group)}`, tag: "svitlo-soon" }]);
    if (delta <= 0 && delta > -WINDOW && !sent[key + "-at"]) {
      if (to === 1) out.push([key + "-at", { title: "Світло вимкнули", body: `За графіком до ${k >= 96 ? "кінця доби" : hm(k % 48)} · черга ${lbl(group)}`, tag: "svitlo-now" }]);
      if (to === 0) out.push([key + "-at", { title: "Світло увімкнули", body: `За графіком · черга ${lbl(group)}`, tag: "svitlo-now" }]);
    }
  }
  return out;
}

// ---------- акаунти (Firestore) ----------
// Сервер читає базу службовим ключем із секрету FIREBASE_SA (JSON з консолі Firebase).
let fsToken = null;
const SA = (() => { try { return process.env.FIREBASE_SA ? JSON.parse(process.env.FIREBASE_SA) : null; } catch { console.log("FIREBASE_SA не є JSON"); return null; } })();
async function fsAuth() {
  if (fsToken) return fsToken;
  const now = Math.floor(Date.now() / 1000), b64u = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = b64u({ alg: "RS256", typ: "JWT" }), body = b64u({ iss: SA.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: SA.token_uri, iat: now, exp: now + 3000 });
  const sig = crypto.createSign("RSA-SHA256").update(`${head}.${body}`).sign(SA.private_key, "base64url");
  const r = await fetch(SA.token_uri, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${body}.${sig}` }) });
  if (!r.ok) throw new Error("Firebase токен: HTTP " + r.status);
  return (fsToken = (await r.json()).access_token);
}
const fsVal = v => v == null ? null : "stringValue" in v ? v.stringValue : "integerValue" in v ? Number(v.integerValue) : "booleanValue" in v ? v.booleanValue
  : "timestampValue" in v ? v.timestampValue : "mapValue" in v ? fsObj(v.mapValue.fields ?? {}) : "nullValue" in v ? null : "arrayValue" in v ? (v.arrayValue.values ?? []).map(fsVal) : null;
const fsObj = f => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, fsVal(v)]));
async function fsList(col) {
  const base = `https://firestore.googleapis.com/v1/projects/${SA.project_id}/databases/(default)/documents/${col}?pageSize=300`;
  const out = []; let page = "";
  do {
    const r = await fetch(base + (page ? "&pageToken=" + page : ""), { headers: { Authorization: "Bearer " + await fsAuth() } });
    if (!r.ok) throw new Error(`Firestore ${col}: HTTP ${r.status}`);
    const j = await r.json();
    for (const d of j.documents ?? []) out.push({ _id: d.name.split("/").pop(), ...fsObj(d.fields ?? {}) });
    page = j.nextPageToken ?? "";
  } while (page);
  return out;
}
async function fsDelete(col, id) {
  await fetch(`https://firestore.googleapis.com/v1/projects/${SA.project_id}/databases/(default)/documents/${col}/${id}`, { method: "DELETE", headers: { Authorization: "Bearer " + await fsAuth() } }).catch(() => {});
}
// Пристрої акаунтів у тому ж вигляді, що й підписки з subscriptions.json; роль береться з акаунта.
let accountsCache = null;
async function accountData() {
  if (!SA) return { users: [], devices: [] };
  if (accountsCache) return accountsCache;
  try { const [users, devices] = await Promise.all([fsList("users"), fsList("devices")]); return (accountsCache = { users, devices }); }
  catch (e) { console.log("Акаунти:", e.message); return { users: [], devices: [] }; }
}
async function accountSubs(defGroup) {
  const { users, devices } = await accountData();
  const role = Object.fromEntries(users.map(u => [u._id, effRole(u)]));
  return devices.filter(d => d.endpoint && d.keys?.p256dh && d.keys?.auth)
    .map(d => ({ endpoint: d.endpoint, keys: d.keys, group: d.group || defGroup, role: role[d.uid] ?? "user", fsKey: d._id }));
}

async function fsPatch(col, id, obj) {
  const fields = Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, v == null ? { nullValue: null } : typeof v === "number" ? { integerValue: String(v) } : { stringValue: String(v) }]));
  const mask = Object.keys(obj).map(k => "updateMask.fieldPaths=" + encodeURIComponent(k)).join("&");
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${SA.project_id}/databases/(default)/documents/${col}/${id}?${mask}`, { method: "PATCH", headers: { Authorization: "Bearer " + await fsAuth(), "Content-Type": "application/json" }, body: JSON.stringify({ fields }) });
  if (!r.ok) console.log("Firestore запис:", r.status, (await r.text()).slice(0, 160));
}

// ---------- Telegram-бот (другий канал сповіщень) ----------
const TG = process.env.TELEGRAM_BOT_TOKEN;
const esc = t => String(t).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
async function tgApi(method, body) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (j.ok) return j;
      if (r.status === 429 || r.status >= 500) { await new Promise(res => setTimeout(res, (j.parameters?.retry_after ?? attempt) * 1000)); continue; }
      return j;
    } catch { await new Promise(res => setTimeout(res, attempt * 1000)); }
  }
  return { ok: false };
}
let tgSentOk = 0;
async function tgSend(chat, text) {
  if (!TG) return;
  const j = await tgApi("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true });
  if (j.ok) { tgSentOk++; return; }
  console.log("Telegram:", j.error_code, j.description);
  if (j.error_code === 403 && SA) { // людина заблокувала бота — відв'язуємо
    const u = (await accountData()).users.find(x => String(x.tgChat) === String(chat));
    if (u) await fsPatch("users", u._id, { tgChat: null });
  }
}
const tgText = p => `<b>${esc(p.title)}</b>\n${esc(p.body ?? "")}`;
// Хто отримує сповіщення в Telegram: акаунти з преміумом/адміном і підключеним ботом. Черга — з їхнього пристрою.
async function tgRecipients(defGroup) {
  const { users, devices } = await accountData();
  return users.filter(u => u.tgChat && getsPush({ role: effRole(u) })).map(u => {
    const d = devices.filter(x => x.uid === u._id && x.group).sort((a, b) => String(b.updated).localeCompare(String(a.updated)))[0];
    return { chat: u.tgChat, group: u.address?.group || d?.group || defGroup, role: u.role };
  });
}
async function tgSupers() { return (await accountData()).users.filter(u => u.tgChat && u.role === "super").map(u => u.tgChat); }
// Повідомлення боту обробляються під час кожної перевірки (раз на кілька хвилин): /start КОД прив'язує акаунт, /stop відв'язує.
async function tgPoll() {
  if (!TG || !SA) { console.log("Telegram вимкнено:", !TG ? "немає токена" : "немає FIREBASE_SA"); return; }
  const j = await tgApi("getUpdates", { timeout: 0, allowed_updates: ["message"] });
  if (!j.ok) console.log("Telegram getUpdates:", j.error_code, j.description);
  const ups = j.result ?? [];
  console.log("Telegram: нових повідомлень боту", ups.length);
  if (!ups.length) return;
  const { users } = await accountData();
  for (const u of ups) {
    const m = u.message; if (!m?.chat?.id || !m.text) continue;
    const chat = m.chat.id, text = m.text.trim();
    const code = text.match(/^\/start\s+([A-Za-z0-9_-]{8,64})$/)?.[1];
    if (code) {
      const acc = users.find(x => x.tgToken === code);
      console.log("Telegram /start, код", acc ? "знайдено" : "не знайдено");
      const linked = !acc && users.find(x => String(x.tgChat) === String(chat));
      if (linked) { await tgSend(chat, `✅ Telegram уже підключено до акаунта ${esc(linked.email ?? "")}.`); continue; }
      if (!acc) { await tgSend(chat, "Код застарів. Відкрийте «Світло вдома» → 👤 → «Підключити Telegram» ще раз."); continue; }
      await fsPatch("users", acc._id, { tgChat: String(chat), tgToken: null });
      acc.tgChat = String(chat); acc.tgToken = null;
      const paid = getsPush({ role: acc.role ?? "user" });
      await tgSend(chat, `✅ Telegram підключено до акаунта ${esc(acc.email ?? "")}.\n` + (paid ? "Сюди приходитимуть ті самі сповіщення, що й на телефон." : "Сповіщення почнуть приходити, щойно буде підтверджено ⭐ Преміум."));
    } else if (/^\/stop/.test(text)) {
      const acc = users.find(x => String(x.tgChat) === String(chat));
      if (acc) { await fsPatch("users", acc._id, { tgChat: null }); acc.tgChat = null; }
      await tgSend(chat, "Telegram відключено. Підключити знову можна на сайті: 👤 → «Підключити Telegram».");
    } else {
      await tgSend(chat, "Це бот «Світло вдома». Щоб отримувати сповіщення тут, відкрийте сайт https://nazargru.github.io/svitlo-vdoma/ → 👤 → «Підключити Telegram».");
    }
  }
  await tgApi("getUpdates", { offset: ups[ups.length - 1].update_id + 1, timeout: 0 }); // позначаємо як прочитані
}

// Запрошення: анонімний акаунт приносить joinCode; якщо запрошення дійсне — даємо роль і термін з нього.
async function fsGet(col, id) {
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${SA.project_id}/databases/(default)/documents/${col}/${id}`, { headers: { Authorization: "Bearer " + await fsAuth() } });
  if (!r.ok) return null;
  const d = await r.json();
  return { _id: id, ...fsObj(d.fields ?? {}) };
}
const addMonthsK = (k, n) => { const [y, m, d] = k.split("-").map(Number); return new Date(Date.UTC(y, m - 1 + n, d)).toISOString().slice(0, 10); };
async function processInvites() {
  if (!SA) return;
  const { users } = await accountData();
  for (const u of users.filter(x => x.joinCode)) {
    const inv = /^[0-9a-f]{16}$/.test(u.joinCode) ? await fsGet("invites", u.joinCode) : null;
    if (!inv || (inv.usedBy && inv.usedBy !== u._id)) { await fsPatch("users", u._id, { joinCode: null }); u.joinCode = null; console.log("Запрошення недійсне для", u._id.slice(0, 8)); continue; }
    const months = Number(inv.months) || 0, until = months ? addMonthsK(todayKyiv(), months) : null;
    const patch = { role: inv.role || "premium", premiumUntil: until, joinCode: null };
    if (inv.name && !u.name) patch.name = inv.name;
    if (inv.note) patch.note = inv.note;
    await fsPatch("users", u._id, patch);
    await fsPatch("invites", inv._id, { usedBy: u._id });
    Object.assign(u, patch);
    for (const c of await tgSupers()) await tgSend(c, `🔗 Запрошення використано: ${esc(inv.name || "")}${inv.note ? " (" + esc(inv.note) + ")" : ""} — ${patch.role === "premium" ? "⭐ Преміум" : esc(patch.role)}${until ? " до " + until.split("-").reverse().join(".") : ", безстроково"}.`);
    console.log("Запрошення прийнято:", u._id.slice(0, 8));
  }
}

// Нові заявки на сповіщення — повідомлення супер-адміну в Telegram (один раз на заявку).
async function tgApplications() {
  if (!SA) return;
  const { users } = await accountData();
  const fresh = users.filter(u => u.applied && u.appliedSeen !== u.applied && !getsPush({ role: effRole(u) }));
  if (!fresh.length) return;
  const supers = await tgSupers();
  for (const u of fresh) {
    const text = `📝 <b>Нова заявка на сповіщення</b>\nID: ${esc(u._id.slice(0, 8).toUpperCase())}\nІм’я: ${esc(u.name || "—")}\nТелефон: ${esc(u.phone || "—")}\nEmail: ${esc(u.email || "—")}\nСхвалити: адмінка → «Заявки».`;
    for (const c of supers) await tgSend(c, text);
    await fsPatch("users", u._id, { appliedSeen: u.applied });
    console.log("Заявка", u._id.slice(0, 8), supers.length ? "— повідомлено" : "— немає кому повідомити");
  }
}

// Термін підписки: нагадування за 3 дні і повідомлення, коли закінчилась (людині — пуш і Telegram, тобі — Telegram).
const addDays = (k, n) => { const [y, m, d] = k.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
async function subscriptionTerms() {
  if (!SA) return;
  const { users, devices } = await accountData();
  const today = todayKyiv(), supers = await tgSupers();
  for (const u of users) {
    if ((u.role ?? "user") !== "premium" || !u.premiumUntil) continue;
    const devs = devices.filter(d => d.uid === u._id && d.endpoint && d.keys?.p256dh).map(d => ({ endpoint: d.endpoint, keys: d.keys }));
    const tell = async (title, body) => { await pushTo(devs, { title, body, tag: "svitlo-term" }); if (u.tgChat) await tgSend(u.tgChat, tgText({ title, body })); };
    if (u.premiumUntil < today && u.expiredSeen !== u.premiumUntil) {
      await tell("Підписку на сповіщення завершено", "Оплачений період закінчився. Щоб поновити, відкрийте «Світло вдома» → «Поновити підписку».");
      for (const c of supers) await tgSend(c, `⌛ Закінчилась підписка: ${esc(u.name || u.email || "")} (ID ${esc(u._id.slice(0, 8).toUpperCase())}${u.note ? ", " + esc(u.note) : ""}).`);
      await fsPatch("users", u._id, { expiredSeen: u.premiumUntil });
      console.log("Підписка завершилась:", u._id.slice(0, 8));
    } else if (u.premiumUntil >= today && u.premiumUntil <= addDays(today, 3) && u.remindSeen !== u.premiumUntil) {
      await tell("Підписка скоро закінчиться", `Сповіщення оплачено до ${u.premiumUntil.split("-").reverse().join(".")} включно. Щоб не втратити їх, поновіть підписку.`);
      await fsPatch("users", u._id, { remindSeen: u.premiumUntil });
      console.log("Нагадування про термін:", u._id.slice(0, 8));
    }
  }
}

// Стан перевірки: дві невдачі поспіль — тривога супер-адміну в Telegram, після відновлення — відбій.
async function health(prevHealth, okNow, reason) {
  const h = { fails: okNow ? 0 : (prevHealth?.fails ?? 0) + 1, alerted: !!prevHealth?.alerted };
  if (!okNow && h.fails >= 2 && !h.alerted) { for (const c of await tgSupers()) await tgSend(c, `⚠️ <b>Перевірка графіка не працює</b>\n${esc(reason ?? "")}\nНевдач поспіль: ${h.fails}`); h.alerted = true; }
  if (okNow && prevHealth?.alerted) { for (const c of await tgSupers()) await tgSend(c, "✅ Перевірка графіка знову працює."); h.alerted = false; }
  return h;
}

// ---------- що треба поновлювати ----------
// Нагадування супер-адміну в Telegram за 30, 7, 3, 1 день і в день закінчення. Адмінка показує це вікном.
// Додати нову річ: дописати сюди рядок (until — останній день дії, РРРР-ММ-ДД).
const RENEW = [
  { id: "cronjob", name: "Токен GitHub для cron-job.org (перевірка щохвилини)", until: "2027-12-18",
    how: "На GitHub: Settings → Developer settings → Personal access tokens → створити новий токен з доступом Actions (write) до svitlo-vdoma. У cron-job.org: завдання «Світло вдома» → Редагувати → Додатково → заголовок Authorization: Bearer НОВИЙ_ТОКЕН. Без цього перевірки підуть лише через резерв GitHub (раз на 5–15 хв)." },
];
const renewList = () => RENEW.map(r => ({ ...r, daysLeft: Math.round((Date.parse(r.until) - Date.parse(todayKyiv())) / 864e5) }));
async function renewals() {
  if (!SA || !TG || new Date().getUTCMinutes() >= 5) return; // раз на годину вистачає
  const meta = (await fsGet("meta", "server")) ?? {};
  const patch = {};
  for (const r of renewList()) {
    const th = [30, 7, 3, 1, 0].filter(t => r.daysLeft <= t).pop();
    if (th == null) continue;
    const key = `renew_${r.id}_${r.until}_${th}`.replace(/-/g, "");
    if (meta[key]) continue;
    const when = r.daysLeft < 0 ? `закінчився ${-r.daysLeft} дн. тому` : r.daysLeft === 0 ? "закінчується сьогодні" : `закінчується через ${r.daysLeft} дн. (${r.until.split("-").reverse().join(".")})`;
    for (const c of await tgSupers()) await tgSend(c, `⏰ <b>Пора поновити:</b> ${esc(r.name)}\n${when}.\n\n${esc(r.how)}`);
    patch[key] = new Date().toISOString();
  }
  if (Object.keys(patch).length) await fsPatch("meta", "server", patch);
}
// Резерв: якщо cron-job.org перестав запускати перевірки (наприклад, закінчився токен), їх запускає розклад GitHub.
// На такому запуску дивимось, коли був останній запуск від cron-job.org, і попереджаємо один раз.
async function cronWatch() {
  if (process.env.GITHUB_EVENT_NAME !== "schedule" || !process.env.GH_TOKEN || !process.env.REPO || !SA || !TG) return;
  const r = await fetch(`https://api.github.com/repos/${process.env.REPO}/actions/workflows/svitlo.yml/runs?event=workflow_dispatch&per_page=1`, { headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json" } });
  if (!r.ok) return console.log("cronWatch: GitHub", r.status);
  const last = (await r.json()).workflow_runs?.[0]?.created_at;
  const quietMin = last ? (Date.now() - Date.parse(last)) / 6e4 : 1e9;
  const meta = (await fsGet("meta", "server")) ?? {};
  if (quietMin > 20 && !meta.cronAlert) {
    for (const c of await tgSupers()) await tgSend(c, `⚠️ <b>cron-job.org не запускає перевірки</b> вже ${Math.round(Math.min(quietMin, 99999))} хв.\nЗараз перевірки йдуть через резерв GitHub, раз на 5–15 хв. Найімовірніше, закінчився токен або вимкнулось завдання в cron-job.org.\n\n${esc(RENEW[0].how)}`);
    await fsPatch("meta", "server", { cronAlert: new Date().toISOString() });
  } else if (quietMin <= 20 && meta.cronAlert) {
    for (const c of await tgSupers()) await tgSend(c, "✅ cron-job.org знову запускає перевірки щохвилини.");
    await fsPatch("meta", "server", { cronAlert: null });
  }
}

async function check() {
  try { await renewals(); } catch (e) { console.log("Нагадування:", e.message); }
  try { await cronWatch(); } catch (e) { console.log("cronWatch:", e.message); }
  try { await tgPoll(); } catch (e) { console.log("Telegram опитування:", e.message); }
  try { await processInvites(); } catch (e) { console.log("Запрошення:", e.message); }
  try { await tgApplications(); } catch (e) { console.log("Заявки:", e.message); }
  try { await subscriptionTerms(); } catch (e) { console.log("Терміни підписок:", e.message); }
  let addr;
  try { addr = await refreshAddresses(false); }
  catch (e) { const prevS = readJSON(SCHEDULE_FILE, {}); prevS.health = await health(prevS.health, false, e.message); writeJSON(SCHEDULE_FILE, prevS); throw e; }
  const reps = representatives(addr);
  const subs = readJSON(SUBS_FILE, []);
  const defGroup = Object.keys(reps)[0];
  let upgraded = false;
  for (const s of subs) if (!s.group) { s.group = defGroup; upgraded = true; } // старі підписки без адреси = адреса за замовчуванням
  for (const s of subs) if (!s.role) { s.role = "admin"; upgraded = true; } // підписки, додані до появи ролей, — адміни
  // Плюс пристрої акаунтів (вхід на сайті). Одна адреса підписки — одне сповіщення.
  const known = new Set(subs.map(s => s.endpoint));
  const accSubs = (await accountSubs(defGroup)).filter(s => !known.has(s.endpoint) && (known.add(s.endpoint), true));
  const everyone = [...subs, ...accSubs];
  const tgAll = await tgRecipients(defGroup);
  const errors = [];
  // графіки потрібні для черг, на які хтось підписаний, і для черги за замовчуванням; решта — для сторінки
  const today = ymd(new Date()), tomorrow = shiftDay(today, 1);
  const prev = readJSON(SCHEDULE_FILE, null);
  const prevGroups = prev?.groups ?? (prev?.days && prev?.group ? { [prev.group]: { days: prev.days } } : {});
  const sent = Object.fromEntries(Object.entries(prev?.sent ?? {}).filter(([k]) => k.slice(0, 10) >= shiftDay(today, -1)));
  const groups = {};
  let changedAny = false, gone = [];
  // Львів: одна відповідь на всі черги. Щохвилини — якщо хтось його вибрав, інакше раз на 10 хв (для сторінки).
  const lvivUsed = [...everyone, ...tgAll].some(s => isLviv(s.group));
  let lviv = null, lvivErr = null;
  const lvivDue = lvivUsed || !prevGroups["lviv-1.1"] || new Date().getUTCMinutes() % 10 === 0;
  if (lvivDue) { try { lviv = await fetchLviv(today); } catch (e) { lvivErr = e; } }
  const entries = [...Object.entries(reps).sort(), ...LVIV_GROUPS.map(g => [g, { lviv: true }])];
  for (const [g, rep] of entries) {
    let days;
    let ver = {};
    if (rep.lviv && !lvivDue) { groups[g] = prevGroups[g]; continue; }
    try {
      if (rep.lviv && lvivErr) throw lvivErr;
      days = rep.lviv ? { ...lviv[g] } : await fetchDays(addr.cityId, rep, g, today);
      for (const k of Object.keys(days)) if (k[0] === "@") { ver[k.slice(1)] = days[k]; delete days[k]; }
    } catch (e) { console.log("Черга", g, e.message); if (!rep.lviv || g === LVIV_GROUPS[0]) errors.push(rep.lviv ? e.message : `черга ${g}: ${e.message}`); days = prevGroups[g]?.days ?? {}; ver = prevGroups[g]?.ver ?? {}; }
    const pd = prevGroups[g]?.days ?? {}, pv = prevGroups[g]?.ver ?? {};
    // Сервер обленерго іноді кілька хвилин віддає то нову, то стару версію графіка.
    // Старішу за вже бачену версію ігноруємо, щоб не слати «Графік оновився» туди-сюди.
    for (const k of rep.lviv ? [] : [today, tomorrow]) {
      if (pd[k] && pv[k] && (!ver[k] || ver[k] < pv[k])) {
        if (days[k] !== pd[k]) console.log("Черга", g, k, "сервер віддав старішу версію", ver[k] ?? "(немає)", "<", pv[k], "— ігнорую");
        days[k] = pd[k]; ver[k] = pv[k];
      }
    }
    days = Object.fromEntries(Object.entries(days).sort());
    const same = JSON.stringify(Object.fromEntries(Object.entries(pd).filter(([k]) => k >= today))) === JSON.stringify(days);
    groups[g] = { ver: Object.fromEntries(Object.entries(ver).filter(([k]) => k >= today)), days, updated: same && prevGroups[g]?.updated ? prevGroups[g].updated : new Date().toISOString() };
    if (!same) changedAny = true;
    const mine = everyone.filter(s => s.group === g && getsPush(s));
    const tgMine = tgAll.filter(t => t.group === g);
    if (!prev || (!mine.length && !tgMine.length)) continue;
    const notify = async payload => { const r = await pushTo(mine, payload); for (const t of tgMine) await tgSend(t.chat, tgText(payload)); return r; };
    // Графік їде разом зі сповіщенням: сторінка показує його одразу, не чекаючи, поки оновиться GitHub Pages.
    const sched = { group: g, days, updated: groups[g].updated };
    const changed = [];
    if (days[today] && pd[today] && days[today] !== pd[today]) changed.push("today");
    if (days[tomorrow] && !pd[tomorrow]) changed.push("tomorrow-new");
    else if (days[tomorrow] && pd[tomorrow] && days[tomorrow] !== pd[tomorrow]) changed.push("tomorrow");
    if (changed.length) {
      const lines = [];
      if (changed.includes("today")) lines.push("Сьогодні: " + (offRanges(days[today]).join(", ") || "без вимкнень"));
      if (changed.some(c => c.startsWith("tomorrow"))) lines.push("Завтра: " + (offRanges(days[tomorrow]).join(", ") || "без вимкнень"));
      console.log("Черга", g, "графік змінився:", changed.join(", "));
      gone.push(...await notify({ title: changed.length === 1 && changed[0] === "tomorrow-new" ? "Опубліковано графік на завтра" : "Графік оновився", body: lines.join("\n") + `\nЧерга ${lbl(g)}`, tag: "svitlo-change", sched }));
    }
    for (const [key, msg] of transitions(g, today, days, sent)) { console.log("Черга", g, msg.title); gone.push(...await notify({ ...msg, sched })); sent[key] = new Date().toISOString(); }
  }
  for (const s of accSubs) if (gone.includes(s.endpoint)) await fsDelete("devices", s.fsKey);
  if (gone.length || upgraded) { if (gone.length) console.log("Прибираю підписки, що більше не діють:", gone.length); writeJSON(SUBS_FILE, subs.filter(s => !gone.includes(s.endpoint))); }
  publishRoles(loadSubs());
  // Лічильник надісланих сповіщень по днях (для статистики в адмінці), лише останні 31 день.
  const pushes = Object.fromEntries(Object.entries(prev?.pushes ?? {}).filter(([k]) => k.replace(/^tg-/, "") >= shiftDay(today, -31)));
  if (pushedOk) pushes[today] = (pushes[today] ?? 0) + pushedOk;
  if (tgSentOk) pushes["tg-" + today] = (pushes["tg-" + today] ?? 0) + tgSentOk;
  const hl = await health(prev?.health, !errors.length, errors.join("; "));
  const next = { updated: changedAny || !prev?.updated ? new Date().toISOString() : prev.updated, city: addr.city, defaultGroup: defGroup, groups, sent, pushes, health: hl };
  if (prev && JSON.stringify({ ...prev, updated: 0 }) === JSON.stringify({ ...next, updated: 0 })) { console.log("Без змін"); return; }
  writeJSON(SCHEDULE_FILE, next);
  console.log("Графіки записано:", Object.keys(groups).join(", "));
}

async function subscribe() {
  const body = process.env.ISSUE_BODY ?? "";
  const m = body.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("У тексті немає коду підписки");
  const j = JSON.parse(m[0]);
  const s = j.subscription ?? j; // нова сторінка шле {subscription, address}, стара — саму підписку
  if (!/^https:\/\/[^\s]+$/.test(s.endpoint ?? "") || !s.keys?.p256dh || !s.keys?.auth) throw new Error("Код підписки неповний");
  const addr = await refreshAddresses(false);
  let place = j.address ? findHouse(addr, j.address.streetId, String(j.address.house)) : null;
  if (j.address && !place) throw new Error("Такої адреси немає в списку");
  if (!place) { const reps = representatives(addr), g = Object.keys(reps)[0]; place = { street: CONFIG.address.street, house: CONFIG.address.house, group: g }; }
  if (!place.group) throw new Error("Ця адреса не входить у погодинні відключення");
  const all = loadSubs();
  const old = all.find(x => x.endpoint === s.endpoint);
  // Роль і ім'я задає тільки власник репозиторію; підписка від будь-кого іншого стає «користувачем» без сповіщень.
  const role = isOwner() && ROLES.includes(j.role) ? j.role : old?.role ?? "user";
  const name = isOwner() && typeof j.name === "string" ? j.name.trim().slice(0, 40) : old?.name ?? "";
  const sub = { endpoint: s.endpoint, keys: { p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) }, group: place.group, address: `${place.street} ${place.house}`, role, name, added: old?.added ?? new Date().toISOString() };
  const subs = all.filter(x => x.endpoint !== sub.endpoint);
  subs.push(sub); writeJSON(SUBS_FILE, subs); publishRoles(subs);
  console.log("Підписок тепер:", subs.length, "| черга", sub.group, "| роль", role, "| id", sid(sub.endpoint));
  if (getsPush(sub)) await pushTo([sub], hello(sub));
}

// Зміна ролей з адмінки: issue «role» з {changes:[{id, role?, name?, remove?}]}. Лише від власника.
async function setRoles() {
  if (!isOwner()) throw new Error("Ролі може змінювати лише власник");
  const m = (process.env.ISSUE_BODY ?? "").match(/\{[\s\S]*\}/);
  if (!m) throw new Error("У тексті немає змін");
  const changes = JSON.parse(m[0]).changes ?? [];
  let subs = loadSubs();
  const promoted = [];
  for (const c of changes) {
    const s = subs.find(x => sid(x.endpoint) === c.id);
    if (!s) { console.log("Немає пристрою", c.id); continue; }
    if (c.remove) { subs = subs.filter(x => x !== s); console.log("Видалено", c.id); continue; }
    if (typeof c.name === "string") s.name = c.name.trim().slice(0, 40);
    if (ROLES.includes(c.role) && c.role !== s.role) { if (!getsPush(s) && c.role !== "user") promoted.push(s); s.role = c.role; console.log(c.id, "→", c.role); }
  }
  writeJSON(SUBS_FILE, subs); publishRoles(subs);
  for (const p of promoted) await pushTo([p], hello(p));
}

// ---------- статистика для адмінки ----------
// Північ за Києвом у UTC для дня "YYYY-MM-DD".
function kyivMidnight(day) {
  const [y, m, d] = day.split("-").map(Number), guess = Date.UTC(y, m - 1, d);
  const off = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" }).formatToParts(new Date(guess)).find(p => p.type === "timeZoneName")?.value ?? "GMT+2";
  const mm = off.match(/GMT([+-]\d+)(?::(\d+))?/);
  const mins = mm ? Number(mm[1]) * 60 + Math.sign(Number(mm[1])) * Number(mm[2] ?? 0) : 120;
  return new Date(guess - mins * 60e3);
}
async function gc(path, params, tries = 3) {
  await new Promise(r => setTimeout(r, 400)); // у GoatCounter не більше 4 запитів за секунду
  const r = await fetch(`https://svitlo-vdoma.goatcounter.com/api/v0${path}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${process.env.GOATCOUNTER_TOKEN}`, "Content-Type": "application/json" } });
  if (r.status === 429 && tries > 1) { await new Promise(r => setTimeout(r, 1500)); return gc(path, params, tries - 1); }
  if (r.status === 404) return {}; // GoatCounter відповідає 404, поки за період немає жодного відвідування
  if (!r.ok) throw new Error(`GoatCounter ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function stats(force) {
  const prev = readJSON(STATS_FILE, null);
  if (!force && prev?.updated && Date.now() - Date.parse(prev.updated) < STATS_EVERY) { console.log("Статистика свіжа"); return; }
  const now = new Date(), today = ymd(now), iso = d => d.toISOString().replace(/\.\d+Z$/, "Z");
  const out = { updated: now.toISOString(), today, renew: renewList() };

  const subs = loadSubs();
  out.devices = { total: subs.length, super: subs.filter(s => s.role === "super").length, admins: subs.filter(s => s.role === "admin").length, users: subs.filter(s => s.role === "user").length, premium: subs.filter(s => s.role === "premium").length,
    iphone: subs.filter(s => s.endpoint.includes("apple.com")).length, android: subs.filter(s => !s.endpoint.includes("apple.com")).length };

  const acc = await accountData();
  if (SA) {
    const by = r => acc.users.filter(u => (u.role ?? "user") === r).length;
    out.accounts = { total: acc.users.length, premium: by("premium"), admins: by("admin") + by("super"), users: by("user"), devices: acc.devices.length };
  }
  const pushes = readJSON(SCHEDULE_FILE, {}).pushes ?? {};
  const days = n => Array.from({ length: n }, (_, i) => shiftDay(today, i - n + 1));
  out.pushes = { tgToday: pushes["tg-" + today] ?? 0, tgWeek: days(7).reduce((a, d) => a + (pushes["tg-" + d] ?? 0), 0), today: pushes[today] ?? 0, week: days(7).reduce((a, d) => a + (pushes[d] ?? 0), 0), daily: days(14).map(d => [d, pushes[d] ?? 0]) };

  // Навантаження сервера: запуски перевірки за сьогодні (GitHub Actions).
  if (process.env.GH_TOKEN && process.env.REPO) {
    try {
      const r = await fetch(`https://api.github.com/repos/${process.env.REPO}/actions/workflows/svitlo.yml/runs?per_page=100&created=>=${iso(kyivMidnight(today))}`, { headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json" } });
      const j = await r.json();
      const runs = j.workflow_runs ?? [], done = runs.filter(x => x.status === "completed");
      const secs = done.map(x => (Date.parse(x.updated_at) - Date.parse(x.run_started_at ?? x.created_at)) / 1000).filter(x => x > 0 && x < 3600);
      out.server = { runsToday: j.total_count ?? runs.length, failedToday: done.filter(x => x.conclusion === "failure").length,
        avgSeconds: secs.length ? Math.round(secs.reduce((a, b) => a + b, 0) / secs.length) : null, lastRun: runs[0]?.run_started_at ?? runs[0]?.created_at ?? null };
    } catch (e) { console.log("GitHub API:", e.message); }
  }

  // Відвідування сторінки (GoatCounter): /app — зі значка, /web — у браузері.
  if (process.env.GOATCOUNTER_TOKEN) {
    try {
      const end = iso(new Date(now.getTime() + 60e3));
      const tot = async from => { const j = await gc("/stats/total", { start: iso(from), end }); return j.total ?? 0; };
      out.visits = {
        lastHour: await tot(new Date(now.getTime() - 3600e3)),
        today: await tot(kyivMidnight(today)),
        week: await tot(kyivMidnight(shiftDay(today, -6))),
        month: await tot(kyivMidnight(shiftDay(today, -29))),
      };
      const hits = await gc("/stats/hits", { start: iso(kyivMidnight(shiftDay(today, -13))), end, daily: "true", limit: "20" });
      const per = {}, byPath = {};
      for (const h of hits.hits ?? []) {
        byPath[h.path] = (byPath[h.path] ?? 0) + (h.count ?? 0);
        for (const st of h.stats ?? []) per[st.day] = (per[st.day] ?? 0) + (st.daily ?? 0);
      }
      out.visits.daily = days(14).map(d => [d, per[d] ?? 0]);
      out.visits.app = byPath["/app"] ?? 0; out.visits.web = byPath["/web"] ?? 0;
      const sys = await gc("/stats/systems", { start: iso(kyivMidnight(shiftDay(today, -29))), end, limit: "6" });
      out.visits.systems = (sys.stats ?? []).map(x => [x.name || "Інше", x.count ?? 0]);
    } catch (e) { console.log(e.message); out.visitsError = String(e.message).slice(0, 120); }
  }
  writeJSON(STATS_FILE, out);
  console.log("Статистику записано:", JSON.stringify({ ...out, visits: out.visits && { ...out.visits, daily: undefined } }));
}

const mode = process.argv[2];
(mode === "subscribe" ? subscribe() : mode === "role" ? setRoles() : mode === "stats" ? stats(process.env.FORCE_STATS === "1") : mode === "addresses" ? refreshAddresses(true) : check()).catch(e => { console.error(e.message); process.exit(1); });
