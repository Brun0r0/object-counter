/*
 * Offline support: everything is stored on the first visit and served from the
 * cache afterwards. Bump APP_VERSION whenever a file in APP_FILES changes, and
 * ENGINE_VERSION only when OpenCV.js is replaced (it is a 10 MB download).
 */
'use strict';

const APP_VERSION = '3';
const ENGINE_VERSION = '4.12.0';
const PREFIX = 'object-counter-';
const APP_CACHE = `${PREFIX}app-${APP_VERSION}`;
const ENGINE_CACHE = `${PREFIX}opencv-${ENGINE_VERSION}`;

const ENGINE_FILES = ['vendor/opencv.js'];
const APP_FILES = [
  './',
  'index.html',
  'diagnostics.html',
  'manifest.webmanifest',
  'css/app.css',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'js/app.js',
  'js/counter.js',
  'js/diagnostics.js',
  'js/engine.js',
  'js/evaluation.js',
  'js/history.js',
  'js/marked-photo.js',
  'js/opencv-loader.js',
  'js/photo-view.js',
  'js/photo.js',
  'js/tally.js',
  'js/worker.js',
];

async function store(cacheName, files) {
  const cache = await caches.open(cacheName);
  const missing = [];
  for (const file of files) if (!(await cache.match(file))) missing.push(file);
  // "reload" skips the HTTP cache, which could still hold the previous release.
  await cache.addAll(missing.map((file) => new Request(file, { cache: 'reload' })));
}

self.addEventListener('install', (event) => {
  event.waitUntil(Promise.all([store(APP_CACHE, APP_FILES), store(ENGINE_CACHE, ENGINE_FILES)]));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith(PREFIX) && name !== APP_CACHE && name !== ENGINE_CACHE) await caches.delete(name);
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    (async () => {
      const ignoreSearch = request.mode === 'navigate';
      for (const name of [APP_CACHE, ENGINE_CACHE]) {
        const hit = await (await caches.open(name)).match(request, { ignoreSearch });
        if (hit) return hit;
      }
      return fetch(request);
    })()
  );
});
