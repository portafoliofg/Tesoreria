/**
 * Pedidos — el "chat" de pedidos de pago, depósito y transferencia.
 *
 * Funciona como un chat de WhatsApp: se reenvía (o se arrastra) el PDF que llegó por WhatsApp
 * a la pestaña Pedidos, se escribe el pedido y queda como un mensaje más de la conversación.
 * Después, cuando se paga, se completa a mano el pago (fecha, cuenta, medio, N° de operación y
 * el comprobante del banco) y el pedido pasa a Pagado.
 *
 * Una fila por pedido en la hoja "Pedidos". Los archivos van a Drive, en
 * "Tesorería · Comprobantes" / "Pedidos" / AAAA-MM, y sus datos ({id, nombre, mime}) quedan
 * como JSON en "Archivos" (los del pedido) y "Comprobantes de pago" (los del pago).
 */

const SHEET_PEDIDOS = 'Pedidos';
const HEADERS_PEDIDOS = ['ID', 'N°', 'Fecha', 'Pedido por', 'Texto', 'Tipo', 'Destinatario', 'Moneda', 'Monto', 'Archivos',
  'Estado', 'Fecha de pago', 'Cuenta', 'Medio', 'N° de operación', 'Monto pagado', 'Comprobantes de pago', 'Notas de pago',
  'Pagado por', 'Actualizado', 'Movimiento'];
const TIPOS_PEDIDO = ['Pago', 'Transferencia', 'Depósito', 'Cheque', 'Efectivo', 'Otro'];
const ESTADOS_PEDIDO = ['Pendiente', 'Pagado', 'Anulado'];
const MEDIOS_PAGO_PEDIDO = ['Transferencia', 'Depósito', 'Cheque', 'E-cheq', 'Efectivo', 'Débito', 'Otro'];
const CARPETA_PEDIDOS = 'Pedidos';
const MAX_ARCHIVOS_PEDIDO = 20;

function pdTexto_(v, max) {
  return String(v == null ? '' : v).trim().substring(0, max || 200);
}

/** Lista de archivos guardada como JSON en una celda ("" o algo roto = lista vacía). */
function pdArchivos_(celda) {
  try {
    const a = JSON.parse(String(celda || '') || '[]');
    return Array.isArray(a) ? a.filter(x => x && x.id) : [];
  } catch (e) { return []; }
}

/** "1.234,50", "1234.5" o un número → "1.234,50" ("" si no hay importe). */
function pdMonto_(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  // "850.000" o "1.250.000" (solo puntos de miles) es 850 mil, no 850 con decimales.
  const n = typeof v === 'number' ? v : importeANumero(/^\d{1,3}(\.\d{3})+$/.test(s) ? s.split('.').join('') : s);
  return isFinite(n) && n ? tjTexto_(Math.abs(n)) : '';
}

function pdFila_(o) {
  return HEADERS_PEDIDOS.map(h => o[h] == null ? '' : String(o[h]));
}

/** Busca el pedido por ID. Devuelve {hoja, filas, idx} (idx -1 si no está). */
function pdBuscar_(id) {
  const hoja = obtenerHoja_(SHEET_PEDIDOS, HEADERS_PEDIDOS);
  const filas = leerFilas_(SHEET_PEDIDOS, HEADERS_PEDIDOS);
  return { hoja: hoja, filas: filas, idx: filas.findIndex(f => f['ID'] === id) };
}

function pdEscribir_(hoja, idx, fila) {
  hoja.getRange(idx + 2, 1, 1, HEADERS_PEDIDOS.length).setNumberFormat('@').setValues([pdFila_(fila)]);
}

function pdResumen_(f) {
  return '#' + f['N°'] + ' · ' + (f['Tipo'] || 'Pedido') + (f['Destinatario'] ? ' a ' + f['Destinatario'] : '') +
    (f['Monto'] ? ' · ' + (f['Moneda'] === 'USD' ? 'US$ ' : '$ ') + f['Monto'] : '');
}

function obtenerPedidos_(d, u) {
  obtenerHoja_(SHEET_PEDIDOS, HEADERS_PEDIDOS);
  return {
    ok: true, filas: leerFilas_(SHEET_PEDIDOS, HEADERS_PEDIDOS),
    tipos: TIPOS_PEDIDO, medios: MEDIOS_PAGO_PEDIDO
  };
}

