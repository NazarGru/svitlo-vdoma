// Світло вдома: серверна перевірка графіка Тернопільобленерго і розсилка пуш-сповіщень.
// Запускається з GitHub Actions: `node tools/svitlo.mjs check` (за розкладом) або `subscribe` (з issue).
import fs from "node:fs";

const API = "https://api-poweron.toe.com.ua/api";
const SITE = "https://poweron.toe.com.ua";
const TZ = "Europe/Kyiv";
const CONFIG = JSON.parse(fs.readFileSync("config.json", "utf8"));
const SCHEDULE_FILE = "docs/schedule.json";
const SUBS_FILE = "subscriptions.json";

const readJSON = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
const writeJSON = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");

// ---------- API обленерго ----------
async function api(path, headers = {}) {
  const r = await fetch(API + path, { headers: { Accept: "application/ld+json, application/json", Origin: SITE, Referer: SITE + "/", "User-Agent": "Mozilla/5.0 (svitlo-vdoma)", ...headers } });
  if (!r.ok) throw new Error(`HTTP ${r.status} для ${path.split("?")[0]}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
const members = j => (Array.isArray(j) ? j : Array.isArray(j?.["hydra:member"]) ? j["hydra:member"] : []);
const norm = s => String(s ?? "").toLowerCase().replace(/[\s.\-'’]/g, "")
  .replace(/a/g, "а").replace(/e/g, "е").replace(/i/g, "і").replace(/o/g, "о").replace(/c/g, "с").replace(/p/g, "р").replace(/x/g, "х");

async function resolveAddress({ city, street, house }) {
  const cities = members(await api(`/pw_cities?pagination=false&name=${encodeURIComponent(city)}`));
  const c = cities.find(x => norm(x.name) === norm(city)) ?? cities[0];
  if (!c) throw new Error("Не знайдено населений пункт " + city);
  const st = members(await api(`/pw_streets?pagination=false&city.id=${c.id}`)).find(x => norm(x.name).replace(/^вул/, "") === norm(street));
  if (!st) throw new Error("Не знайдено вулицю " + street);
  const q = `?cityId=${c.id}&streetId=${st.id}`;
  const b = ((await api(`/pw-accounts/building-names${q}`))?.buildingNames ?? []).find(x => norm(x.buildingName) === norm(house));
  if (!b) throw new Error("Не знайдено будинок " + house);
  let groups = [];
  try { groups = (await api(`/pw-accounts/building-groups${q}&buildingNames=${encodeURIComponent(b.buildingName)}`))?.buildingGroups ?? []; } catch {}
  const main = String(b.chergGpv ?? "");
  const hit = groups.find(g => String(g.chergGpv) === main || String(g.chergGpv).startsWith(main + "."));
  return { cityId: c.id, cityName: c.name, streetId: st.id, streetName: st.name, house: b.buildingName, group: hit ? String(hit.chergGpv) : main };
}

const ymd = d => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const shiftDay = (key, n) => { const [y, m, d] = key.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const hm = s => String(Math.floor(s / 2)).padStart(2, "0") + ":" + (s % 2 ? "30" : "00");

async function fetchDays(a) {
  const today = ymd(new Date());
  const q = `/a_gpv_g?before=${encodeURIComponent(shiftDay(today, 1) + "T23:59:59+00:00")}&after=${encodeURIComponent(shiftDay(today, -1) + "T12:00:00+00:00")}`
    + `&group[]=${encodeURIComponent(a.group)}&time=${encodeURIComponent("" + a.cityId + a.streetId + a.house)}`;
  const key = Buffer.from(`${a.cityId}/${a.streetId}/${a.house}`).toString("base64");
  const list = members(await api(q, { "X-debug-key": key }));
  const best = {};
  for (const m of list) { const k = String(m?.dateGraph ?? "").slice(0, 10); if (k && (!best[k] || String(m.dateCreate) > String(best[k].dateCreate))) best[k] = m; }
  const days = {};
  for (const k of [today, shiftDay(today, 1)]) {
    const times = best[k]?.dataJson?.[a.group]?.times;
    if (!times) continue;
    const s = Array(48).fill("0");
    for (const [t, v] of Object.entries(times)) { const [h, m] = t.split(":").map(Number), i = h * 2 + (m >= 30 ? 1 : 0); if (i >= 0 && i < 48) s[i] = String(v) === "1" ? "1" : String(v) === "10" ? "2" : "0"; }
    days[k] = s.join("");
  }
  return { today, days, created: Object.fromEntries(Object.entries(best).map(([k, m]) => [k, m.dateCreate ?? null])) };
}
function offRanges(str) {
  const r = []; if (!str) return r;
  for (let s = 0; s < 48; s++) { if (str[s] !== "1") continue; let e = s; while (e < 48 && str[e] === "1") e++; r.push(hm(s) + "–" + (e === 48 ? "24:00" : hm(e))); s = e; }
  return r;
}

// ---------- пуші ----------
async function pushAll(payload) {
  const subs = readJSON(SUBS_FILE, []);
  if (!subs.length) { console.log("Немає підписок"); return; }
  if (!process.env.VAPID_PRIVATE_KEY) { console.log("Немає секрету VAPID_PRIVATE_KEY, пуші пропущено"); return; }
  const webpush = (await import("web-push")).default;
  webpush.setVapidDetails(CONFIG.vapidSubject, CONFIG.vapidPublicKey, process.env.VAPID_PRIVATE_KEY);
  const keep = [];
  for (const s of subs) {
    try { await webpush.sendNotification(s, JSON.stringify(payload), { TTL: 6 * 3600, urgency: "high" }); keep.push(s); console.log("Надіслано", s.endpoint.slice(0, 40)); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) console.log("Підписка більше не діє, прибираю"); else { keep.push(s); console.log("Помилка пушу", e.statusCode, String(e.body ?? e.message).slice(0, 200)); } }
  }
  if (keep.length !== subs.length) writeJSON(SUBS_FILE, keep);
}

async function check() {
  const a = await resolveAddress(CONFIG.address);
  const { today, days } = await fetchDays(a);
  const tomorrow = shiftDay(today, 1);
  console.log("Адреса:", a.cityName, a.streetName, a.house, "черга", a.group, "| дні:", Object.keys(days).join(", ") || "немає");
  const prev = readJSON(SCHEDULE_FILE, null);
  const prevDays = prev?.days ?? {};
  const changed = [];
  if (prev && days[today] && prevDays[today] && days[today] !== prevDays[today]) changed.push("today");
  if (prev && days[tomorrow] && !prevDays[tomorrow]) changed.push("tomorrow-new");
  else if (prev && days[tomorrow] && prevDays[tomorrow] && days[tomorrow] !== prevDays[tomorrow]) changed.push("tomorrow");
  const same = prev && JSON.stringify(Object.fromEntries(Object.entries(prevDays).filter(([k]) => k >= today))) === JSON.stringify(days) && prev.group === a.group;
  if (same) { console.log("Без змін"); return; }
  writeJSON(SCHEDULE_FILE, { updated: new Date().toISOString(), address: `${a.cityName}, ${a.streetName} ${a.house}`, group: a.group, days });
  console.log("Графік записано, зміни:", changed.join(", ") || "перший запис або новий день");
  if (!changed.length) return;
  const lines = [];
  if (changed.includes("today")) lines.push("Сьогодні: " + (offRanges(days[today]).join(", ") || "без вимкнень"));
  if (changed.some(c => c.startsWith("tomorrow"))) lines.push("Завтра: " + (offRanges(days[tomorrow]).join(", ") || "без вимкнень"));
  const title = changed.length === 1 && changed[0] === "tomorrow-new" ? "Опубліковано графік на завтра" : "Графік оновився";
  await pushAll({ title, body: lines.join("\n") + `\nЧерга ${a.group}`, tag: "svitlo-change" });
}

async function subscribe() {
  const body = process.env.ISSUE_BODY ?? "";
  const m = body.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("У тексті немає коду підписки");
  const s = JSON.parse(m[0]);
  if (!/^https:\/\/[^\s]+$/.test(s.endpoint ?? "") || !s.keys?.p256dh || !s.keys?.auth) throw new Error("Код підписки неповний");
  const sub = { endpoint: s.endpoint, keys: { p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) } };
  const subs = readJSON(SUBS_FILE, []).filter(x => x.endpoint !== sub.endpoint);
  subs.push(sub); writeJSON(SUBS_FILE, subs);
  console.log("Підписок тепер:", subs.length);
  const webpush = process.env.VAPID_PRIVATE_KEY ? (await import("web-push")).default : null;
  if (webpush) {
    webpush.setVapidDetails(CONFIG.vapidSubject, CONFIG.vapidPublicKey, process.env.VAPID_PRIVATE_KEY);
    await webpush.sendNotification(sub, JSON.stringify({ title: "Сповіщення увімкнено ✅", body: "Напишу, щойно графік зміниться або вийде графік на завтра.", tag: "svitlo-hello" }), { TTL: 3600 });
  }
}

const mode = process.argv[2];
(mode === "subscribe" ? subscribe() : check()).catch(e => { console.error(e.message); process.exit(1); });
