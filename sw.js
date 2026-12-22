'use strict';

const revision = '2693aea09371b8f33a73f417';
const assets = [{"path":"demo.js","integrity":"sha256-QprMSWjBfQhU434Cj18d1/Nq4CC+R6CR/N5f4jmB45o="},{"path":"icons/apple-touch-icon.png","integrity":"sha256-oECqZA5wJ/KHPw1er0A10oQlKdrpxK0j8/EBxjnOdE4="},{"path":"icons/icon-192.png","integrity":"sha256-ZBc+hp6s/E1lf15iRWpM/aBdUshFjlSjhu1FDpmXKxk="},{"path":"icons/icon-512.png","integrity":"sha256-0juTIRB3Sxfq/NqtjElAMjNgLauE438YjhSP5pMG91E="},{"path":"index.html","integrity":"sha256-twKmDxnlZ/lFFHgXL+ngKWziXaQzqf1791UH4vbs7u8="},{"path":"manifest.webmanifest","integrity":"sha256-msi+y72bur+fJ0veksSGLFj5nb/TVyIvKVKCtk9CVuk="},{"path":"start.js","integrity":"sha256-nkv8/kSTlQi0BbHT/Uhq045C/Tunlx7LcB8wR4uIhr4="},{"path":"styles.css","integrity":"sha256-5EAfuY3qsw8+LU1/IxMq0jntYhxX8xMtjYimO5eXQ/A="}];
const scope = self.registration.scope;
const prefix = 'stock-p04-synthetic:' + encodeURIComponent(scope) + ':';
const cacheName = prefix + revision;
const shell = new URL('index.html', scope).href;
const cachedUrls = new Set(assets.map(({ path }) => new URL(path, scope).href));

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    // Fetch and verify all same-origin files before any version can activate.
    const requests = assets.map(({ path, integrity }) => new Request(new URL(path, scope), {
      cache: 'reload', credentials: 'omit', redirect: 'error', integrity,
    }));
    try {
      const cache = await caches.open(cacheName);
      await cache.addAll(requests);
    } catch (error) {
      await caches.delete(cacheName);
      throw error;
    }
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const identifiers = await caches.keys();
    await Promise.all(identifiers.filter(id => id.startsWith(prefix) && id !== cacheName)
      .map(id => caches.delete(id)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = request.url;
  const isEntry = request.mode === 'navigate' && (url === scope || url === shell);
  if (!isEntry && !cachedUrls.has(url)) return;

  event.respondWith((async () => {
    try {
      // Read only this version. No runtime response is written to CacheStorage.
      const cached = await caches.match(isEntry ? shell : url, { cacheName });
      if (cached) return cached;
    } catch {
      // Storage may be unavailable. Try the original request without caching it.
    }
    return fetch(request);
  })());
});
