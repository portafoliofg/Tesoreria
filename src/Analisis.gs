/**
 * Análisis (vista Análisis): configuración compartida y cotización histórica del dólar.
 *
 * La vista calcula todo en la página con los movimientos, cheques, compromisos y saldos
 * ya cargados; acá solo se guarda su configuración (reglas de clasificación, rubros fijos,
 * presupuesto, saldo a dejar en cuenta y las proyecciones semanales del flujo). Es una sola
 * para todos los usuarios y no pasa por la auditoría: no son datos de la tesorería.
 *
 * Una propiedad del script admite unos 9 KB, así que el JSON se parte en trozos:
 * ANALISIS_CFG_N dice cuántos hay y ANALISIS_CFG_0, _1… los guardan.
 */
const AN_PROP = 'ANALISIS_CFG';
const AN_TROZO = 4000;
const AN_MAX = 120000;

function leerAnalisis_() {
  const p = propiedades_();
  const n = parseInt(p.getProperty(AN_PROP + '_N') || '0', 10) || 0;
  let texto = '';
  for (let i = 0; i < n; i++) texto += p.getProperty(AN_PROP + '_' + i) || '';
  try { return JSON.parse(texto || '{}') || {}; } catch (e) { return {}; }
}

function obtenerAnalisis_(d, u) {
  return { ok: true, config: leerAnalisis_() };
}

