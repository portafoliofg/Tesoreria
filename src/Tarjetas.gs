/**
 * Tarjetas — resúmenes en PDF con el detalle de consumos.
 *
 * La página lee el texto del PDF (pdf.js) y lo manda acá: Gemini lo pasa a datos (tarjeta,
 * período, vencimiento, totales y cada consumo). Si Gemini no está o falla, la página usa su
 * lector genérico de líneas. El usuario revisa, asigna cada consumo a un concepto de la
 * Estructura (o lo deja sin asignar) y guarda.
 *
 * Al guardar: los consumos quedan en la hoja "Consumos de tarjeta" (una fila por consumo, con
 * los datos del resumen repetidos) y el total del resumen completa el mes de esa tarjeta en
 * Tarjetas (compromisos de categoría Tarjeta, uno en pesos y otro en dólares). La Estructura
 * suma los consumos asignados en el mes del vencimiento: así el total de la tarjeta se reparte
 * entre los conceptos, y el pago de la tarjeta en sí no se cuenta.
 */

const SHEET_CONSUMOS_TJ = 'Consumos de tarjeta';
const HEADERS_CONSUMOS_TJ = ['ID', 'ID Resumen', 'Tarjeta', 'Período', 'Vencimiento', 'Fecha', 'Descripción', 'Cuota', 'Moneda',
  'Importe', 'Concepto', 'Total Pesos', 'Total USD', 'Archivo', 'Cargado por', 'Fecha de Carga'];

function tjNumero_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  return importeANumero(String(v || ''));
}