/** d: {texto, tipo, destinatario, moneda, monto}. Los archivos se suben después, de a uno (subirArchivoPedido). */
function crearPedido_(d, u) {
  const texto = pdTexto_(d.texto, 4000);
  if (!texto && !d.conArchivos) return { ok: false, error: 'Escribí el pedido o adjuntá un archivo.' };
  return conLock_(() => {
    const hoja = obtenerHoja_(SHEET_PEDIDOS, HEADERS_PEDIDOS);
    const filas = leerFilas_(SHEET_PEDIDOS, HEADERS_PEDIDOS);
    const n = filas.reduce((m, f) => Math.max(m, parseInt(f['N°'], 10) || 0), 0) + 1;
    const ahora = ahoraTexto_();
    const fila = {
      'ID': Utilities.getUuid(), 'N°': String(n), 'Fecha': ahora, 'Pedido por': nombreDe_(u), 'Texto': texto,
      'Tipo': TIPOS_PEDIDO.indexOf(d.tipo) >= 0 ? d.tipo : 'Pago', 'Destinatario': pdTexto_(d.destinatario, 120),
      'Moneda': d.moneda === 'USD' ? 'USD' : 'Pesos', 'Monto': pdMonto_(d.monto), 'Archivos': '[]',
      'Estado': 'Pendiente', 'Comprobantes de pago': '[]', 'Actualizado': ahora
    };
    hoja.getRange(hoja.getLastRow() + 1, 1, 1, HEADERS_PEDIDOS.length).setNumberFormat('@').setValues([pdFila_(fila)]);
    registrar_(u, 'Pedido nuevo', pdResumen_(fila) + (texto ? ' · ' + texto.substring(0, 120) : ''), fila['ID'], '', '');
    return { ok: true, pedido: fila };
  });
}

/**
 * d: {id, rol: 'pedido'|'pago', nombre, mime, base64}. Guarda el archivo en Drive y lo suma
 * a "Archivos" (rol pedido) o a "Comprobantes de pago" (rol pago).
 */
function subirArchivoPedido_(d, u) {
  const id = pdTexto_(d.id, 60);
  if (!id) return { ok: false, error: 'Falta el pedido.' };
  const base64 = String(d.base64 || '');
  if (!base64) return { ok: false, error: 'No llegó el archivo.' };
  const bytes = Utilities.base64Decode(base64);
  if (bytes.length > MAX_BYTES_COMPROBANTE) return { ok: false, error: 'El archivo supera los 25 MB.' };
  const col = d.rol === 'pago' ? 'Comprobantes de pago' : 'Archivos';
  const previo = pdBuscar_(id);
  if (previo.idx < 0) return { ok: false, error: 'No se encontró el pedido. Tocá Actualizar.' };
  if (pdArchivos_(previo.filas[previo.idx][col]).length >= MAX_ARCHIVOS_PEDIDO) return { ok: false, error: 'El pedido ya tiene demasiados archivos.' };

  const hash = pdHash_(bytes);
  if (pdArchivos_(previo.filas[previo.idx][col]).some(a => a.h === hash)) return { ok: false, error: 'Ese archivo ya está en el pedido.' };
  // Comprobante de pago que ya está en Drive como comprobante del movimiento: se usa ese archivo.
  let reusado = null;
  if (d.rol === 'pago') {
    const pv = previo.filas[previo.idx];
    const movs = leerFilas_(SHEET_TRANSFERENCIAS, HEADERS_TRANSFERENCIAS);
    const k = pv['Movimiento'] ? movs.findIndex(m => m['N° Interno'] === pv['Movimiento']) : pdIndiceMovimiento_(pv, movs, {});
    const idMov = k >= 0 ? movs[k]['Comprobante'] : '';
    if (idMov && pdHashArchivo_(idMov) === hash) { try { reusado = DriveApp.getFileById(idMov); } catch (e) {} }
    if (reusado && pdArchivos_(pv[col]).some(a => a.id === idMov)) return { ok: false, error: 'Ese archivo ya está en el pedido.' };
  }

  let archivo, nombre;
  if (reusado) {
    archivo = reusado;
    nombre = reusado.getName();
  } else {
    const mes = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
    const carpeta = subcarpeta_(subcarpeta_(carpetaRaiz_(), CARPETA_PEDIDOS), mes);
    const nPedido = previo.filas[previo.idx]['N°'];
    nombre = nombreLibre_(carpeta, nombreSeguro_('Pedido ' + nPedido + (d.rol === 'pago' ? ' - pago - ' : ' - ') + (d.nombre || 'archivo')));
    archivo = carpeta.createFile(Utilities.newBlob(bytes, String(d.mime || 'application/octet-stream'), nombre));
    archivo.setDescription('Pedido #' + nPedido + ' · cargado por ' + nombreDe_(u) + ' el ' + ahoraTexto_());
  }
  const dato = { id: archivo.getId(), nombre: pdTexto_(d.nombre || nombre, 160), mime: String(d.mime || ''), h: hash };
  if (reusado) dato.mov = 1;

  return conLock_(() => {
    const b = pdBuscar_(id);
    if (b.idx < 0) { if (!reusado) { try { archivo.setTrashed(true); } catch (e) {} } return { ok: false, error: 'No se encontró el pedido. Tocá Actualizar.' }; }
    let f = Object.assign({}, b.filas[b.idx]);
    const lista = pdArchivos_(f[col]);
    lista.push(dato);
    f[col] = JSON.stringify(lista);
    f['Actualizado'] = ahoraTexto_();
    pdEscribir_(b.hoja, b.idx, f);
    registrar_(u, d.rol === 'pago' ? 'Pedido: comprobante de pago' : 'Pedido: archivo', pdResumen_(f) + ' · ' + nombre +
      (reusado ? ' (el mismo archivo del movimiento)' : ''), id, '', { 'Archivo': nombre, 'ID': dato.id });
    if (d.rol === 'pago') f = pdAlMovimiento_(f, b.idx, u);
    return { ok: true, pedido: f, archivo: dato };
  });
}

