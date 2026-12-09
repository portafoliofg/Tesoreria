// Service worker de bgpsammar.com: solo para "Compartir → Tesorería" desde WhatsApp (u otra app)
// en el celular, con el sitio instalado (manifest.webmanifest, share_target).
//
// El celular manda los archivos con un POST a /compartir. Acá se guardan en la caché del
// navegador (bgp-compartidos/<id>/…) y se abre la página con ?compartido=<id>: index.html los
// lee, entra a Tesorería y se los pasa a la app (pestaña Pedidos), que avisa cuando los recibió.
// Todo lo demás pasa de largo (no se guarda nada del sitio en caché).
var CACHE_COMPARTIDOS = "bgp-compartidos";

self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener("fetch", function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== "POST" || url.origin !== self.location.origin || url.pathname !== "/compartir") return;
  e.respondWith(guardarCompartido(e.request));
});

function guardarCompartido(req) {
  return req.formData().then(function (form) {
    var archivos = form.getAll("archivos").filter(function (f) { return f && typeof f !== "string"; }).slice(0, 20);
    var texto = ["title", "text", "url"].map(function (k) { return form.get(k); })
      .filter(function (v) { return typeof v === "string" && v.trim(); }).join("\n").substring(0, 4000);
    var id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    var meta = { id: id, texto: texto, archivos: [] };
    return caches.open(CACHE_COMPARTIDOS).then(function (cache) {
      var guardados = archivos.map(function (f, i) {
        meta.archivos.push({ nombre: f.name || ("archivo-" + (i + 1)), tipo: f.type || "application/octet-stream" });
        return cache.put("/compartido/" + id + "/" + i, new Response(f, { headers: { "Content-Type": f.type || "application/octet-stream" } }));
      });
      return Promise.all(guardados).then(function () {
        return cache.put("/compartido/" + id + "/meta", new Response(JSON.stringify(meta), { headers: { "Content-Type": "application/json" } }));
      });
    }).then(function () {
      return Response.redirect("/?compartido=" + id, 303);
    });
  }).catch(function () {
    return Response.redirect("/?compartido=error", 303);
  });
}
