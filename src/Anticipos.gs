/**
 * Anticipos a proveedores y contratistas pendientes de aplicar.
 *
 * Una "cuenta de anticipos" por proveedor o contratista (por ejemplo, Musso). A la cuenta se le suman:
 *  - Anticipos: pagos ya registrados en la app (movimientos de egreso o cheques emitidos) hechos a él
 *    o por cuenta suya a terceros (gasoil a la cooperativa, sueldos de su gente…), o cargados a mano.
 *    Cada uno guarda lo Pagado y lo Reconocido: lo que se le imputa a la cuenta, que puede ser distinto
 *    (retenciones, descuento de cheques reconocido, el valor del cheque en vez de lo transferido).
 *  - Aplicaciones: las facturas, liquidaciones o certificados que consumen el anticipo.
 *  Saldo pendiente de aplicar = suma de lo reconocido − suma de lo aplicado.
 *
 * Todo vive en la hoja "Anticipos" (una fila por cuenta, anticipo o aplicación: columna Registro).
 * No toca movimientos, cheques ni facturas: solo los nombra por su referencia. Un mismo pago no puede
 * estar en dos cuentas de anticipos.
 */

const SHEET_ANTICIPOS = 'Anticipos';
const HEADERS_ANTICIPOS = [
  'ID', 'Registro', 'ID Cuenta', 'Cuenta', 'CUIT', 'Palabras', 'Fecha', 'Origen', 'Referencia', 'Detalle',
  'Pagado', 'Reconocido', 'Moneda', 'Comprobante', 'Notas', 'Cargado por', 'Fecha de Carga'
];
const REG_CUENTA_ANT = 'Cuenta', REG_ANTICIPO = 'Anticipo', REG_APLICACION = 'Aplicación';
const ORIGENES_ANTICIPO = ['Movimiento', 'Cheque', 'Manual'];

function antTexto_(v, n) { return String(v == null ? '' : v).trim().substring(0, n); }
function antImporte_(v) { const n = importeANumero(v); return n ? tjTexto_(n) : ''; }

function antLeer_() {
  obtenerHoja_(SHEET_ANTICIPOS, HEADERS_ANTICIPOS);
  return leerFilas_(SHEET_ANTICIPOS, HEADERS_ANTICIPOS).filter(f => f['ID']);
}

function antEscribirNueva_(hoja, objs) {
  const H = HEADERS_ANTICIPOS;
  if (!objs.length) return;
  hoja.getRange(hoja.getLastRow() + 1, 1, objs.length, H.length).setNumberFormat('@')
    .setValues(objs.map(o => H.map(h => o[h] == null ? '' : String(o[h]))));
}

function obtenerAnticipos_(d, u) {
  return { ok: true, filas: antLeer_() };
}

