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
  'Pagado por', 'Actualizado'];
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

  const mes = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
  const carpeta = subcarpeta_(subcarpeta_(carpetaRaiz_(), CARPETA_PEDIDOS), mes);
  const nPedido = previo.filas[previo.idx]['N°'];
  const nombre = nombreLibre_(carpeta, nombreSeguro_('Pedido ' + nPedido + (d.rol === 'pago' ? ' - pago - ' : ' - ') + (d.nombre || 'archivo')));
  const archivo = carpeta.createFile(Utilities.newBlob(bytes, String(d.mime || 'application/octet-stream'), nombre));
  archivo.setDescription('Pedido #' + nPedido + ' · cargado por ' + nombreDe_(u) + ' el ' + ahoraTexto_());
  const dato = { id: archivo.getId(), nombre: pdTexto_(d.nombre || nombre, 160), mime: String(d.mime || '') };

  return conLock_(() => {
    const b = pdBuscar_(id);
    if (b.idx < 0) { try { archivo.setTrashed(true); } catch (e) {} return { ok: false, error: 'No se encontró el pedido. Tocá Actualizar.' }; }
    const f = Object.assign({}, b.filas[b.idx]);
    const lista = pdArchivos_(f[col]);
    lista.push(dato);
    f[col] = JSON.stringify(lista);
    f['Actualizado'] = ahoraTexto_();
    pdEscribir_(b.hoja, b.idx, f);
    registrar_(u, d.rol === 'pago' ? 'Pedido: comprobante de pago' : 'Pedido: archivo', pdResumen_(f) + ' · ' + nombre, id, '', { 'Archivo': nombre, 'ID': dato.id });
    return { ok: true, pedido: f, archivo: dato };
  });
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
    try { const a = DriveApp.getFileById(arch); if (dentroDeCarpetaRaiz_(a)) a.setTrashed(true); } catch (e) {}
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
    return { ok: true, pedido: f };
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
    if (estado === 'Pendiente') ['Fecha de pago', 'Cuenta', 'Medio', 'N° de operación', 'Monto pagado', 'Notas de pago', 'Pagado por'].forEach(h => { f[h] = ''; });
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
