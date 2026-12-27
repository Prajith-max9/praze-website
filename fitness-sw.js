/* PRAZE gym tracker service worker. It looks after ONE page: fitness.html.

   - Registered with scope ./fitness.html, so it never controls brain.html or
     anything else in this folder. Second Brain keeps its own worker
     (brain-sw.js), its own cache (praze-brain-*) and its own data.
   - Online: always fetches the newest fitness.html (skipping the HTTP cache),
     so an update you publish shows up on the next open. No version number to
     remember to bump.
   - Offline, or when the network takes longer than 4 seconds: serves the copy
     saved on the last successful visit.
   - The page is saved twice: in Cache Storage and in this worker's own small
     IndexedDB. brain-sw.js deletes every cache that isn't its own when it
     updates, so the IndexedDB copy is what keeps PRAZE opening offline after
     a Second Brain update.
   - It never touches the app's saved workouts (IndexedDB "praze"). */

var CACHE = 'praze-fitness-v1';
var PAGE = new URL('./fitness.html', self.location.href).href;
var PAGE_PATH = new URL(PAGE).pathname;
var SLOW_MS = 4000;

/* ---- tiny key/value store, separate from the app's own database ---- */
var DB_NAME = 'praze-fitness-sw';
function db() {
  return new Promise(function (ok, no) {
    var rq = indexedDB.open(DB_NAME, 1);
    rq.onupgradeneeded = function () { rq.result.createObjectStore('kv'); };
    rq.onsuccess = function () { ok(rq.result); };
    rq.onerror = function () { no(rq.error); };
  });
}
function dbSet(key, val) {
  return db().then(function (d) {
    return new Promise(function (ok, no) {
      var tx = d.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(val, key);
      tx.oncomplete = function () { d.close(); ok(); };
      tx.onerror = tx.onabort = function () { d.close(); no(tx.error); };
    });
  });
}
function dbGet(key) {
  return db().then(function (d) {
    return new Promise(function (ok, no) {
      var rq = d.transaction('kv').objectStore('kv').get(key);
      rq.onsuccess = function () { d.close(); ok(rq.result); };
      rq.onerror = function () { d.close(); no(rq.error); };
    });
  });
}

/* Save a fresh copy of the page in both places. Never throws. */
function keep(res) {
  var forCache = res.clone();
  return Promise.all([
    caches.open(CACHE).then(function (c) { return c.put(PAGE, forCache); }).catch(function () {}),
    res.text().then(function (html) { return dbSet('page', html); }).catch(function () {})
  ]);
}

/* The last saved copy: Cache Storage first, then the IndexedDB copy. */
function saved() {
  return caches.open(CACHE).then(function (c) { return c.match(PAGE); })
    .catch(function () {})
    .then(function (hit) {
      if (hit) return hit;
      return dbGet('page').then(function (html) {
        if (!html) return undefined;
        return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }).catch(function () {});
    });
}

function fresh(e) {
  return fetch(PAGE, { cache: 'no-store' }).then(function (res) {
    if (res && res.ok) {
      var saving = keep(res.clone());
      // on a slow connection the reply can arrive after the page was already
      // answered from the saved copy; the save still runs, it just can't extend the event
      try { e.waitUntil(saving); } catch (err) {}
    }
    return res;
  });
}

self.addEventListener('install', function (e) {
  self.skipWaiting();
  // best effort: a failed first save must not block the install
  e.waitUntil(fresh(e).catch(function () {}));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      // only ever delete this app's own old caches; never Second Brain's
      return Promise.all(keys.map(function (k) {
        return (k.indexOf('praze-fitness-') === 0 && k !== CACHE) ? caches.delete(k) : null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  // anything that is not fitness.html goes straight to the network, untouched
  if (url.origin !== self.location.origin || url.pathname !== PAGE_PATH) return;

  var net = fresh(e);
  var slow = new Promise(function (ok) { setTimeout(ok, SLOW_MS, 'slow'); });
  e.respondWith(
    Promise.race([net.catch(function () { return 'down'; }), slow]).then(function (first) {
      if (first && first.ok) return first;                       // newest version
      return saved().then(function (old) { return old || net; }); // offline / slow / server error
    })
  );
});