/**
 * Después de un cambio en el pago: si el pedido ya tiene movimiento y a ese movimiento le falta
 * el comprobante, se lo pone; si no tiene movimiento, lo busca. Devuelve el pedido actualizado.
 */
function pdAlMovimiento_(f, idx, u) {
  if (f['Estado'] !== 'Pagado') return f;
  if (!f['Movimiento']) {
    const c = pdVincularMovimientos_([f['ID']], u);
    return c.length ? c[0] : f;
  }
  const comps = pdArchivos_(f['Comprobantes de pago']);
  if (!comps.length) return f;
  const hojaMov = obtenerHoja_(SHEET_TRANSFERENCIAS, HEADERS_TRANSFERENCIAS);
  const fila = buscarFila_(hojaMov, COL_INTERNO, v => v === f['Movimiento']);
  if (fila && !String(hojaMov.getRange(fila, COL_COMPROBANTE_TRANS + 1).getDisplayValue()).trim()) {
    hojaMov.getRange(fila, COL_COMPROBANTE_TRANS + 1).setNumberFormat('@').setValue(comps[0].id);
  }
  return f;
}

/** d: {id, archivo (ID de Drive)}: lo saca del pedido y lo manda a la papelera de Drive. */
function quitarArchivoPedido_(d, u) {
  const id = pdTexto_(d.id, 60), arch = pdTexto_(d.archivo, 120);
  if (!id || !arch) return { ok: false, error: 'Falta el archivo.' };
  return conLock_(() => {
    const b = pdBuscar_(id);
    if (b.idx < 0) return { ok: false, error: 'No se encontró el pedido. Tocá Actualizar.' };
    const f = Object.assign({}, b.filas[b.idx]);
    let quitado = null;
    ['Archivos', 'Comprobantes de pago'].forEach(col => {
      const lista = pdArchivos_(f[col]);
      const resto = lista.filter(a => a.id !== arch);
      if (resto.length !== lista.length) { quitado = lista.find(a => a.id === arch); f[col] = JSON.stringify(resto); }
    });
    if (!quitado) return { ok: false, error: 'Ese archivo no está en el pedido.' };
    f['Actualizado'] = ahoraTexto_();
    pdEscribir_(b.hoja, b.idx, f);
    // Si el archivo vino del movimiento (Carga), sigue siendo de él: solo se saca del pedido. Si se
    // subió en el pedido, se saca también del movimiento que lo usaba y va a la papelera.
    if (!quitado.mov) {
      const hojaMov = hoja_(SHEET_TRANSFERENCIAS);
      if (hojaMov && hojaMov.getLastRow() > 1) {
        const col = hojaMov.getRange(2, COL_COMPROBANTE_TRANS + 1, hojaMov.getLastRow() - 1, 1).getDisplayValues();
        col.forEach((v, i) => { if (String(v[0]).trim() === arch) hojaMov.getRange(i + 2, COL_COMPROBANTE_TRANS + 1).setValue(''); });
      }
      try { const a = DriveApp.getFileById(arch); if (dentroDeCarpetaRaiz_(a)) a.setTrashed(true); } catch (e) {}
    }
    registrar_(u, 'Pedido: archivo quitado', pdResumen_(f) + ' · ' + quitado.nombre, id, quitado.nombre, '');
    return { ok: true, pedido: f };
  });
}

/** d: {id, cambios: {texto, tipo, destinatario, moneda, monto}}. */
function actualizarPedido_(d, u) {
  const id = pdTexto_(d.id, 60);
  const c = d.cambios || {};
  if (!id) return { ok: false, error: 'Falta el pedido.' };
  return conLock_(() => {
    const b = pdBuscar_(id);
    if (b.idx < 0) return { ok: false, error: 'No se encontró el pedido. Tocá Actualizar.' };
    const antes = b.filas[b.idx];
    const f = Object.assign({}, antes);
    if ('texto' in c) f['Texto'] = pdTexto_(c.texto, 4000);
    if ('tipo' in c && TIPOS_PEDIDO.indexOf(c.tipo) >= 0) f['Tipo'] = c.tipo;
    if ('destinatario' in c) f['Destinatario'] = pdTexto_(c.destinatario, 120);
    if ('moneda' in c) f['Moneda'] = c.moneda === 'USD' ? 'USD' : 'Pesos';
    if ('monto' in c) f['Monto'] = pdMonto_(c.monto);
    f['Actualizado'] = ahoraTexto_();
    pdEscribir_(b.hoja, b.idx, f);
    registrar_(u, 'Pedido editado', pdResumen_(f), id, pdResumen_(antes), pdResumen_(f));
    return { ok: true, pedido: f };
  });
}

/**
 * Completa el pago. d: {id, fecha (dd/mm/aaaa), cuenta, medio, operacion, monto, notas}.
 * El pedido pasa a Pagado (los comprobantes del banco se suben aparte con rol "pago").
 */