/** 1234.5 → "1.234,50" (como guarda la app los importes). */
function tjTexto_(n) {
  const neg = n < 0;
  const p = Math.abs(Math.round(n * 100) / 100).toFixed(2).split('.');
  return (neg ? '-' : '') + p[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + p[1];
}

/** "2026-11-05", "05/11/2026", "5/11/26" o "05-Nov-26" → "05/11/2026" (o "" si no es una fecha). */
const TJ_MESES_ = { ENE: 1, FEB: 2, MAR: 3, ABR: 4, MAY: 5, JUN: 6, JUL: 7, AGO: 8, SET: 9, SEP: 9, OCT: 10, NOV: 11, DIC: 12 };
function tjFecha_(v) {
  const s = String(v || '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return ('0' + m[3]).slice(-2) + '/' + ('0' + m[2]).slice(-2) + '/' + m[1];
  m = /^(\d{1,2})[\/\-. ](\d{1,2})[\/\-. ](\d{2,4})$/.exec(s);
  if (m) return ('0' + m[1]).slice(-2) + '/' + ('0' + m[2]).slice(-2) + '/' + (m[3].length === 2 ? '20' + m[3] : m[3]);
  m = /^(\d{1,2})[\/\-. ]+([A-Za-z]{3})[A-Za-z.]*[\/\-. ]+(\d{2,4})$/.exec(s);
  const mes = m ? TJ_MESES_[m[2].toUpperCase()] : 0;
  if (mes) return ('0' + m[1]).slice(-2) + '/' + ('0' + mes).slice(-2) + '/' + (m[3].length === 2 ? '20' + m[3] : m[3]);
  return '';
}

function obtenerConsumosTarjeta_(d, u) {
  obtenerHoja_(SHEET_CONSUMOS_TJ, HEADERS_CONSUMOS_TJ);
  return { ok: true, filas: leerFilas_(SHEET_CONSUMOS_TJ, HEADERS_CONSUMOS_TJ) };
}

/** d.texto: el texto del PDF. Devuelve {ok, resumen} con lo que Gemini leyó, o {ok:false}. */
function leerResumenTarjeta_(d, u) {
  const texto = String(d.texto || '').trim();
  if (texto.length < 40) return { ok: false, error: 'El PDF no tiene texto para leer.' };
  const clave = asisClave_();
  if (!clave) return { ok: false, sinIA: true, error: 'Gemini no está configurado.' };
  const pedido = 'Este es el texto de un resumen de tarjeta de crédito argentino. Devolvé SOLO un JSON con esta forma:\n' +
    '{"tarjeta": "banco y marca, por ejemplo Bancor Visa", "periodo": "MM/AAAA del mes anterior al del vencimiento actual", "vencimiento": "DD/MM/AAAA", ' +
    '"total_pesos": número, "total_usd": número, "consumos": [{"fecha": "DD/MM/AAAA", "descripcion": "comercio o concepto", ' +
    '"cuota": "03/12 o vacío", "moneda": "ARS" o "USD", "importe": número}]}\n' +
    'Reglas: incluí cada consumo del período, las cuotas que se cobran en este resumen, y también los cargos del banco ' +
    '(impuestos, sellos, intereses, comisiones, IVA, percepciones) como consumos con su descripción. No incluyas pagos ' +
    'anteriores, saldo anterior ni subtotales. Los importes en números con punto decimal; las devoluciones o créditos, negativos. ' +
    'Un consumo en dólares va con moneda USD y su importe en dólares. Si un dato no figura, dejalo vacío o en 0.\n\nTEXTO:\n' +
    texto.substring(0, 60000);
  const cuerpo = { contents: [{ role: 'user', parts: [{ text: pedido }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0 } };
  const modelos = asisModelos_(clave);
  let ultimo = 'No se pudo leer con Gemini.';
  for (let i = 0; i < modelos.length; i++) {
    const r = asisLlamarGemini_(clave, modelos[i], cuerpo);
    if (!r.ok) { ultimo = r.error; if (r.siguiente) continue; break; }
    const txt = (r.contenido.parts || []).map(p => p.text || '').join('');
    let j = null;
    try { j = JSON.parse(txt); } catch (e) {
      const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
      if (a >= 0 && b > a) { try { j = JSON.parse(txt.substring(a, b + 1)); } catch (e2) {} }
    }
    if (!j || !Array.isArray(j.consumos)) { ultimo = 'Gemini devolvió algo que no se pudo leer.'; continue; }
    const consumos = j.consumos.map(c => ({
      fecha: tjFecha_(c.fecha), descripcion: String(c.descripcion || '').trim().substring(0, 200), cuota: String(c.cuota || '').trim().substring(0, 20),
      moneda: /usd|u\$s|dolar/i.test(String(c.moneda || '')) ? 'USD' : 'ARS', importe: tjNumero_(c.importe)
    })).filter(c => c.descripcion && c.importe);
    return { ok: true, modelo: modelos[i], resumen: {
      tarjeta: String(j.tarjeta || '').trim().substring(0, 80), periodo: String(j.periodo || '').trim().substring(0, 7),
      vencimiento: tjFecha_(j.vencimiento), totalPesos: tjNumero_(j.total_pesos), totalUsd: tjNumero_(j.total_usd), consumos: consumos } };
  }
  return { ok: false, error: ultimo };
}

/**
 * d: {tarjeta, periodo (MM/AAAA), vencimiento (dd/mm/aaaa), totalPesos, totalUsd, archivo, reemplazar,
 *     consumos: [{fecha, descripcion, cuota, moneda: 'ARS'|'USD', importe, concepto}]}
 */
function guardarResumenTarjeta_(d, u) {
  const tarjeta = String(d.tarjeta || '').trim();
  const periodo = String(d.periodo || '').trim();
  const venc = tjFecha_(d.vencimiento);
  if (!tarjeta) return { ok: false, error: 'Falta el nombre de la tarjeta.' };
  if (!/^\d{2}\/\d{4}$/.test(periodo)) return { ok: false, error: 'El período va como MM/AAAA.' };
  if (!venc || !fechaDmaValida_(venc)) return { ok: false, error: 'Falta la fecha de vencimiento (dd/mm/aaaa).' };
  const consumos = (d.consumos || []).filter(c => c && String(c.descripcion || '').trim() && tjNumero_(c.importe));
  if (!consumos.length) return { ok: false, error: 'No hay consumos para guardar.' };
  if (consumos.length > 600) return { ok: false, error: 'Son demasiados consumos para un resumen.' };
  const totalPesos = tjNumero_(d.totalPesos), totalUsd = tjNumero_(d.totalUsd);
  return conLock_(() => {
    const H = HEADERS_CONSUMOS_TJ;
    const hoja = obtenerHoja_(SHEET_CONSUMOS_TJ, H);
    const iTj = H.indexOf('Tarjeta'), iPer = H.indexOf('Período');
    const mismo = f => claveTexto(f[iTj]) === claveTexto(tarjeta) && String(f[iPer]).trim() === periodo;
    const existentes = leerFilas_(SHEET_CONSUMOS_TJ, H).filter(f => claveTexto(f['Tarjeta']) === claveTexto(tarjeta) && String(f['Período']).trim() === periodo);
    if (existentes.length && !d.reemplazar) return { ok: false, existe: true, error: 'El resumen de ' + tarjeta + ' de ' + periodo + ' ya está cargado.' };
    if (existentes.length) eliminarFilasDonde_(SHEET_CONSUMOS_TJ, H, mismo);
    const idRes = Utilities.getUuid();
    const ahora = ahoraTexto_(), quien = nombreDe_(u);
    const filas = consumos.map(c => {
      const o = {
        'ID': Utilities.getUuid(), 'ID Resumen': idRes, 'Tarjeta': tarjeta, 'Período': periodo, 'Vencimiento': venc,
        'Fecha': tjFecha_(c.fecha), 'Descripción': String(c.descripcion).trim().substring(0, 200), 'Cuota': String(c.cuota || '').trim().substring(0, 20),
        'Moneda': c.moneda === 'USD' ? 'USD' : 'Pesos', 'Importe': tjTexto_(tjNumero_(c.importe)), 'Concepto': String(c.concepto || '').trim().substring(0, 120),
        'Total Pesos': tjTexto_(totalPesos), 'Total USD': tjTexto_(totalUsd), 'Archivo': String(d.archivo || '').substring(0, 200),
        'Cargado por': quien, 'Fecha de Carga': ahora
      };
      return H.map(h => o[h] == null ? '' : String(o[h]));
    });
    hoja.getRange(hoja.getLastRow() + 1, 1, filas.length, H.length).setNumberFormat('@').setValues(filas);

    // El total completa el mes de la tarjeta en Tarjetas (un compromiso en pesos y otro en dólares).
    const HC = HEADERS_COMPROMISOS;
    const hojaC = obtenerHoja_(SHEET_COMPROMISOS, HC);
    const comps = leerFilas_(SHEET_COMPROMISOS, HC);
    const mesVenc = venc.substring(3);
    const tocados = [];
    [['Pesos', totalPesos], ['USD', totalUsd]].forEach(par => {
      if (!(Math.abs(par[1]) > 0)) return;
      const idx = comps.findIndex(c => c['Categoría'] === 'Tarjeta' && claveTexto(c['Concepto']) === claveTexto(tarjeta) &&
        (c['Moneda'] === 'USD' ? 'USD' : 'Pesos') === par[0] && String(c['Fecha de Vencimiento'] || '').trim().substring(3) === mesVenc);
      const monto = tjTexto_(Math.abs(par[1]));
      if (idx >= 0) {
        const c = Object.assign({}, comps[idx], { 'Fecha de Vencimiento': venc, 'Monto': monto });
        hojaC.getRange(idx + 2, 1, 1, HC.length).setNumberFormat('@').setValues([HC.map(h => c[h] == null ? '' : String(c[h]))]);
      } else {
        // Un resumen viejo (ya vencido) que no estaba en Tarjetas se da por pagado: si no, aparecería como deuda.
        const hoyIso = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
        const estado = dmaAIso_(venc) < hoyIso ? 'Pagado' : 'Pendiente';
        const c = { 'ID': Utilities.getUuid(), 'Fecha de Vencimiento': venc, 'Categoría': 'Tarjeta', 'Concepto': tarjeta, 'Detalle': 'Resumen ' + periodo,
          'Cuenta': '', 'Moneda': par[0], 'Monto': monto, 'Monto Estimado': '', 'Estado': estado, 'Modo de Pago': '', 'ID Planilla': '',
          'Cargado por': quien, 'Fecha de Carga': ahora };
        hojaC.getRange(hojaC.getLastRow() + 1, 1, 1, HC.length).setNumberFormat('@').setValues([HC.map(h => c[h] == null ? '' : String(c[h]))]);
        comps.push(c);
      }
      tocados.push(par[0] === 'USD' ? 'US$ ' + monto : '$ ' + monto);
    });
    const asignados = consumos.filter(c => String(c.concepto || '').trim()).length;
    registrar_(u, existentes.length ? 'Resumen de tarjeta reemplazado' : 'Resumen de tarjeta cargado',
      tarjeta + ' · ' + periodo + ' · vence ' + venc + ' · ' + consumos.length + ' consumo(s), ' + asignados + ' asignado(s)' + (tocados.length ? ' · total ' + tocados.join(' y ') : ''),
      idRes, existentes.length ? existentes.length + ' consumo(s) anteriores' : '', '');
    return { ok: true, idResumen: idRes, consumos: consumos.length, asignados: asignados };
  });
}

/** d.idResumen: borra los consumos de ese resumen (el mes en Tarjetas queda como está). */
function eliminarResumenTarjeta_(d, u) {
  const id = String(d.idResumen || '').trim();
  if (!id) return { ok: false, error: 'Falta el resumen.' };
  return conLock_(() => {
    const H = HEADERS_CONSUMOS_TJ, iId = H.indexOf('ID Resumen');
    const salen = eliminarFilasDonde_(SHEET_CONSUMOS_TJ, H, f => String(f[iId]).trim() === id);
    if (!salen.length) return { ok: false, error: 'No se encontró el resumen. Tocá Actualizar.' };
    const f = salen[0];
    registrar_(u, 'Resumen de tarjeta eliminado', f[H.indexOf('Tarjeta')] + ' · ' + f[H.indexOf('Período')] + ' · ' + salen.length + ' consumo(s)', id, '', '');
    return { ok: true, borrados: salen.length };
  });
}

/** d: {id, concepto}: cambia el concepto de un consumo ya guardado. */
function asignarConsumoTarjeta_(d, u) {
  const id = String(d.id || '').trim();
  if (!id) return { ok: false, error: 'Falta el consumo.' };
  return conLock_(() => {
    const H = HEADERS_CONSUMOS_TJ;
    const hoja = obtenerHoja_(SHEET_CONSUMOS_TJ, H);
    const filas = leerFilas_(SHEET_CONSUMOS_TJ, H);
    const idx = filas.findIndex(f => f['ID'] === id);
    if (idx < 0) return { ok: false, error: 'No se encontró el consumo. Tocá Actualizar.' };
    const antes = filas[idx]['Concepto'] || '';
    const nuevo = String(d.concepto || '').trim().substring(0, 120);
    hoja.getRange(idx + 2, H.indexOf('Concepto') + 1).setNumberFormat('@').setValue(nuevo);
    registrar_(u, 'Consumo de tarjeta asignado', filas[idx]['Tarjeta'] + ' · ' + filas[idx]['Descripción'] + ' → ' + (nuevo || 'sin asignar'), id, antes, nuevo);
    return { ok: true };
  });
}

/**
 * Varios consumos al mismo concepto de una vez (desde la vista Tarjetas: "todos los de este
 * comercio"). d.ids: los ID de los consumos; d.concepto: el concepto ("" = sin asignar).
 * Se escribe la columna Concepto entera de una sola vez y queda una línea en Auditoría.
 */
function asignarConsumosTarjeta_(d, u) {
  const ids = Array.isArray(d.ids) ? d.ids.map(x => String(x || '').trim()).filter(Boolean) : [];
  if (!ids.length) return { ok: false, error: 'Faltan los consumos.' };
  if (ids.length > 5000) return { ok: false, error: 'Son demasiados consumos de una vez.' };
  const nuevo = String(d.concepto || '').trim().substring(0, 120);
  return conLock_(() => {
    const H = HEADERS_CONSUMOS_TJ;
    const hoja = obtenerHoja_(SHEET_CONSUMOS_TJ, H);
    const filas = leerFilas_(SHEET_CONSUMOS_TJ, H);
    if (!filas.length) return { ok: false, error: 'No se encontraron los consumos. Tocá Actualizar.' };
    const pedidos = {};
    ids.forEach(i => { pedidos[i] = 1; });
    const rango = hoja.getRange(2, H.indexOf('Concepto') + 1, filas.length, 1);
    const valores = rango.getValues();
    let n = 0, ejemplo = '';
    filas.forEach((f, k) => {
      if (!pedidos[f['ID']]) return;
      valores[k][0] = nuevo;
      n++;
      if (!ejemplo) ejemplo = f['Tarjeta'] + ' · ' + f['Descripción'];
    });
    if (!n) return { ok: false, error: 'No se encontraron los consumos. Tocá Actualizar.' };
    rango.setNumberFormat('@').setValues(valores);
    registrar_(u, 'Consumos de tarjeta asignados', n + ' consumo(s) (' + ejemplo + (n > 1 ? '…' : '') + ') → ' + (nuevo || 'sin asignar'), '', '', nuevo);
    return { ok: true, n: n };
  });
}
