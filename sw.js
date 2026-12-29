// SPDX-License-Identifier: AGPL-3.0-only
// sw.js — ZigZag Service Worker
// Strategy: each version is one whole cache, served as it is. Bump CACHE on every
// deploy: that, and nothing else, brings the new files.

const CACHE = 'zigzag-v30';
const SHARED = 'zigzag-shared';   // an image shared to the app, until index.html takes it
const SHELL = [
    './',
    'index.html',
    'js/zigzag.js',
    'js/zigzag-gpu.js',
    'js/zigzag-worker.js',
    'js/landing.js',
    'assets/fonts/besley.woff2',
    'assets/fonts/outfit.woff2',
    'manifest.json',
    'assets/logo.svg',
    ...['01_letter', '02_timetable', '03_manual', '04_form', '05_study', '06_poster'].map(n => `assets/examples/${n}.jpg`),
    'assets/icon-192.png',
    'assets/icon-512.png',
    'assets/icon-maskable-512.png',
];

self.addEventListener('install', e => {
    // past the HTTP cache: a new version must not be filled with the old one's files
    const fresh = SHELL.map(url => new Request(url, { cache: 'reload' }));
    e.waitUntil(caches.open(CACHE).then(c => c.addAll(fresh)));
    self.skipWaiting();
});

self.addEventListener('activate', e => {
    e.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== SHARED).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', e => {
    const url = new URL(e.request.url);
    if (url.origin !== self.location.origin) return;
    if (e.request.method === 'POST' && url.searchParams.has('share')) {
        e.respondWith(receiveShare(e.request));
        return;
    }
    if (e.request.method !== 'GET') return;

    e.respondWith(serve(e.request));
});

/** This version's file. Never one file refreshed alone: a page and its modules
 *  from two versions do not start. */
async function serve(request) {
    const cache = await caches.open(CACHE);
    const navigate = request.mode === 'navigate';          // one page, whatever its query (?shared, ?source=pwa)
    const cached = await cache.match(request, { ignoreSearch: navigate });
    if (cached) return cached;
    const response = await fetch(request);                 // an example photo: kept for offline
    if (response.ok && !navigate) await cache.put(request, response.clone());
    return response;
}

/** The manifest's share_target posts the image here: park it, open the app on it. */
async function receiveShare(request) {
    const file = (await request.formData()).get('image');
    if (file instanceof File) {
        const headers = { 'Content-Type': file.type, 'X-Name': encodeURIComponent(file.name) };
        await (await caches.open(SHARED)).put('shared', new Response(file, { headers }));
    }
    return Response.redirect(new URL('./?shared', self.registration.scope).href, 303);
}
