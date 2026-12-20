// Service worker сторінки «Світло вдома»: приймає пуш-сповіщення з сервера і показує їх.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  e.waitUntil((async () => {
    if (d.sched?.group) {
      try { await (await caches.open("svitlo-push")).put("sched-" + d.sched.group, new Response(JSON.stringify(d.sched))); } catch {}
      for (const c of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) c.postMessage("reload");
    }
    await self.registration.showNotification(d.title || "Світло вдома", {
    body: d.body || "Графік оновився",
    tag: d.tag || "svitlo",
    renotify: true,
    icon: "icon-192.png",
    badge: "icon-192.png",
    data: { url: "./" }
  });
  })());
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { if ("focus" in c) { c.postMessage("reload"); return c.focus(); } }
    return self.clients.openWindow("./");
  })());
});

// Сторінки й скрипти завжди беремо свіжі з мережі (GitHub Pages кешує їх до 10 хвилин),
// а збережену копію — лише коли немає інтернету.
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  if (!/\.(html|js|json|txt)$|\/$/.test(url.pathname)) return;
  e.respondWith((async () => {
    const cache = await caches.open("svitlo-pages");
    try {
      const res = await fetch(req, { cache: "no-store" });
      if (res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    } catch {
      return (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true })) || Response.error();
    }
  })());
});