function registrarPagoPedido_(d, u) {
  const id = pdTexto_(d.id, 60);
  if (!id) return { ok: false, error: 'Falta el pedido.' };
  const fecha = pdTexto_(d.fecha, 10);
  if (!/^\d{2}\/\d{2}\/\d{4}$/.test(fecha) || !fechaDmaValida_(fecha)) return { ok: false, error: 'La fecha del pago va como dd/mm/aaaa.' };
  return conLock_(() => {
    const b = pdBuscar_(id);
    if (b.idx < 0) return { ok: false, error: 'No se encontró el pedido. Tocá Actualizar.' };
    const f = Object.assign({}, b.filas[b.idx]);
    const antes = f['Estado'];
    f['Estado'] = 'Pagado';
    f['Fecha de pago'] = fecha;
    f['Cuenta'] = pdTexto_(d.cuenta, 160);
    f['Medio'] = MEDIOS_PAGO_PEDIDO.indexOf(d.medio) >= 0 ? d.medio : '';
    f['N° de operación'] = pdTexto_(d.operacion, 60);
    f['Monto pagado'] = pdMonto_(d.monto) || f['Monto'];
    f['Notas de pago'] = pdTexto_(d.notas, 1000);
    f['Pagado por'] = nombreDe_(u);
    f['Actualizado'] = ahoraTexto_();
    pdEscribir_(b.hoja, b.idx, f);
    registrar_(u, 'Pedido pagado', pdResumen_(f) + ' · ' + fecha + (f['Cuenta'] ? ' · ' + f['Cuenta'] : '') +
      (f['Monto pagado'] ? ' · ' + f['Monto pagado'] : ''), id, antes, 'Pagado');
    return { ok: true, pedido: pdAlMovimiento_(f, b.idx, u) };
  });
}

/** d: {id, estado: Pendiente|Anulado}. Volver a Pendiente borra los datos del pago (no los comprobantes). */
function cambiarEstadoPedido_(d, u) {
  const id = pdTexto_(d.id, 60);
  const estado = String(d.estado || '');
  if (!id) return { ok: false, error: 'Falta el pedido.' };
  if (estado !== 'Pendiente' && estado !== 'Anulado') return { ok: false, error: 'Estado no válido.' };
  return conLock_(() => {
    const b = pdBuscar_(id);
    if (b.idx < 0) return { ok: false, error: 'No se encontró el pedido. Tocá Actualizar.' };
    const f = Object.assign({}, b.filas[b.idx]);
    const antes = f['Estado'];
    f['Estado'] = estado;
    if (estado === 'Anulado') f['Movimiento'] = '';
    if (estado === 'Pendiente') ['Fecha de pago', 'Cuenta', 'Medio', 'N° de operación', 'Monto pagado', 'Notas de pago', 'Pagado por', 'Movimiento'].forEach(h => { f[h] = ''; });
    f['Actualizado'] = ahoraTexto_();
    pdEscribir_(b.hoja, b.idx, f);
    registrar_(u, estado === 'Anulado' ? 'Pedido anulado' : 'Pedido reabierto', pdResumen_(f), id, antes, estado);
    return { ok: true, pedido: f };
  });
}

/** Para verComprobante_: true si el archivo es de algún pedido. */
function archivoDePedido_(id) {
  if (!hoja_(SHEET_PEDIDOS)) return false;
  return leerFilas_(SHEET_PEDIDOS, HEADERS_PEDIDOS).some(f =>
    pdArchivos_(f['Archivos']).some(a => a.id === id) || pdArchivos_(f['Comprobantes de pago']).some(a => a.id === id));
}


// ======================= Comprobante del pago ↔ movimiento =======================
// El pago de un pedido es un egreso de la hoja Transferencias (cargado en Carga, desde el
// extracto o la planilla). Cuando se encuentra ese movimiento, su columna Comprobante apunta al
// MISMO archivo de Drive del pedido (nunca se copia), y el pedido guarda en "Movimiento" su
// N° Interno. Al revés también: si el movimiento ya tenía comprobante y el pedido no, el pedido
// usa ese archivo. Y si en Carga se sube un PDF idéntico (mismo hash) al del pedido, se reusa.

/** Hash del contenido, para reconocer el mismo PDF subido dos veces. */
function pdHash_(bytes) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, bytes));
}

function pdHashArchivo_(id) {
  try { return pdHash_(DriveApp.getFileById(id).getBlob().getBytes()); } catch (e) { return ''; }
}

function pdDigitos_(s) { return String(s || '').replace(/\D/g, ''); }

function pdMsFecha_(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(s || '').trim());
  return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : 0;
}

/**
 * Índice (en movs) del egreso que corresponde al pago del pedido, o -1. Mismo importe y moneda,
 * hasta 4 días de diferencia; desempata el N° de operación y la cuenta. Si quedan dos
 * igual de buenos no elige ninguno (mejor sin vincular que vincular mal).
 */
