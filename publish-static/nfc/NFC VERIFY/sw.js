/*
 * Smart PWD ID — NFC kiosk service worker.
 *
 * Purpose: let the kiosk be installed as an app and still open when the
 * network is down. The app shell is cached; every API call goes straight to
 * the network, because a verification result must never be served from cache.
 *
 * Strategy is network-first with a cache fallback. A kiosk that is pinned to
 * an old build is worse than one that briefly shows an offline notice, so
 * fresh content always wins when the network answers.
 */

const CACHE = "spwd-kiosk-v1";

const SHELL = [
  "./",
  "./index.html",
  "./local-bridge.js",
  "./manifest.json",
  "./icon.svg"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(SHELL).catch(() => undefined))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;

  // Never touch the verification API, Supabase, or anything that is not a
  // simple GET. A cached verification response would be a security problem.
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes("/rest/") || url.pathname.includes("/auth/")) return;

  event.respondWith(
    fetch(request)
      .then(response => {
        if (response && response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put(request, copy)).catch(() => undefined);
        }
        return response;
      })
      .catch(() =>
        caches.match(request).then(hit => {
          if (hit) return hit;
          // A navigation that misses the cache still needs something to show.
          if (request.mode === "navigate") return caches.match("./index.html");
          return Response.error();
        })
      )
  );
});
