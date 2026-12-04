// Service worker ORIONEXA (PWA, 3 déc. 2026).
// - Navigations : network-first (la page servie est toujours fraîche),
//   repli sur le cache hors ligne.
// - Statiques même origine (CSS/JS/images) : cache-first.
// - /api (newsletter, chatbot, données) : JAMAIS mis en cache, réseau seul.
// - Rien d'inter-domaine n'est mis en cache.
const CACHE_NAME = 'orionexa-v2';
const CORE_ASSETS = [
  '/',
  '/manifest.json',
  '/public/css/style.css',
  '/public/js/script.js',
  '/public/js/animations.js',
  '/public/images/icon-192.png',
  '/public/images/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // API (newsletter, chatbot, données) : réseau seul, jamais en cache.
  if (url.pathname.startsWith('/api/')) return;

  // Ressources inter-domaines : réseau seul.
  if (url.origin !== self.location.origin) return;

  // Navigations : network-first, repli cache, sinon page d'accueil en cache.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached || caches.match('/')))
    );
    return;
  }

  // Statiques même origine : cache-first.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