function pdIndiceMovimiento_(f, movs, tomados) {
  const monto = Math.abs(importeANumero(f['Monto pagado'] || f['Monto'] || ''));
  const tf = pdMsFecha_(f['Fecha de pago']);
  if (!monto || !tf) return -1;
  const moneda = f['Moneda'] === 'USD' ? 'USD' : 'Pesos';
  let cand = [];
  movs.forEach((m, i) => {
    if (tomados[m['N° Interno']] || m['Condición'] !== 'Egreso') return;
    if ((m['Moneda'] === 'USD' ? 'USD' : 'Pesos') !== moneda) return;
    if (Math.abs(Math.abs(importeANumero(m['Monto'])) - monto) >= 0.5) return;
    const tm = pdMsFecha_(m['Fecha del Movimiento']);
    const dias = tm ? Math.abs(tm - tf) / 86400000 : 99;
    if (dias > 4) return;
    cand.push({ i: i, dias: dias, m: m });
  });
  if (!cand.length) return -1;
  const op = pdDigitos_(f['N° de operación']);
  if (op.length >= 4) {
    const conOp = cand.filter(c => { const r = pdDigitos_(c.m['N° de Referencia']); return r.length >= 4 && (r === op || r.endsWith(op) || op.endsWith(r)); });
    if (conOp.length === 1) return conOp[0].i;
    if (conOp.length > 1) cand = conOp;
  }
  const cta = pdDigitos_(f['Cuenta']);
  if (cta) {
    const conCta = cand.filter(c => { const n = pdDigitos_(c.m['N° de Cuenta']); return n && cta.indexOf(n) >= 0; });
    if (conCta.length) cand = conCta;
  }
  cand.sort((a, b) => a.dias - b.dias);
  if (cand.length > 1 && cand[1].dias === cand[0].dias) return -1;
  return cand[0].i;
}

/**
 * Vincula los pedidos pagados que todavía no tienen movimiento (o solo los de `ids`). Llamar
 * dentro de conLock_. Devuelve los pedidos que cambiaron.
 */
function pdVincularMovimientos_(ids, u) {
  if (!hoja_(SHEET_PEDIDOS)) return [];
  const hojaPd = obtenerHoja_(SHEET_PEDIDOS, HEADERS_PEDIDOS);
  const pedidos = leerFilas_(SHEET_PEDIDOS, HEADERS_PEDIDOS);
  const pend = pedidos.map((f, i) => ({ f: f, i: i })).filter(x => x.f['Estado'] === 'Pagado' && !x.f['Movimiento'] &&
    (!ids || ids.indexOf(x.f['ID']) >= 0));
  if (!pend.length) return [];
  const hojaMov = obtenerHoja_(SHEET_TRANSFERENCIAS, HEADERS_TRANSFERENCIAS);
  const movs = leerFilas_(SHEET_TRANSFERENCIAS, HEADERS_TRANSFERENCIAS);
  const tomados = {};
  pedidos.forEach(f => { if (f['Movimiento']) tomados[f['Movimiento']] = true; });
  const cambiados = [];
  pend.forEach(x => {
    const k = pdIndiceMovimiento_(x.f, movs, tomados);
    if (k < 0) return;
    const m = movs[k];
    const f = Object.assign({}, x.f);
    const comps = pdArchivos_(f['Comprobantes de pago']);
    let detalle = '';
    if (!m['Comprobante'] && comps.length) {
      hojaMov.getRange(k + 2, COL_COMPROBANTE_TRANS + 1).setNumberFormat('@').setValue(comps[0].id);
      m['Comprobante'] = comps[0].id;
      detalle = 'el movimiento usa el comprobante del pedido';
    } else if (m['Comprobante'] && !comps.length) {
      let nombre = 'Comprobante del movimiento ' + m['N° Interno'], mime = '';
      try { const a = DriveApp.getFileById(m['Comprobante']); nombre = a.getName(); mime = a.getMimeType(); } catch (e) {}
      f['Comprobantes de pago'] = JSON.stringify([{ id: m['Comprobante'], nombre: nombre, mime: mime, mov: 1 }]);
      detalle = 'el pedido usa el comprobante del movimiento';
    }
    tomados[m['N° Interno']] = true;
    f['Movimiento'] = m['N° Interno'];
    f['Actualizado'] = ahoraTexto_();
    pdEscribir_(hojaPd, x.i, f);
    registrar_(u, 'Pedido vinculado a movimiento', pdResumen_(f) + ' → movimiento N° ' + m['N° Interno'] + (detalle ? ' · ' + detalle : ''),
      f['ID'], '', m['N° Interno']);
    cambiados.push(f);
  });
  return cambiados;
}

/** Después de guardar movimientos: nunca corta ni cambia la respuesta del guardado. */
function pdVincularEnSilencio_(u) {
  try { conLock_(() => pdVincularMovimientos_(null, u).length, true); } catch (e) { Logger.log('Pedidos ↔ movimientos: ' + e.message); }
}

/**
 * Para subirComprobante_ (Carga): si el mismo archivo ya está como comprobante de un pedido,
 * devuelve ese archivo de Drive para no guardarlo dos veces.
 */
