/* Service worker for the Madarij book: keeps the whole book on the phone so that it opens without a connection. */
var CACHE = 'madarij-book-da5df02c67fa';
var FILES = ["./", "index.html", "app.css", "text.js", "speech.js", "app.js", "book.json", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png"];
// A recording is fetched whole once, kept, and served in the byte ranges the player asks for.
function audio(req, href) {
  return caches.open('madarij-audio').then(function (c) {
    return c.match(href).then(function (hit) {
      if (hit) return hit;
      return fetch(href).then(function (res) {
        if (res.status === 200) c.put(href, res.clone());
        return res;
      });
    });
  }).then(function (res) {
    var m = /bytes=(\d+)-(\d*)/.exec(req.headers.get('range') || '');
    if (!m || res.status !== 200) return res;
    return res.arrayBuffer().then(function (buf) {
      var from = Number(m[1]), to = m[2] ? Math.min(Number(m[2]), buf.byteLength - 1) : buf.byteLength - 1;
      return new Response(buf.slice(from, to + 1), { status: 206, headers: {
        'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Content-Length': String(to - from + 1),
        'Content-Range': 'bytes ' + from + '-' + to + '/' + buf.byteLength } });
    });
  });
}
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('madarij-book-') === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  var url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (/\/audio\/index\.json$/.test(url.pathname)) {   // newest list of recordings first
    e.respondWith(fetch(e.request).then(function (res) {
      if (res.status === 200) { var c2 = res.clone(); caches.open('madarij-audio').then(function (c) { c.put(url.href, c2); }); }
      return res;
    }).catch(function () { return caches.match(url.href); }));
    return;
  }
  if (/\.mp3$/.test(url.pathname)) { e.respondWith(audio(e.request, url.href)); return; }
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(function (hit) {
    return hit || fetch(e.request).then(function (res) {
      if (res && res.ok) { var copy = res.clone(); caches.open(CACHE).then(function (c) { c.put(e.request, copy); }); }
      return res;
    }).catch(function () { return caches.match('./'); });
  }));
});