/** d.config: objeto completo (reemplaza al anterior). */
function guardarAnalisis_(d, u) {
  const cfg = d && d.config;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { ok: false, error: 'Configuración inválida.' };
  const texto = JSON.stringify(cfg);
  if (texto.length > AN_MAX) return { ok: false, error: 'La configuración de Análisis es demasiado grande: quitá las reglas que no se usen.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    olvidarPropiedades_();
    const p = propiedades_();
    const antes = parseInt(p.getProperty(AN_PROP + '_N') || '0', 10) || 0;
    const n = Math.ceil(texto.length / AN_TROZO);
    for (let i = 0; i < n; i++) p.setProperty(AN_PROP + '_' + i, texto.substring(i * AN_TROZO, (i + 1) * AN_TROZO));
    p.setProperty(AN_PROP + '_N', String(n));
    for (let i = n; i < antes; i++) p.deleteProperty(AN_PROP + '_' + i);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

// ----- Cotización histórica del dólar (para el gasto en dólares) -----
// Promedio mensual de la cotización de venta del oficial, el blue y el MEP de los últimos
// 5 años, de la API pública argentinadatos.com. Se guarda 6 horas.
function dolarHistorico_() {
  const cache = CacheService.getScriptCache();
  const guardado = cache.get('dolar_hist');
  if (guardado) { try { return JSON.parse(guardado); } catch (e) {} }
  const casas = { oficial: 'oficial', blue: 'blue', mep: 'bolsa' };
  const hace = new Date();
  hace.setMonth(hace.getMonth() - 60);
  const desde = Utilities.formatDate(hace, Session.getScriptTimeZone(), 'yyyy-MM');
  const meses = {};
  Object.keys(casas).forEach(k => {
    const res = UrlFetchApp.fetch('https://api.argentinadatos.com/v1/cotizaciones/dolares/' + casas[k], { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return;
    const suma = {}, cuenta = {};
    JSON.parse(res.getContentText() || '[]').forEach(x => {
      const m = String(x.fecha || '').substring(0, 7), v = Number(x.venta);
      if (m < desde || !(v > 0)) return;
      suma[m] = (suma[m] || 0) + v;
      cuenta[m] = (cuenta[m] || 0) + 1;
    });
    Object.keys(suma).forEach(m => { (meses[m] = meses[m] || {})[k] = Math.round(suma[m] / cuenta[m] * 100) / 100; });
  });
  if (!Object.keys(meses).length) return { ok: false, error: 'No se pudo leer la cotización histórica del dólar.' };
  const r = { ok: true, meses: meses, fuente: 'argentinadatos.com' };
  try { cache.put('dolar_hist', JSON.stringify(r), 21600); } catch (e) {}
  return r;
}

// ----- JSON grande en propiedades del script -----
// Una propiedad admite unos 9 KB: el texto se parte en trozos PROP_0, PROP_1… y PROP_N dice cuántos.
function leerJsonTrozos_(prop) {
  const p = propiedades_();
  const n = parseInt(p.getProperty(prop + '_N') || '0', 10) || 0;
  let texto = '';
  for (let i = 0; i < n; i++) texto += p.getProperty(prop + '_' + i) || '';
  try { return JSON.parse(texto || 'null'); } catch (e) { return null; }
}

function guardarJsonTrozos_(prop, valor) {
  const texto = JSON.stringify(valor);
  const p = propiedades_();
  const antes = parseInt(p.getProperty(prop + '_N') || '0', 10) || 0;
  const n = Math.ceil(texto.length / AN_TROZO);
  for (let i = 0; i < n; i++) p.setProperty(prop + '_' + i, texto.substring(i * AN_TROZO, (i + 1) * AN_TROZO));
  p.setProperty(prop + '_N', String(n));
  for (let i = n; i < antes; i++) p.deleteProperty(prop + '_' + i);
}

// ----- Estructura (vista Estructura) -----
// La estructura: los conceptos (alquileres, honorarios, cajas chicas, seguros…) que la página busca en
// los movimientos y cheques, mes a mes, y el tipo de cambio ROFEX de cada mes. La ven y la cambian
// todos los usuarios (antes solo los que tenían acceso a Facturas); cada cambio queda en Auditoría.
// Si nunca se guardó, la página usa la lista inicial.
const ESTR_PROP = 'ESTRUCTURA_CFG';

function obtenerEstructura_(d, u) {
  if (!u) return { ok: false, error: 'Iniciá sesión.' };
  return { ok: true, estructura: leerJsonTrozos_(ESTR_PROP) };
}

/**
 * Precio pizarra promedio de la soja de cada mes ($ por tonelada), de la Cámara Arbitral de Cereales de
 * Rosario (consulta "Precios Promedio" de cac.bcr.com.ar): para pasar el gasto a quintales de soja.
 * d.meses: ['2026-10', ...] (hasta 24). Los meses cerrados quedan guardados (no cambian); el mes en curso
 * es parcial y se guarda 3 horas. Devuelve {ok, soja: [{mes, precio, parcial}], faltan: [meses sin dato]}.
 */
function obtenerSojaPizarra_(d, u) {
  if (!u) return { ok: false, error: 'Iniciá sesión.' };
  const hoy = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
  const meses = (d && d.meses || []).filter(m => /^\d{4}-\d{2}$/.test(m) && m <= hoy).slice(0, 36);
  const props = PropertiesService.getScriptProperties(), cache = CacheService.getScriptCache();
  const res = {}, pedir = [];
  meses.forEach(m => {
    const guardado = m < hoy ? props.getProperty('SOJA_PIZ_' + m) : cache.get('SOJA_PIZ_' + m);
    if (guardado) res[m] = Number(guardado); else pedir.push(m);
  });
  if (pedir.length) {
    const url = m => 'https://www.cac.bcr.com.ar/es/precios-de-pizarra/consultas?product=13&type=average&period=month&year=' +
      m.substring(0, 4) + '&month=' + Number(m.substring(5, 7)) + '&form_id=cms_tweaks_query_form&op=Consultar';
    let resp = [];
    try {
      resp = UrlFetchApp.fetchAll(pedir.map(m => ({ url: url(m), muteHttpExceptions: true, followRedirects: true,
        headers: { 'User-Agent': 'Mozilla/5.0 (Tesoreria)' } })));
    } catch (e) { return { ok: false, error: 'No se pudo consultar la Cámara Arbitral de Rosario: ' + e.message }; }
    pedir.forEach((m, i) => {
      const r = resp[i];
      if (!r || r.getResponseCode() !== 200) return;
      // La tabla trae: Soja | Fecha Desde | Fecha Hasta | Promedio → "$553.857,14"
      const t = r.getContentText().replace(/<[^>]*>/g, ' ');
      const k = t.indexOf('Promedio');
      const mm = k >= 0 ? t.substring(k).match(/\$\s*([\d.]+,\d{1,2})/) : null;
      if (!mm) return;
      const precio = Number(mm[1].replace(/\./g, '').replace(',', '.'));
      if (!(precio > 0)) return;
      res[m] = precio;
      if (m < hoy) props.setProperty('SOJA_PIZ_' + m, String(precio)); else cache.put('SOJA_PIZ_' + m, String(precio), 3 * 3600);
    });
  }
  return { ok: true, soja: meses.filter(m => res[m]).map(m => ({ mes: m, precio: res[m], parcial: m === hoy })),
    faltan: meses.filter(m => !res[m]), fuente: 'Cámara Arbitral de Cereales de Rosario (precio pizarra promedio)' };
}

/** d.estructura: {version, meses, filas: [{nombre, tipo, buscar}], tc: [...], tcBna, tcBnaFecha} */
function guardarEstructura_(d, u) {
  if (!u) return { ok: false, error: 'Iniciá sesión.' };
  const e = d && d.estructura;
  if (!e || typeof e !== 'object' || !Array.isArray(e.filas) || !Array.isArray(e.meses)) return { ok: false, error: 'Estructura inválida.' };
  if (JSON.stringify(e).length > AN_MAX) return { ok: false, error: 'La estructura es demasiado grande.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    olvidarPropiedades_();
    const antes = leerJsonTrozos_(ESTR_PROP);
    guardarJsonTrozos_(ESTR_PROP, e);
    // Solo se anota qué filas se agregaron o quitaron, no cada importe.
    const nombres = x => (x && Array.isArray(x.filas) ? x.filas.map(f => String(f.nombre || '')) : []);
    const a = nombres(antes), b = nombres(e);
    const nuevas = b.filter(n => a.indexOf(n) < 0), quitadas = a.filter(n => b.indexOf(n) < 0);
    if (antes && (nuevas.length || quitadas.length)) {
      registrar_(u, 'Estructura', (nuevas.length ? 'Agregadas: ' + nuevas.join(', ') + '. ' : '') + (quitadas.length ? 'Quitadas: ' + quitadas.join(', ') + '.' : ''), '', '', '');
    }
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}