function pdArchivoIgual_(hash) {
  if (!hash || !hoja_(SHEET_PEDIDOS)) return null;
  let igual = null;
  // Los comprobantes de antes de guardar el hash se revisan solo si el pago es de los últimos 60 días.
  const desde = Date.now() - 60 * 86400000;
  leerFilas_(SHEET_PEDIDOS, HEADERS_PEDIDOS).some(f => pdArchivos_(f['Comprobantes de pago']).some(a => {
    const h = a.h || (pdMsFecha_(f['Fecha de pago']) >= desde ? pdHashArchivo_(a.id) : '');
    if (h === hash) { try { igual = DriveApp.getFileById(a.id); } catch (e) { igual = null; } }
    return !!igual;
  }));
  return igual;
}


/**
 * subirComprobante_ (Carga) le puso comprobante a movimientos: el pedido vinculado a alguno de
 * ellos que no tenga comprobante de pago usa ese mismo archivo. Llamar dentro de conLock_.
 */
function pdComprobanteDesdeMovimiento_(internos, idArchivo, nombre, mime) {
  if (!hoja_(SHEET_PEDIDOS) || !internos.length) return;
  const hoja = obtenerHoja_(SHEET_PEDIDOS, HEADERS_PEDIDOS);
  leerFilas_(SHEET_PEDIDOS, HEADERS_PEDIDOS).forEach((f, i) => {
    if (!f['Movimiento'] || internos.indexOf(f['Movimiento']) < 0) return;
    const comps = pdArchivos_(f['Comprobantes de pago']);
    if (comps.some(a => a.id === idArchivo) || comps.length) return;
    const g = Object.assign({}, f, { 'Comprobantes de pago': JSON.stringify([{ id: idArchivo, nombre: nombre, mime: mime, mov: 1 }]), 'Actualizado': ahoraTexto_() });
    pdEscribir_(hoja, i, g);
  });
}

// ======================= Atajo del iPhone =======================
// En iPhone una página web no puede aparecer en "Compartir". En su lugar, un Atajo de Apple
// ("Tesorería", en la hoja de compartir) manda el PDF y el texto del pedido directo acá, con un
// POST a la dirección de la app (doPost, accion "pedidoAtajo"). Para saber quién lo manda, cada
// usuario genera en Pedidos una clave personal; se guarda solo su hash (Propiedades del script,
// ATAJO_<id de usuario>). Generar una nueva invalida la anterior.
const PROP_ATAJO = 'ATAJO_';
const URL_APP_RESPALDO = 'https://script.google.com/macros/s/AKfycbzHN2YsUy94lXMT0RcSLfnuXQzx9j9ov4MleXNQhyPAKr7-tEwLIGEmnYcKaeA7pmh2IQ/exec';

function pdHashAtajo_(clave) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'atajo|' + String(clave || '').trim(), Utilities.Charset.UTF_8));
}

function pdUrlApp_() {
  try { const u = ScriptApp.getService().getUrl(); if (u && /\/exec$/.test(u)) return u; } catch (e) {}
  return URL_APP_RESPALDO;
}

/** ¿Tiene clave el usuario? Y la dirección que va en el Atajo. */
function estadoAtajo_(d, u) {
  return { ok: true, tiene: !!propiedades_().getProperty(PROP_ATAJO + u['ID']), url: pdUrlApp_() };
}

/** d.quitar: borra la clave. Si no, genera una nueva (se muestra una sola vez). */
function claveAtajo_(d, u) {
  const p = propiedades_();
  if (d && d.quitar) {
    p.deleteProperty(PROP_ATAJO + u['ID']);
    registrar_(u, 'Atajo del iPhone', 'Clave del atajo quitada', u['ID'], '', '');
    return { ok: true, tiene: false, url: pdUrlApp_() };
  }
  const clave = (Utilities.getUuid() + Utilities.getUuid()).split('-').join('').substring(0, 40);
  p.setProperty(PROP_ATAJO + u['ID'], pdHashAtajo_(clave));
  registrar_(u, 'Atajo del iPhone', 'Clave del atajo generada', u['ID'], '', '');
  return { ok: true, tiene: true, clave: clave, url: pdUrlApp_() };
}

function pdUsuarioDeClave_(clave) {
  const c = String(clave || '').trim();
  if (c.length < 20) return null;
  const hash = pdHashAtajo_(c);
  const props = propiedades_();
  return leerUsuarios_().find(x => x['Activo'] === 'Sí' && props.getProperty(PROP_ATAJO + x['ID']) === hash) || null;
}

/** Tipo y monto del texto ("Transferir $ 850.000…", "Depositar U$S 2.000"), como en la pantalla. */
function pdLeerTexto_(t) {
  const n = claveTexto(t);
  let tipo = 'Pago';
  if (n.indexOf('deposit') >= 0) tipo = 'Depósito';
  else if (n.indexOf('transfer') >= 0) tipo = 'Transferencia';
  else if (/e-?cheq|cheque/.test(n)) tipo = 'Cheque';
  else if (n.indexOf('efectivo') >= 0) tipo = 'Efectivo';
  const m = /(u\$s|us\$|usd|\$)\s*(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)/i.exec(String(t || ''));
  return { tipo: tipo, monto: m ? m[2] : '', moneda: m && /u/i.test(m[1]) ? 'USD' : 'Pesos' };
}