/** d: {id? (para editar), cuenta, cuit, palabras, moneda, notas}. */
function guardarCuentaAnticipo_(d, u) {
  const nombre = antTexto_(d.cuenta, 120);
  if (!nombre) return { ok: false, error: 'Falta el nombre del proveedor o contratista.' };
  const cuit = soloDigitos(d.cuit).substring(0, 11);
  if (cuit && cuit.length !== 11) return { ok: false, error: 'El CUIT tiene que tener 11 números.' };
  const moneda = d.moneda === 'USD' ? 'USD' : 'Pesos';
  return conLock_(() => {
    const H = HEADERS_ANTICIPOS;
    const hoja = obtenerHoja_(SHEET_ANTICIPOS, H);
    const filas = leerFilas_(SHEET_ANTICIPOS, H);
    const id = antTexto_(d.id, 60);
    const otra = filas.find(f => f['Registro'] === REG_CUENTA_ANT && f['ID'] !== id && claveTexto(f['Cuenta']) === claveTexto(nombre) && f['Moneda'] === moneda);
    if (otra) return { ok: false, error: 'Ya hay una cuenta de anticipos de ' + nombre + ' en ' + moneda + '.' };
    if (id) {
      const idx = filas.findIndex(f => f['ID'] === id && f['Registro'] === REG_CUENTA_ANT);
      if (idx < 0) return { ok: false, error: 'No se encontró la cuenta. Tocá Actualizar.' };
      const antes = filas[idx];
      const tieneItems = filas.some(f => f['ID Cuenta'] === id);
      if (tieneItems && antes['Moneda'] !== moneda) return { ok: false, error: 'La cuenta ya tiene anticipos: no se le puede cambiar la moneda.' };
      const f = Object.assign({}, antes, { 'Cuenta': nombre, 'CUIT': cuit, 'Palabras': antTexto_(d.palabras, 300), 'Moneda': moneda, 'Notas': antTexto_(d.notas, 1000) });
      hoja.getRange(idx + 2, 1, 1, H.length).setNumberFormat('@').setValues([H.map(h => f[h] == null ? '' : String(f[h]))]);
      // El nombre se repite en sus anticipos y aplicaciones (para leer la hoja a mano).
      if (antes['Cuenta'] !== nombre) {
        const iCta = H.indexOf('Cuenta');
        filas.forEach((x, k) => { if (x['ID Cuenta'] === id) hoja.getRange(k + 2, iCta + 1).setNumberFormat('@').setValue(nombre); });
      }
      registrar_(u, 'Cuenta de anticipos editada', nombre + (cuit ? ' · CUIT ' + cuit : ''), id, antes['Cuenta'] + ' · ' + antes['CUIT'] + ' · ' + antes['Palabras'], nombre + ' · ' + cuit + ' · ' + f['Palabras']);
      return { ok: true, id: id };
    }
    const nueva = { 'ID': Utilities.getUuid(), 'Registro': REG_CUENTA_ANT, 'ID Cuenta': '', 'Cuenta': nombre, 'CUIT': cuit,
      'Palabras': antTexto_(d.palabras, 300), 'Moneda': moneda, 'Notas': antTexto_(d.notas, 1000), 'Cargado por': nombreDe_(u), 'Fecha de Carga': ahoraTexto_() };
    antEscribirNueva_(hoja, [nueva]);
    registrar_(u, 'Cuenta de anticipos creada', nombre + (cuit ? ' · CUIT ' + cuit : '') + ' · ' + moneda, nueva['ID'], '', '');
    return { ok: true, id: nueva['ID'] };
  });
}

/**
 * d: {idCuenta, items: [{fecha (dd/mm/aaaa), origen, referencia, detalle, pagado, reconocido, comprobante}]}
 * Suma anticipos a la cuenta. Los pagos que ya están en alguna cuenta (misma referencia) se saltean.
 */
function agregarAnticipos_(d, u) {
  const idCuenta = antTexto_(d.idCuenta, 60);
  const items = Array.isArray(d.items) ? d.items : [];
  if (!idCuenta) return { ok: false, error: 'Falta la cuenta.' };
  if (!items.length) return { ok: false, error: 'No hay pagos para agregar.' };
  if (items.length > 500) return { ok: false, error: 'Son demasiados pagos de una vez.' };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (ORIGENES_ANTICIPO.indexOf(it.origen) < 0) return { ok: false, error: 'Origen desconocido: ' + it.origen };
    if (!fechaDmaValida_(String(it.fecha || '').trim())) return { ok: false, error: 'Fecha inválida en "' + antTexto_(it.detalle, 60) + '" (va como dd/mm/aaaa).' };
    if (!importeANumero(it.reconocido) && !importeANumero(it.pagado)) return { ok: false, error: 'Falta el importe en "' + antTexto_(it.detalle, 60) + '".' };
    if (it.origen !== 'Manual' && !antTexto_(it.referencia, 200)) return { ok: false, error: 'Falta la referencia del pago.' };
  }
  return conLock_(() => {
    const H = HEADERS_ANTICIPOS;
    const hoja = obtenerHoja_(SHEET_ANTICIPOS, H);
    const filas = leerFilas_(SHEET_ANTICIPOS, H);
    const cta = filas.find(f => f['ID'] === idCuenta && f['Registro'] === REG_CUENTA_ANT);
    if (!cta) return { ok: false, error: 'No se encontró la cuenta. Tocá Actualizar.' };
    const usadas = {};
    filas.forEach(f => { if (f['Registro'] === REG_ANTICIPO && f['Origen'] !== 'Manual' && f['Referencia']) usadas[f['Origen'] + '|' + f['Referencia']] = f['Cuenta']; });
    const ahora = ahoraTexto_(), quien = nombreDe_(u);
    const nuevas = [], salteados = [];
    let total = 0;
    items.forEach(it => {
      const ref = antTexto_(it.referencia, 200);
      const k = it.origen + '|' + ref;
      if (it.origen !== 'Manual' && usadas[k]) { salteados.push(antTexto_(it.detalle, 80) + ' (ya está en ' + usadas[k] + ')'); return; }
      if (it.origen !== 'Manual') usadas[k] = cta['Cuenta'];
      const pagado = antImporte_(it.pagado);
      const reconocido = antImporte_(it.reconocido) || pagado;
      total += importeANumero(reconocido);
      nuevas.push({ 'ID': Utilities.getUuid(), 'Registro': REG_ANTICIPO, 'ID Cuenta': idCuenta, 'Cuenta': cta['Cuenta'], 'CUIT': soloDigitos(it.cuit).substring(0, 11),
        'Fecha': String(it.fecha).trim(), 'Origen': it.origen, 'Referencia': ref, 'Detalle': antTexto_(it.detalle, 300), 'Pagado': pagado,
        'Reconocido': reconocido, 'Moneda': cta['Moneda'], 'Comprobante': antTexto_(it.comprobante, 80), 'Notas': antTexto_(it.notas, 500),
        'Cargado por': quien, 'Fecha de Carga': ahora });
    });
    antEscribirNueva_(hoja, nuevas);
    if (nuevas.length) registrar_(u, 'Anticipos agregados', cta['Cuenta'] + ' · ' + nuevas.length + ' pago(s) · reconocido ' + tjTexto_(total), idCuenta, '', '');
    return { ok: true, agregados: nuevas.length, salteados: salteados };
  });
}

