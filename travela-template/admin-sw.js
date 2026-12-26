// إشعارات الداشبورد بس - من غير fetch handler، فمبيأثرش على صفحات الموقع ولا بيخزّن حاجة
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener("push", function (e) {
  var d = {};
  try { d = e.data.json(); } catch (err) { /* إشعار من غير بيانات */ }
  e.waitUntil(self.registration.showNotification(d.title || "🆕 حجز جديد", {
    body: d.body || "افتح الداشبورد عشان تشوف التفاصيل.",
    icon: "/img/favicon-192.png",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    requireInteraction: true,
    vibrate: [200, 100, 200],
    dir: "rtl",
    lang: "ar",
  }));
});

self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
    var open = list.filter(function (c) {
      var u = new URL(c.url);
      return /^\/admin(\.html)?\/?$/.test(u.pathname) || (u.hostname.indexOf("admin.") === 0 && u.pathname === "/");
    })[0];
    if (!open) return self.clients.openWindow("/admin");
    open.postMessage("open-bookings");
    return open.focus();
  }));
});
