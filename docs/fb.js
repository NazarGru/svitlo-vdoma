// Акаунти «Світло вдома»: вхід за email і паролем (Firebase Auth) і база (Firestore).
// Спільне для головної сторінки й адмінки. Firebase вантажиться лише тоді, коли потрібен.
// Супер-адмін — акаунт з роллю "super" у базі (її ставлять лише в консолі Firebase).
(() => {
  // Налаштування Firebase лежать у firebase-config.txt: туди вставлено фрагмент коду з консолі Firebase як є.
  let CONFIG = null;
  async function loadConfig() {
    if (CONFIG) return CONFIG;
    const t = await (await fetch("firebase-config.txt?v=1")).text();
    const c = {};
    for (const m of t.matchAll(/(apiKey|authDomain|projectId|storageBucket|messagingSenderId|appId)\s*:\s*["']([^"']+)["']/g)) c[m[1]] = m[2];
    if (!c.apiKey || !c.projectId) throw new Error("Акаунти ще не налаштовані");
    return (CONFIG = c);
  }
  const V = "10.12.2", CDN = `https://www.gstatic.com/firebasejs/${V}/`;
  let ready = null, pending = null;
  const listeners = new Set();
  const state = { user: null, profile: null, loaded: false };

  const ERR = {
    "auth/invalid-credential": "Невірний email або пароль.",
    "auth/wrong-password": "Невірний email або пароль.",
    "auth/user-not-found": "Такого акаунта немає. Зареєструйтесь.",
    "auth/email-already-in-use": "Цей email уже зареєстрований. Увійдіть.",
    "auth/weak-password": "Пароль має бути щонайменше 6 символів.",
    "auth/invalid-email": "Перевірте email.",
    "auth/missing-password": "Введіть пароль.",
    "auth/too-many-requests": "Забагато спроб. Спробуйте за кілька хвилин.",
    "auth/network-request-failed": "Немає зв'язку з інтернетом.",
  };
  const say = e => ERR[e?.code] || "Не вдалося: " + String(e?.message || e).replace(/^Firebase:\s*/, "");

  function init() {
    if (ready) return ready;
    ready = (async () => {
      await loadConfig();
      const [{ initializeApp }, A, F] = await Promise.all([import(CDN + "firebase-app.js"), import(CDN + "firebase-auth.js"), import(CDN + "firebase-firestore.js")]);
      const app = initializeApp(CONFIG);
      const auth = A.getAuth(app), db = F.getFirestore(app);
      auth.languageCode = "uk";
      A.onAuthStateChanged(auth, async u => {
        state.user = u; state.profile = null;
        if (u) {
          try {
            const ref = F.doc(db, "users", u.uid), snap = await F.getDoc(ref);
            if (snap.exists()) state.profile = snap.data();
            else {
              const p = { email: u.email ?? "", name: pending?.name ?? "", phone: pending?.phone ?? "", role: "user", created: F.serverTimestamp() };
              if (pending?.joinCode) p.joinCode = pending.joinCode;
              await F.setDoc(ref, p); state.profile = { ...p, created: new Date() };
            }
            pending = null;
          } catch (e) { console.warn("profile", e); }
        }
        state.loaded = true;
        for (const f of listeners) try { f(state); } catch {}
      });
      return { A, F, auth, db };
    })();
    ready.catch(() => { ready = null; });
    return ready;
  }

  window.SvAcct = {
    state, say,
    async available() { try { await loadConfig(); return true; } catch { return false; } },
    init,
    onChange(f) { listeners.add(f); if (state.loaded) f(state); },
    id: u => (u?.uid ?? "").slice(0, 8).toUpperCase(),
    role: () => state.profile?.role ?? null,
    async signIn(email, pass) { const { A, auth } = await init(); await A.signInWithEmailAndPassword(auth, email.trim(), pass); },
    // Вхід за запрошенням без реєстрації: анонімний акаунт із кодом запрошення; сервер сам дає йому доступ.
    async joinByInvite(code) {
      const { A, auth } = await init();
      pending = { joinCode: code };
      if (auth.currentUser) { const { F, db } = await init(); await F.updateDoc(F.doc(db, "users", auth.currentUser.uid), { joinCode: code }).catch(() => {}); pending = null; return; }
      await A.signInAnonymously(auth);
    },
    // Запрошення (лише супер-адмін): одноразове посилання, яке дає сповіщення без реєстрації.
    async createInvite(data) {
      const { F, db } = await init();
      const code = [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, "0")).join("");
      await F.setDoc(F.doc(db, "invites", code), { ...data, created: F.serverTimestamp(), usedBy: null });
      return code;
    },
    async listInvites() { const { F, db } = await init(); return (await F.getDocs(F.collection(db, "invites"))).docs.map(d => ({ code: d.id, ...d.data() })); },
    async deleteInvite(code) { const { F, db } = await init(); await F.deleteDoc(F.doc(db, "invites", code)); },
    async signUp(email, pass, name, phone) {
      const { A, auth } = await init();
      pending = { name: name.trim().slice(0, 40), phone: phone.trim().slice(0, 20) };
      const c = await A.createUserWithEmailAndPassword(auth, email.trim(), pass);
      try { await A.sendEmailVerification(c.user); } catch {}
    },
    async resend() { const { A, auth } = await init(); if (auth.currentUser) await A.sendEmailVerification(auth.currentUser); },
    async reset(email) { const { A, auth } = await init(); await A.sendPasswordResetEmail(auth, email.trim()); },
    async signOut() { const { A, auth } = await init(); await A.signOut(auth); },
    async refresh() {
      const { F, db, auth } = await init();
      if (!auth.currentUser) return;
      await auth.currentUser.reload().catch(() => {});
      const snap = await F.getDoc(F.doc(db, "users", auth.currentUser.uid)).catch(() => null);
      if (snap?.exists()) state.profile = snap.data();
    },
    async saveProfile(name, phone) {
      const { F, db } = await init();
      await F.updateDoc(F.doc(db, "users", state.user.uid), { name: name.trim().slice(0, 40), phone: phone.trim().slice(0, 20) });
      state.profile = { ...state.profile, name: name.trim(), phone: phone.trim() };
    },
    async saveAddress(p) {
      const { F, db } = await init();
      const address = { streetId: Number(p.streetId), street: String(p.street ?? ""), house: String(p.house), group: String(p.group ?? "") };
      await F.updateDoc(F.doc(db, "users", state.user.uid), { address });
      state.profile = { ...state.profile, address };
    },
    // Заявка на сповіщення: супер-адмін бачить її в адмінці, а сервер повідомляє його в Telegram.
    async apply(on) {
      const { F, db } = await init();
      await F.updateDoc(F.doc(db, "users", state.user.uid), { applied: on ? F.serverTimestamp() : null });
      state.profile = { ...state.profile, applied: on ? new Date() : null };
    },
    // Одноразовий код для прив'язки Telegram: бот отримує його через /start і записує чат в акаунт.
    async telegramLink(bot) {
      const { F, db } = await init();
      // Той самий код, поки бот його не використав: інакше повторне натискання робить старе посилання недійсним.
      let code = state.profile?.tgToken;
      if (!code) {
        code = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, "0")).join("");
        await F.updateDoc(F.doc(db, "users", state.user.uid), { tgToken: code });
        state.profile = { ...state.profile, tgToken: code };
      }
      return `https://t.me/${bot}?start=${code}`;
    },
    // Пристрій акаунта: сюди сервер надсилає сповіщення, якщо в акаунта є преміум.
    async saveDevice(sub, place, deviceId) {
      const { F, db } = await init();
      const j = sub.toJSON();
      await F.setDoc(F.doc(db, "devices", state.user.uid + "_" + deviceId), {
        uid: state.user.uid, endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth },
        streetId: place?.streetId ?? null, house: place?.house ?? null, street: place?.street ?? null, group: place?.group ?? null,
        kind: /iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android" : "ПК",
        updated: F.serverTimestamp(),
      });
    },
    async removeDevice(deviceId) { const { F, db } = await init(); await F.deleteDoc(F.doc(db, "devices", state.user.uid + "_" + deviceId)).catch(() => {}); },
    // Для адмінки (правила бази дозволяють це лише супер-адміну).
    async allUsers() { const { F, db } = await init(); return (await F.getDocs(F.collection(db, "users"))).docs.map(d => ({ uid: d.id, ...d.data() })); },
    async allDevices() { const { F, db } = await init(); return (await F.getDocs(F.collection(db, "devices"))).docs.map(d => ({ key: d.id, ...d.data() })); },
    // Схвалення заявки: преміум на місяць від сьогодні (або від кінця ще не завершеного періоду).
    async decide(uid, approve, until) { const { F, db } = await init(); await F.updateDoc(F.doc(db, "users", uid), approve ? { role: "premium", applied: null, premiumUntil: until ?? null } : { applied: null }); },
    async setUntil(uid, until) { const { F, db } = await init(); await F.updateDoc(F.doc(db, "users", uid), { premiumUntil: until || null }); },
    async setNote(uid, note) { const { F, db } = await init(); await F.updateDoc(F.doc(db, "users", uid), { note: String(note).trim().slice(0, 80) }); },
    // Видаляє профіль і пристрої людини: сповіщення їй більше не йдуть. Сам вхід (email і пароль) лишається,
    // і якщо людина увійде знову, вона з'явиться як новий звичайний користувач.
    async deleteAccount(uid) {
      const { F, db } = await init();
      const devs = await F.getDocs(F.query(F.collection(db, "devices"), F.where("uid", "==", uid)));
      for (const d of devs.docs) await F.deleteDoc(d.ref);
      await F.deleteDoc(F.doc(db, "users", uid));
    },
    async setRole(uid, role) { const { F, db } = await init(); await F.updateDoc(F.doc(db, "users", uid), { role }); },
  };
})();