/** d: {idCuenta, fecha, comprobante, referencia (ID de la factura, si viene de Facturas), detalle, importe, notas}. */
function agregarAplicacionAnticipo_(d, u) {
  const idCuenta = antTexto_(d.idCuenta, 60);
  const fecha = String(d.fecha || '').trim();
  if (!idCuenta) return { ok: false, error: 'Falta la cuenta.' };
  if (!fechaDmaValida_(fecha)) return { ok: false, error: 'La fecha va como dd/mm/aaaa.' };
  const importe = antImporte_(d.importe);
  if (!importe) return { ok: false, error: 'Falta el importe aplicado.' };
  return conLock_(() => {
    const H = HEADERS_ANTICIPOS;
    const hoja = obtenerHoja_(SHEET_ANTICIPOS, H);
    const filas = leerFilas_(SHEET_ANTICIPOS, H);
    const cta = filas.find(f => f['ID'] === idCuenta && f['Registro'] === REG_CUENTA_ANT);
    if (!cta) return { ok: false, error: 'No se encontró la cuenta. Tocá Actualizar.' };
    const ref = antTexto_(d.referencia, 200);
    if (ref) {
      const ya = filas.find(f => f['Registro'] === REG_APLICACION && f['Referencia'] === ref);
      if (ya) return { ok: false, error: 'Esa factura ya está aplicada en la cuenta de ' + ya['Cuenta'] + '.' };
    }
    const nueva = { 'ID': Utilities.getUuid(), 'Registro': REG_APLICACION, 'ID Cuenta': idCuenta, 'Cuenta': cta['Cuenta'], 'CUIT': cta['CUIT'],
      'Fecha': fecha, 'Origen': ref ? 'Factura' : 'Manual', 'Referencia': ref, 'Detalle': antTexto_(d.detalle, 300), 'Pagado': '',
      'Reconocido': importe, 'Moneda': cta['Moneda'], 'Comprobante': antTexto_(d.comprobante, 80), 'Notas': antTexto_(d.notas, 500),
      'Cargado por': nombreDe_(u), 'Fecha de Carga': ahoraTexto_() };
    antEscribirNueva_(hoja, [nueva]);
    registrar_(u, 'Aplicación de anticipo', cta['Cuenta'] + ' · ' + (nueva['Comprobante'] || nueva['Detalle'] || 'sin comprobante') + ' · ' + importe, idCuenta, '', '');
    return { ok: true, id: nueva['ID'] };
  });
}

