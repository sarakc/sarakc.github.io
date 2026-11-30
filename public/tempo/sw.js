// Retires the old offline copy of the timers that lived at /tempo/ (they're now at /tempo-timers/).
// A device that still has the old worker picks this file up on its next visit; it removes the
// old saved copies (tempo-v1 … tempo-v4, never the new tempo-timers-* ones), unregisters itself
// and reloads its pages, which then reach the forward in index.html.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => /^tempo-v\d+$/.test(k)).map((k) => caches.delete(k)));
    await self.registration.unregister();
    const pages = await self.clients.matchAll({ type: "window" });
    for (const page of pages) page.navigate(page.url).catch(() => {});
  })());
});
