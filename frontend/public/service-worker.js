const CACHE_NAME = 'groundlink-edu-local-v1';
const APP_SHELL = ['/', '/manifest.webmanifest', '/groundlink-icon.svg', '/service-worker.js', '/maps/chitkara-campus-map.png'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(APP_SHELL.map(path => cache.add(path).catch(() => {})));
    const page = await cache.match('/');
    if (page) {
      const html = await page.text();
      const paths = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)].map(match => match[1]);
      const localPaths = paths.filter(path => {
        try { return new URL(path, self.location.origin).origin === self.location.origin; } catch { return false; }
      });
      await Promise.all(localPaths.map(path => cache.add(path).catch(() => {})));
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('groundlink-edu-') && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/socket.io/')) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    if (request.mode === 'navigate') {
      try {
        const response = await fetch(request);
        if (response.ok) cache.put('/', response.clone());
        return response;
      } catch { return (await cache.match(request)) || (await cache.match('/')); }
    }
    const cached = await cache.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') await cache.put(request, response.clone());
      return response;
    } catch { return Response.error(); }
  })());
});
