/**
 * Riesgo de cheques de terceros: el librador en el BCRA y el seguimiento de los rechazados.
 *
 * 1) Librador en el BCRA (solo lectura, no escribe en la planilla).
 *    Consulta la API pública de la Central de Deudores del BCRA para el CUIT del librador:
 *     - Deudas: la situación que informa cada entidad en el último período (1 = normal … 5 = irrecuperable).
 *     - Cheques rechazados: cada cheque rechazado, la causal, si se pagó y si la multa está paga.
 *    Un 404 de la API quiere decir "no hay datos" (sin deudas o sin rechazos informados), no un error.
 *    Cada resultado queda en la caché del script 6 horas: revisar toda la cartera no repite consultas.
 *
 * 2) Seguimiento de cheques rechazados (hoja "Rechazos"): qué se hizo con cada rechazo
 *    (reclamado, reemplazo prometido, reemplazado, cobrado, en legales, incobrable), quién lo sigue,
 *    el próximo paso con su fecha, la multa y lo recuperado, y las novedades con fecha y usuario.
 *    No cambia el cheque en sí: su estado sigue siendo "Rechazado" en Cheques.
 */

const URL_BCRA_DEUDAS = 'https://api.bcra.gob.ar/centraldedeudores/v1.0/Deudas/';
const URL_BCRA_RECHAZADOS = 'https://api.bcra.gob.ar/centraldedeudores/v1.0/Deudas/ChequesRechazados/';
const BCRA_CACHE_SEG = 6 * 3600;
const BCRA_MAX_POR_PEDIDO = 25;   // CUIT nuevos por pedido (2 consultas cada uno, en paralelo)

// ======================= Librador en el BCRA =======================

/** CUIT con dígito verificador correcto (11 dígitos). */
function bcraCuitValido_(cuit) {
  const c = soloDigitos(cuit);
  if (c.length !== 11) return false;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let suma = 0;
  for (let i = 0; i < 10; i++) suma += parseInt(c.charAt(i), 10) * pesos[i];
  let dv = 11 - (suma % 11);
  if (dv === 11) dv = 0;
  if (dv === 10) dv = 9;   // casos especiales: se acepta el 9 (algunos CUIT viejos)
  return dv === parseInt(c.charAt(10), 10);
}

