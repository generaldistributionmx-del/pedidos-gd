/* Para que carro.html ABRA sin senal. Solo cuida esa pagina: primero intenta
   internet (asi siempre llega la version nueva) y si no hay, usa la guardada.
   No toca Supabase ni las otras pantallas. */
var CAJA = 'gd-carro-1', COSAS = ['carro.html', 'logo-gd.png'];
self.addEventListener('install', function(e){ e.waitUntil(caches.open(CAJA).then(function(c){ return c.addAll(COSAS); })); self.skipWaiting(); });
self.addEventListener('activate', function(e){ e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', function(e){
  var u = new URL(e.request.url);
  if(e.request.method !== 'GET' || u.origin !== location.origin || !/\/(carro\.html|logo-gd\.png)$/.test(u.pathname)) return;
  e.respondWith(fetch(e.request).then(function(r){
    if(r.ok){ var k = r.clone(); caches.open(CAJA).then(function(c){ c.put(u.pathname, k); }); }
    return r;
  }).catch(function(){ return caches.match(u.pathname); }));
});
