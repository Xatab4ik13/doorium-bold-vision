// Push notification handler for PWA service worker
// This file is imported by the vite-plugin-pwa generated service worker

self.addEventListener("push", (event) => {
  if (!event.data) return;

  let payload;
  try {
    payload = event.data.json();
  } catch {
    payload = { title: "Doorium CRM", body: event.data.text() };
  }

  const { title = "Doorium CRM", body, icon, url, tag } = payload;

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: icon || "/favicon.png",
      badge: "/favicon.png",
      tag: tag || "doorium-notification",
      renotify: true,
      data: { url: url || "/login" },
      vibrate: [200, 100, 200],
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const url = event.notification.data?.url || "/login";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      // Не перезагружаем вкладку с несохранённым отчётом или сметой.
      const target = new URL(url, self.location.origin);
      if (target.origin !== self.location.origin) return;
      if (target.searchParams.has("highlight") || target.searchParams.has("open")) {
        const existing = clientList.find(client => client.url === target.href);
        return existing ? existing.focus() : self.clients.openWindow(target.href);
      }
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && "focus" in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      // Open new window
      return self.clients.openWindow(url);
    })
  );
});