function bcraFechaDma_(s) {
  const t = String(s || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  return m ? m[3] + '/' + m[2] + '/' + m[1] : t;
}

function bcraJson_(res) {
  if (!res) return { estado: 0 };
  const estado = res.getResponseCode();
  if (estado !== 200) return { estado: estado };
  try { return { estado: 200, json: JSON.parse(res.getContentText()) }; } catch (e) { return { estado: -1 }; }
}

/**
 * Arma el resumen del librador a partir de las dos respuestas.
 * nivel: 'riesgo' (rojo), 'atencion' (amarillo), 'ok' (verde) o 'error' (no se pudo consultar).
 */
function bcraResumen_(cuit, deudas, rechazos) {
  const r = { cuit: cuit, nombre: '', nivel: 'ok', motivos: [], consultado: ahoraTexto_(),
    periodo: '', situacion: 0, entidades: 0, deuda: 0, atraso: 0,
    rechazos: { total: 0, sinPagar: 0, montoSinPagar: 0, multasImpagas: 0, ultimo: '', ultimoIso: '' }, detalle: [] };
  const errDeudas = deudas.estado !== 200 && deudas.estado !== 404;
  const errRech = rechazos.estado !== 200 && rechazos.estado !== 404;
  if (errDeudas && errRech) {
    r.nivel = 'error';
    r.motivos.push('El BCRA no respondió (código ' + (deudas.estado || 'sin conexión') + '). Probá de nuevo más tarde.');
    return r;
  }

  // Deudas: el período más nuevo y la peor situación de ese período.
  const resD = deudas.json && deudas.json.results;
  if (resD) {
    r.nombre = String(resD.denominacion || '').trim();
    const periodos = (resD.periodos || []).slice().sort((a, b) => String(b.periodo).localeCompare(String(a.periodo)));
    const ult = periodos[0];
    if (ult) {
      r.periodo = String(ult.periodo || '');
      (ult.entidades || []).forEach(e => {
        r.entidades++;
        r.situacion = Math.max(r.situacion, parseInt(e.situacion, 10) || 0);
        r.deuda += (Number(e.monto) || 0) * 1000;   // la API informa en miles de pesos
        r.atraso = Math.max(r.atraso, Number(e.diasAtrasoPago) || 0);
        if (e.procesoJud || e.situacionJuridica) r.judicial = true;
        if (e.irrecDisposicionTecnica) r.irrecuperable = true;
      });
    }
  }

  // Cheques rechazados: causales → entidades → detalle de cada cheque.
  const resR = rechazos.json && rechazos.json.results;
  if (resR) {
    if (!r.nombre) r.nombre = String(resR.denominacion || '').trim();
    (resR.causales || []).forEach(c => {
      (c.entidades || []).forEach(e => {
        (e.detalle || []).forEach(x => {
          const pagado = !!x.fechaPago;
          // Multa sin pagar: sin fecha de pago y con un estado que lo diga ("IMPAGA", "ADEUDADA", "PENDIENTE").
          const multaImpaga = !x.fechaPagoMulta && /impag|adeud|pendiente|no pag/i.test(String(x.estadoMulta || ''));
          const iso = String(x.fechaRechazo || '').substring(0, 10);
          r.rechazos.total++;
          if (!pagado) { r.rechazos.sinPagar++; r.rechazos.montoSinPagar += Number(x.monto) || 0; }
          if (multaImpaga) r.rechazos.multasImpagas++;
          if (iso > r.rechazos.ultimoIso) { r.rechazos.ultimoIso = iso; r.rechazos.ultimo = bcraFechaDma_(iso); }
          r.detalle.push({ numero: String(x.nroCheque || ''), fecha: bcraFechaDma_(x.fechaRechazo), iso: iso, monto: Number(x.monto) || 0,
            causal: String(c.causal || ''), entidad: String(e.entidad || ''), pago: bcraFechaDma_(x.fechaPago), multa: String(x.estadoMulta || '') });
        });
      });
    });
    r.detalle.sort((a, b) => b.iso.localeCompare(a.iso));
    r.detalle = r.detalle.slice(0, 200);
  }

  // Semáforo.
  const hace12 = Utilities.formatDate(new Date(Date.now() - 365 * 86400000), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const recientes = r.detalle.filter(x => x.iso >= hace12).length;
  if (r.rechazos.sinPagar) r.motivos.push(r.rechazos.sinPagar + ' cheque(s) rechazado(s) sin pagar');
  if (r.situacion >= 3) r.motivos.push('Situación ' + r.situacion + ' en la Central de Deudores');
  if (r.judicial) r.motivos.push('Con proceso judicial o situación jurídica');
  if (r.irrecuperable) r.motivos.push('Deuda irrecuperable por disposición técnica');
  if (r.motivos.length) r.nivel = 'riesgo';
  else {
    if (r.situacion === 2) r.motivos.push('Situación 2 (con seguimiento especial)');
    if (recientes) r.motivos.push(recientes + ' rechazo(s) en los últimos 12 meses (pagados)');
    if (r.rechazos.multasImpagas) r.motivos.push(r.rechazos.multasImpagas + ' multa(s) sin pagar');
    if (r.motivos.length) r.nivel = 'atencion';
  }
  if (!r.motivos.length) {
    r.motivos.push(r.entidades ? 'Situación normal en ' + r.entidades + ' entidad(es) y sin rechazos sin pagar' : 'Sin deudas ni cheques rechazados informados');
  }
  if (errDeudas || errRech) r.incompleto = errDeudas ? 'No se pudo leer la deuda bancaria.' : 'No se pudieron leer los cheques rechazados.';
  return r;
}

/** Consulta varios CUIT a la vez (dos pedidos por CUIT). Devuelve {cuit: resumen}. */
function bcraConsultar_(cuits) {
  const pedidos = [];
  cuits.forEach(c => {
    pedidos.push({ url: URL_BCRA_DEUDAS + c, muteHttpExceptions: true });
    pedidos.push({ url: URL_BCRA_RECHAZADOS + c, muteHttpExceptions: true });
  });
  let respuestas = [];
  try { respuestas = UrlFetchApp.fetchAll(pedidos); } catch (e) { respuestas = []; }
  const out = {};
  const cache = CacheService.getScriptCache();
  cuits.forEach((c, i) => {
    const r = bcraResumen_(c, bcraJson_(respuestas[i * 2]), bcraJson_(respuestas[i * 2 + 1]));
    out[c] = r;
    if (r.nivel !== 'error') { try { cache.put('bcra|' + c, JSON.stringify(r), BCRA_CACHE_SEG); } catch (e) {} }
  });
  return out;
}

/**
 * d.cuits: lista de CUIT (o d.cuit: uno). d.forzar: no usar la caché.
 * Devuelve {ok, resultados: {cuit: resumen}, invalidos: [...], faltan: n}. Si hay muchos CUIT nuevos,
 * consulta BCRA_MAX_POR_PEDIDO y avisa cuántos faltan: la página vuelve a pedir el resto.
 */
function obtenerBcra_(d, u) {
  const lista = (Array.isArray(d.cuits) ? d.cuits : [d.cuit]).map(soloDigitos).filter(Boolean);
  const unicos = lista.filter((c, i) => lista.indexOf(c) === i).slice(0, 500);
  if (!unicos.length) return { ok: false, error: 'Falta el CUIT del librador.' };
  const validos = unicos.filter(bcraCuitValido_);
  const invalidos = unicos.filter(c => !bcraCuitValido_(c));
  const resultados = {};
  let nuevos = validos;
  if (!d.forzar && validos.length) {
    let guardados = {};
    try { guardados = CacheService.getScriptCache().getAll(validos.map(c => 'bcra|' + c)) || {}; } catch (e) {}
    nuevos = [];
    validos.forEach(c => {
      const v = guardados['bcra|' + c];
      if (v) { try { resultados[c] = JSON.parse(v); return; } catch (e) {} }
      nuevos.push(c);
    });
  }
  const ahora = nuevos.slice(0, BCRA_MAX_POR_PEDIDO);
  if (ahora.length) Object.assign(resultados, bcraConsultar_(ahora));
  return { ok: true, resultados: resultados, invalidos: invalidos, faltan: nuevos.length - ahora.length };
}

// ======================= Seguimiento de cheques rechazados =======================

const SHEET_RECHAZOS = 'Rechazos';
const HEADERS_RECHAZOS = [
  'ID', 'Clave Cheque', 'N° de Cheque', 'Tipo', 'Banco Emisor', 'Titular', 'CUIT', 'Importe', 'Moneda', 'Fecha de Pago',
  'Fecha de Rechazo', 'Gestión', 'Responsable', 'Próximo Paso', 'Fecha Próximo Paso', 'Multa', 'Recuperado',
  // Novedades: JSON [{f: "dd/mm/aaaa hh:mm:ss", u: usuario, g: gestión, t: texto}], de la más vieja a la más nueva.
  'Novedades', 'Actualizado', 'Actualizado por', 'Creado', 'Creado por'
];
const GESTIONES_RECHAZO = ['Sin gestionar', 'Reclamado', 'Reemplazo prometido', 'Reemplazado', 'Cobrado', 'En legales', 'Incobrable'];
const RECHAZO_MAX_NOVEDADES = 60;

function obtenerRechazos_(d, u) {
  obtenerHoja_(SHEET_RECHAZOS, HEADERS_RECHAZOS);
  return { ok: true, filas: leerFilas_(SHEET_RECHAZOS, HEADERS_RECHAZOS).filter(f => f['ID']), gestiones: GESTIONES_RECHAZO };
}

/**
 * d: {clave, cheque: {numero, tipo, banco, titular, cuit, importe, moneda, fechaPago}, gestion, responsable,
 *     proximoPaso, fechaProximo (dd/mm/aaaa o ""), fechaRechazo, multa, recuperado, nota}
 * Crea el seguimiento del cheque (clave = la misma que usa la página para el cheque) o lo actualiza.
 * Si cambia la gestión o viene una nota, suma una novedad.
 */
function guardarRechazo_(d, u) {
  const clave = String(d.clave || '').trim().substring(0, 200);
  if (!clave) return { ok: false, error: 'Falta el cheque.' };
  const gestion = String(d.gestion || 'Sin gestionar').trim();
  if (GESTIONES_RECHAZO.indexOf(gestion) < 0) return { ok: false, error: 'Gestión desconocida: ' + gestion };
  const fechaProx = String(d.fechaProximo || '').trim();
  if (fechaProx && !fechaDmaValida_(fechaProx)) return { ok: false, error: 'La fecha del próximo paso va como dd/mm/aaaa.' };
  const fechaRech = String(d.fechaRechazo || '').trim();
  if (fechaRech && !fechaDmaValida_(fechaRech)) return { ok: false, error: 'La fecha del rechazo va como dd/mm/aaaa.' };
  const texto = (v, n) => String(v == null ? '' : v).trim().substring(0, n);
  const importeTxt = v => { const n = importeANumero(v); return n ? tjTexto_(Math.abs(n)) : ''; };
  const nota = texto(d.nota, 1000);
  const ch = d.cheque || {};
  return conLock_(() => {
    const H = HEADERS_RECHAZOS;
    const hoja = obtenerHoja_(SHEET_RECHAZOS, H);
    const filas = leerFilas_(SHEET_RECHAZOS, H);
    const idx = filas.findIndex(f => f['Clave Cheque'] === clave);
    const ahora = ahoraTexto_(), quien = nombreDe_(u);
    const antes = idx >= 0 ? filas[idx] : null;
    const f = antes ? Object.assign({}, antes) : {
      'ID': Utilities.getUuid(), 'Clave Cheque': clave, 'N° de Cheque': texto(ch.numero, 40), 'Tipo': texto(ch.tipo, 30),
      'Banco Emisor': texto(ch.banco, 80), 'Titular': texto(ch.titular, 120), 'CUIT': soloDigitos(ch.cuit).substring(0, 11),
      'Importe': importeTxt(ch.importe), 'Moneda': ch.moneda === 'USD' ? 'USD' : 'Pesos', 'Fecha de Pago': texto(ch.fechaPago, 10),
      'Gestión': 'Sin gestionar', 'Novedades': '[]', 'Creado': ahora, 'Creado por': quien
    };
    let novedades = [];
    try { novedades = JSON.parse(f['Novedades'] || '[]') || []; } catch (e) { novedades = []; }
    const cambioGestion = !antes || antes['Gestión'] !== gestion;
    if (cambioGestion || nota) {
      novedades.push({ f: ahora, u: quien, g: cambioGestion ? gestion : '', t: nota });
      if (novedades.length > RECHAZO_MAX_NOVEDADES) novedades = novedades.slice(-RECHAZO_MAX_NOVEDADES);
    }
    Object.assign(f, {
      'Fecha de Rechazo': fechaRech, 'Gestión': gestion, 'Responsable': texto(d.responsable, 80), 'Próximo Paso': texto(d.proximoPaso, 200),
      'Fecha Próximo Paso': fechaProx, 'Multa': importeTxt(d.multa), 'Recuperado': importeTxt(d.recuperado),
      'Novedades': JSON.stringify(novedades), 'Actualizado': ahora, 'Actualizado por': quien
    });
    const fila = [H.map(h => f[h] == null ? '' : String(f[h]))];
    if (idx >= 0) hoja.getRange(idx + 2, 1, 1, H.length).setNumberFormat('@').setValues(fila);
    else hoja.getRange(hoja.getLastRow() + 1, 1, 1, H.length).setNumberFormat('@').setValues(fila);
    registrar_(u, antes ? 'Seguimiento de rechazo actualizado' : 'Seguimiento de rechazo iniciado',
      'Cheque N° ' + f['N° de Cheque'] + ' · ' + (f['Titular'] || 'sin titular') + ' · ' + gestion + (nota ? ' · ' + nota : ''),
      'cheque N° ' + f['N° de Cheque'], antes ? antes['Gestión'] : '', gestion);
    return { ok: true, fila: f };
  });
}

// ======================= CUIT de cada librador =======================
// Los cheques de terceros casi nunca traen el CUIT (la planilla CH T no lo tiene y la carga por
// comprobante no lo guarda). Acá queda el CUIT de cada librador, por su nombre (Titular): se carga
// una vez y sirve para todos sus cheques. No cambia los cheques.

const SHEET_LIBRADORES = 'Libradores';
const HEADERS_LIBRADORES = ['Clave', 'Titular', 'CUIT', 'Nombre en el BCRA', 'Cargado por', 'Fecha de Carga'];

function obtenerLibradores_(d, u) {
  obtenerHoja_(SHEET_LIBRADORES, HEADERS_LIBRADORES);
  return { ok: true, filas: leerFilas_(SHEET_LIBRADORES, HEADERS_LIBRADORES).filter(f => f['Clave']) };
}

/** d: {titular, cuit, nombreBcra}. cuit vacío = olvidar el CUIT de ese librador. */
function guardarLibrador_(d, u) {
  const titular = String(d.titular || '').trim().substring(0, 150);
  const clave = claveTexto(titular).replace(/\s+/g, ' ');
  if (!clave) return { ok: false, error: 'Falta el nombre del librador.' };
  const cuit = soloDigitos(d.cuit);
  if (cuit && !bcraCuitValido_(cuit)) return { ok: false, error: 'El CUIT ' + cuit + ' no es válido: revisá los números.' };
  return conLock_(() => {
    const H = HEADERS_LIBRADORES;
    const hoja = obtenerHoja_(SHEET_LIBRADORES, H);
    const filas = leerFilas_(SHEET_LIBRADORES, H);
    const idx = filas.findIndex(f => f['Clave'] === clave);
    const antes = idx >= 0 ? filas[idx]['CUIT'] : '';
    if (!cuit) {
      if (idx < 0) return { ok: true };
      const iClave = H.indexOf('Clave');
      eliminarFilasDonde_(SHEET_LIBRADORES, H, f => f[iClave] === clave);
    } else {
      const f = { 'Clave': clave, 'Titular': titular, 'CUIT': cuit, 'Nombre en el BCRA': String(d.nombreBcra || '').trim().substring(0, 150),
        'Cargado por': nombreDe_(u), 'Fecha de Carga': ahoraTexto_() };
      const fila = [H.map(h => String(f[h] || ''))];
      if (idx >= 0) hoja.getRange(idx + 2, 1, 1, H.length).setNumberFormat('@').setValues(fila);
      else hoja.getRange(hoja.getLastRow() + 1, 1, 1, H.length).setNumberFormat('@').setValues(fila);
    }
    registrar_(u, 'CUIT de librador', titular + ' · ' + (cuit || 'sin CUIT'), titular, antes, cuit);
    return { ok: true, clave: clave };
  });
}