/** d: {id, fecha, detalle, reconocido, comprobante, notas}: corrige un anticipo o una aplicación. */
function editarItemAnticipo_(d, u) {
  const id = antTexto_(d.id, 60);
  if (!id) return { ok: false, error: 'Falta el registro.' };
  const fecha = String(d.fecha || '').trim();
  if (fecha && !fechaDmaValida_(fecha)) return { ok: false, error: 'La fecha va como dd/mm/aaaa.' };
  const reconocido = antImporte_(d.reconocido);
  if (!reconocido) return { ok: false, error: 'Falta el importe.' };
  return conLock_(() => {
    const H = HEADERS_ANTICIPOS;
    const hoja = obtenerHoja_(SHEET_ANTICIPOS, H);
    const filas = leerFilas_(SHEET_ANTICIPOS, H);
    const idx = filas.findIndex(f => f['ID'] === id && f['Registro'] !== REG_CUENTA_ANT);
    if (idx < 0) return { ok: false, error: 'No se encontró el registro. Tocá Actualizar.' };
    const antes = filas[idx];
    const f = Object.assign({}, antes, { 'Fecha': fecha || antes['Fecha'], 'Detalle': antTexto_(d.detalle, 300), 'Reconocido': reconocido,
      'Comprobante': antTexto_(d.comprobante, 80), 'Notas': antTexto_(d.notas, 500) });
    hoja.getRange(idx + 2, 1, 1, H.length).setNumberFormat('@').setValues([H.map(h => f[h] == null ? '' : String(f[h]))]);
    registrar_(u, antes['Registro'] === REG_ANTICIPO ? 'Anticipo editado' : 'Aplicación de anticipo editada',
      antes['Cuenta'] + ' · ' + (f['Detalle'] || f['Comprobante']), antes['ID Cuenta'],
      antes['Fecha'] + ' · ' + antes['Reconocido'] + ' · ' + antes['Detalle'], f['Fecha'] + ' · ' + f['Reconocido'] + ' · ' + f['Detalle']);
    return { ok: true };
  });
}

/** d.id: quita un anticipo o una aplicación (el pago o la factura en sí no se tocan). */
function eliminarItemAnticipo_(d, u) {
  const id = antTexto_(d.id, 60);
  if (!id) return { ok: false, error: 'Falta el registro.' };
  return conLock_(() => {
    const H = HEADERS_ANTICIPOS, iId = H.indexOf('ID'), iReg = H.indexOf('Registro');
    const salen = eliminarFilasDonde_(SHEET_ANTICIPOS, H, f => f[iId] === id && f[iReg] !== REG_CUENTA_ANT);
    if (!salen.length) return { ok: false, error: 'No se encontró el registro. Tocá Actualizar.' };
    const f = salen[0];
    registrar_(u, f[iReg] === REG_ANTICIPO ? 'Anticipo quitado' : 'Aplicación de anticipo quitada',
      f[H.indexOf('Cuenta')] + ' · ' + f[H.indexOf('Fecha')] + ' · ' + f[H.indexOf('Detalle')] + ' · ' + f[H.indexOf('Reconocido')], f[H.indexOf('ID Cuenta')], '', '');
    return { ok: true };
  });
}

/** d.id: borra la cuenta. Con anticipos o aplicaciones cargados, solo un administrador (y se borran con ella). */
function eliminarCuentaAnticipo_(d, u) {
  const id = antTexto_(d.id, 60);
  if (!id) return { ok: false, error: 'Falta la cuenta.' };
  return conLock_(() => {
    const H = HEADERS_ANTICIPOS, iId = H.indexOf('ID'), iCta = H.indexOf('ID Cuenta'), iReg = H.indexOf('Registro');
    const filas = leerFilas_(SHEET_ANTICIPOS, H);
    const cta = filas.find(f => f['ID'] === id && f['Registro'] === REG_CUENTA_ANT);
    if (!cta) return { ok: false, error: 'No se encontró la cuenta. Tocá Actualizar.' };
    const items = filas.filter(f => f['ID Cuenta'] === id).length;
    if (items && !esAdmin_(u)) return { ok: false, error: 'La cuenta tiene ' + items + ' registro(s): solo un administrador puede borrarla.' };
    eliminarFilasDonde_(SHEET_ANTICIPOS, H, f => (f[iId] === id && f[iReg] === REG_CUENTA_ANT) || f[iCta] === id);
    registrar_(u, 'Cuenta de anticipos borrada', cta['Cuenta'] + ' · ' + items + ' registro(s)', id, '', '');
    return { ok: true };
  });
}