/** Tipo de archivo por sus primeros bytes (el Atajo no siempre manda la extensión). */
function pdMimeDeBytes_(bytes) {
  const b = i => (bytes[i] + 256) % 256;
  if (bytes.length > 4 && b(0) === 0x25 && b(1) === 0x50 && b(2) === 0x44 && b(3) === 0x46) return { mime: 'application/pdf', ext: '.pdf' };
  if (bytes.length > 3 && b(0) === 0xFF && b(1) === 0xD8) return { mime: 'image/jpeg', ext: '.jpg' };
  if (bytes.length > 4 && b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4E && b(3) === 0x47) return { mime: 'image/png', ext: '.png' };
  if (bytes.length > 12 && b(4) === 0x66 && b(5) === 0x74 && b(6) === 0x79 && b(7) === 0x70) return { mime: 'image/heic', ext: '.heic' };
  return { mime: 'application/octet-stream', ext: '' };
}

/** Nombre de campo comparable: "Texto ", "TEXTO", "Base 64" → "texto", "base64". */
function pdClaveCampo_(k) {
  return claveTexto(k).replace(/[^a-z0-9]/g, '');
}

/** Valor de un campo del Atajo como texto (un número, una lista o un diccionario también sirven). */
function pdValorCampo_(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(pdValorCampo_).filter(Boolean).join('\n');
  return '';
}

/**
 * Los campos del Atajo sin depender de cómo se escribieron los nombres (el teclado del iPhone
 * pone mayúscula a la primera letra: "Texto", "Base64"). Si el archivo vino en un campo con
 * otro nombre, se reconoce por ser un texto largo en base64.
 */
function pdCamposAtajo_(r) {
  const d = {};
  Object.keys(r || {}).forEach(k => {
    const n = pdClaveCampo_(k);
    const v = pdValorCampo_(r[k]);
    if (n === 'clave' || n === 'key') d.clave = v;
    else if (n === 'texto' || n === 'text' || n === 'pedido' || n === 'mensaje') d.texto = v;
    else if (n === 'nombre' || n === 'name' || n === 'archivo') d.nombre = v;
    else if (n === 'base64' || n === 'base' || n === 'pdf' || n === 'file') d.base64 = v;
  });
  if (!d.base64) {
    Object.keys(r || {}).forEach(k => {
      const v = pdValorCampo_(r[k]).replace(/\s+/g, '');
      if (!d.base64 && v.length > 200 && /^[A-Za-z0-9+\/=_-]+$/.test(v)) d.base64 = v;
    });
  }
  return d;
}

/** "accion, clave, Texto (vacío), base64 (12.345 letras)": para el aviso cuando falta algo. */
function pdDescribirCampos_(r) {
  return Object.keys(r || {}).map(k => {
    const v = r[k];
    if (pdClaveCampo_(k) === 'clave' || pdClaveCampo_(k) === 'accion') return k;
    if (v != null && typeof v === 'object' && !Array.isArray(v)) return k + ' (diccionario)';
    const t = pdValorCampo_(v);
    return k + (t ? ' (' + t.length + ' letras)' : ' (vacío)');
  }).join(', ') || 'ninguno';
}

/**
 * Lo que manda el Atajo (campos sueltos, más fácil de armar en el iPhone):
 * {accion: 'pedidoAtajo', clave, texto, nombre, base64}. Crea el pedido con el archivo.
 * Responde {ok, mensaje} para que el Atajo muestre el mensaje como notificación.
 */

/**
 * Segundo atajo del iPhone ("Pedidos pendientes"): con la misma clave devuelve el listado en
 * texto, para mostrarlo en el iPhone (o en el widget, o con Siri) sin abrir la app.
 * Responde {ok, cantidad, texto, mensaje} (texto y mensaje son lo mismo).
 */
function pedidosDesdeAtajo_(recibido) {
  const d = pdCamposAtajo_(recibido);
  const u = pdUsuarioDeClave_(d.clave);
  if (!u) {
    const m = 'La clave del atajo no es válida. Generá una nueva en Tesorería → Pedidos → Atajo del iPhone.';
    return { ok: false, texto: m, mensaje: m };
  }
  const filas = hoja_(SHEET_PEDIDOS) ? leerFilas_(SHEET_PEDIDOS, HEADERS_PEDIDOS) : [];
  const clave = s => { const m = /^(\d{2})\/(\d{2})\/(\d{4})\s*(.*)$/.exec(String(s || '')); return m ? m[3] + m[2] + m[1] + m[4] : ''; };
  const hoy = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const hace = s => {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(s || ''));
    if (!m) return '';
    const dias = Math.round((Date.parse(hoy + 'T00:00:00Z') - Date.UTC(+m[3], +m[2] - 1, +m[1])) / 86400000);
    return dias <= 0 ? 'hoy' : dias === 1 ? 'ayer' : 'hace ' + dias + ' días';
  };
  const monto = (f, campo) => f[campo] ? (f['Moneda'] === 'USD' ? 'US$ ' : '$ ') + f[campo] : '';
  const corto = s => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > 90 ? t.substring(0, 88) + '…' : t; };
  const quien = s => String(s || '').replace(/\s*\(.*\)\s*$/, '').split(' ')[0];

  const pend = filas.filter(f => (f['Estado'] || 'Pendiente') === 'Pendiente').sort((a, b) => clave(a['Fecha']) < clave(b['Fecha']) ? -1 : 1);
  const pagados = filas.filter(f => f['Estado'] === 'Pagado')
    .sort((a, b) => (clave(b['Fecha de pago']) + clave(b['Actualizado'])) < (clave(a['Fecha de pago']) + clave(a['Actualizado'])) ? -1 : 1).slice(0, 5);
  const l = [];
  l.push(pend.length ? (pend.length === 1 ? '1 pedido pendiente' : pend.length + ' pedidos pendientes') : 'No hay pedidos pendientes ✓');
  pend.slice(0, 30).forEach(f => {
    l.push('');
    l.push('#' + f['N°'] + (monto(f, 'Monto') ? ' · ' + monto(f, 'Monto') : '') + ' · ' + corto(f['Texto'] || f['Destinatario'] || '(solo archivo)'));
    l.push('   ' + [f['Tipo'], quien(f['Pedido por']), hace(f['Fecha'])].filter(Boolean).join(' · '));
  });
  if (pend.length > 30) l.push('', '… y ' + (pend.length - 30) + ' más (ver en la app).');
  if (pagados.length) {
    l.push('', '— Últimos pagados —');
    pagados.forEach(f => l.push('#' + f['N°'] + ' · ' + (f['Fecha de pago'] || '') + (monto(f, 'Monto pagado') || monto(f, 'Monto') ? ' · ' + (monto(f, 'Monto pagado') || monto(f, 'Monto')) : '') +
      ' · ' + corto(f['Texto'] || f['Destinatario'] || '')));
  }
  const texto = l.join('\n');
  // Para el widget (Scriptable): una frase y una línea corta por pedido.
  const resumen = pend.length ? 'Tenés ' + (pend.length === 1 ? '1 pedido pendiente' : pend.length + ' pedidos pendientes') : 'Sin pedidos pendientes';
  const items = pend.slice(0, 10).map(f => '#' + f['N°'] + (monto(f, 'Monto') ? ' · ' + monto(f, 'Monto') : '') + ' · ' +
    corto(f['Destinatario'] || f['Texto'] || '(solo archivo)'));
  return { ok: true, cantidad: pend.length, texto: texto, mensaje: texto, resumen: resumen, items: items };
}

function pedidoDesdeAtajo_(recibido) {
  const d = pdCamposAtajo_(recibido);
  const u = pdUsuarioDeClave_(d.clave);
  if (!u) return { ok: false, mensaje: 'La clave del atajo no es válida. Generá una nueva en Tesorería → Pedidos → Atajo del iPhone.' };
  const texto = pdTexto_(d.texto, 4000);
  const base64 = String(d.base64 || '').replace(/\s+/g, '');
  if (!texto && !base64) {
    return { ok: false, mensaje: 'No llegó ni el texto ni el archivo. Campos recibidos: ' + pdDescribirCampos_(recibido) +
      '. Revisá en "Obtener contenido de URL" que los campos texto y base64 tengan las variables (burbujas de color).' };
  }
  let bytes = null, tipoArch = null, nombre = '';
  if (base64) {
    try { bytes = Utilities.base64Decode(base64); } catch (e) { return { ok: false, mensaje: 'El archivo no llegó bien. Revisá el paso "Codificar en Base64" del atajo.' }; }
    if (bytes.length > MAX_BYTES_COMPROBANTE) return { ok: false, mensaje: 'El archivo supera los 25 MB.' };
    tipoArch = pdMimeDeBytes_(bytes);
    nombre = pdTexto_(d.nombre, 150) || 'archivo';
    if (tipoArch.ext && !/\.[a-z0-9]{2,5}$/i.test(nombre)) nombre += tipoArch.ext;
  }
  const leido = pdLeerTexto_(texto);
  const c = crearPedido_({ texto: texto, tipo: leido.tipo, monto: leido.monto, moneda: leido.moneda, conArchivos: !!bytes }, u);
  if (!c.ok) return { ok: false, mensaje: c.error };
  let aviso = '';
  if (bytes) {
    const s = subirArchivoPedido_({ id: c.pedido['ID'], rol: 'pedido', nombre: nombre, mime: tipoArch.mime, base64: base64 }, u);
    if (!s.ok) aviso = ' (el archivo no se pudo guardar: ' + s.error + ')';
  }
  return { ok: true, numero: c.pedido['N°'], mensaje: 'Pedido #' + c.pedido['N°'] + ' cargado en Tesorería' + (bytes && !aviso ? ' con ' + nombre : '') + '.' + aviso };
}
