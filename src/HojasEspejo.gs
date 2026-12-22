/**
 * Hojas espejo: los datos de la app con el formato de la planilla de flujo de fondos de Andrés
 * (mismas pestañas, títulos, colores, anchos, desplegables, filtros y totales).
 *
 * Las hojas de la app (Transferencias, Cheques, Inversiones FCI…) no cambian: la app las lee por
 * nombre y por título de columna. Estas otras se arman solas a partir de ellas, cada hora y con el
 * botón de Reportes. Son para ver y filtrar: lo que se escriba a mano en ellas se pisa en la
 * próxima actualización (tienen una protección que avisa antes de editar).
 *
 * Es el camino inverso de la importación de la planilla (leerTF, leerCH… en Js06_CompromisosFacturas.html).
 */

const MARCA_ESPEJO = 'hojaEspejo';
const FUNCION_ESPEJO = 'actualizarHojasEspejo';
const ESP_COLOR = { amarillo: '#fff2cc', verde: '#d9ead3', azul: '#a4c2f4', celeste: '#c9daf8', rosa: '#f4cccc', oro: '#ffe599', rojo: '#ea9999' };
const ESP_IMPORTE = '#,##0.00';
const ESP_FECHA = 'd/m/yyyy';
const ESP_MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const ESP_NOTA = 'Hoja espejo: la arma la app de Tesorería cada hora con sus datos. Lo que se cambie acá se pisa en la próxima actualización; los cambios van en la app.';

/** La ejecuta el activador cada hora (y el botón de Reportes). */
function actualizarHojasEspejo() {
  return actualizarHojasEspejo_();
}

/** Acción de la app (solo administradores): actualiza ya y deja programado el activador. */
function hojasEspejoAccion_(d, u) {
  const r = actualizarHojasEspejo_();
  if (!r.ok) return r;
  espAsegurarActivador_();
  registrar_(u, 'Hojas espejo', 'Actualizadas: ' + r.hojas.map(h => h.nombre + ' (' + h.filas + ')').join(', ') +
    (r.omitidas.length ? ' · sin tocar (ya había una hoja con ese nombre): ' + r.omitidas.join(', ') : ''), '', '', '');
  return r;
}

function espAsegurarActivador_() {
  if (ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === FUNCION_ESPEJO)) return;
  ScriptApp.newTrigger(FUNCION_ESPEJO).timeBased().everyHours(1).create();
}

function actualizarHojasEspejo_() {
  // Lock propio (no el de los guardados de la app, que quedaría tomado todo el rato): si ya hay
  // otra actualización en marcha, esta no hace nada.
  const lock = LockService.getDocumentLock();
  if (lock && !lock.tryLock(2000)) return { ok: false, error: 'Ya se están actualizando las hojas espejo. Probá en un minuto.' };
  try {
    const ss = libro_();
    const datos = espDatos_();
    const hojas = [], omitidas = [];
    espArmarTodas_(datos).forEach(conf => {
      const r = espEscribir_(ss, conf);
      if (r) hojas.push({ nombre: conf.nombre, filas: conf.filas.length });
      else omitidas.push(conf.nombre);
    });
    SpreadsheetApp.flush();
    return { ok: true, hojas: hojas, omitidas: omitidas };
  } finally {
    if (lock) lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------------------------
// Datos de la app
// ---------------------------------------------------------------------------------------------

function espDatos_() {
  const leer = (nombre, H) => hoja_(nombre) ? leerFilas_(nombre, H) : [];
  return {
    movs: leer(SHEET_TRANSFERENCIAS, HEADERS_TRANSFERENCIAS),
    cheques: leer(SHEET_CHEQUES, HEADERS_CHEQUES),
    fci: leer(SHEET_FCI, HEADERS_FCI),
    bolsa: leer(SHEET_BOLSA, HEADERS_BOLSA),
    comp: leer(SHEET_COMPROMISOS, HEADERS_COMPROMISOS).filter(c => c['ID'] || c['ID Planilla']),
    saldos: leer(SHEET_SALDOS, HEADERS_SALDOS),
    cuentas: leer(SHEET_CUENTAS, HEADERS_CUENTAS).filter(c => c['ID']),
    anio: parseInt(ahoraLocal().hoy.substring(0, 4), 10)
  };
}

/** dd/mm/aaaa → fecha (al mediodía, para que ningún huso la corra de día). Otro texto: tal cual, o vacío. */
function espFecha_(t, dejarTexto) {
  const s = String(t == null ? '' : t).trim();
  const iso = dmaAIso_(s);
  if (iso) {
    const p = iso.split('-').map(Number);
    if (p[0] > 1900 && p[1] >= 1 && p[1] <= 12 && p[2] >= 1 && p[2] <= 31) return new Date(p[0], p[1] - 1, p[2], 12);
  }
  return dejarTexto ? s : '';
}

function espImporte_(t) {
  const s = String(t == null ? '' : t).trim();
  return s && soloDigitos(s) ? importeANumero(s) : '';
}

/** Número entero de un texto de solo dígitos (N°, cheque, chequera); con letras o muy largo, el texto. */
function espEntero_(t) {
  const s = String(t == null ? '' : t).trim();
  if (!s) return '';
  return /^\d{1,15}$/.test(s) ? Number(s) : s;
}

/** El N° de la planilla de un "ID Planilla" (TF-1015 → 1015); vacío si el registro no vino de ese prefijo. */
function espNumeroDeId_(id, prefijo) {
  const s = String(id || '').trim();
  return s.indexOf(prefijo) === 0 ? espEntero_(s.substring(prefijo.length)) : '';
}

function espClaveFecha_(v) {
  return v instanceof Date ? v.getTime() : 0;
}

/** Ordena por las columnas dadas (índices), fechas y números de menor a mayor; texto alfabético. */
function espOrdenar_(filas, cols) {
  const val = v => v instanceof Date ? v.getTime() : v;
  return filas.sort((a, b) => {
    for (let k = 0; k < cols.length; k++) {
      const x = val(a[cols[k]]), y = val(b[cols[k]]);
      if (x === y) continue;
      if (x === '' || x == null) return 1;
      if (y === '' || y == null) return -1;
      if (typeof x === 'number' && typeof y === 'number') return x - y;
      return String(x).localeCompare(String(y));
    }
    return 0;
  });
}

/** Moneda como la escribe la planilla: "Usd" en TF y FCI, "Dolares" en EFT. */
function espMoneda_(m, dolar) {
  return String(m || '').trim().toUpperCase() === 'USD' ? dolar : 'Pesos';
}

/**
 * Etiqueta de cuenta como en la planilla ("Bancor CA", "BBVA CC 166"): banco, CC o CA y, si el
 * banco tiene más de una cuenta de ese tipo y moneda, los últimos tres dígitos.
 */
function espEtiquetador_(cuentas) {
  const abrev = t => claveTexto(t).indexOf('corriente') >= 0 ? 'CC' : claveTexto(t).indexOf('ahorro') >= 0 ? 'CA' : '';
  const grupo = c => claveTexto(c['Banco']) + '|' + abrev(c['Tipo de Cuenta']) + '|' + (c['Moneda'] === 'USD' ? 'USD' : 'ARS');
  const cuantas = {};
  cuentas.forEach(c => { cuantas[grupo(c)] = (cuantas[grupo(c)] || 0) + 1; });
  const etiqueta = c => {
    const ab = abrev(c['Tipo de Cuenta']);
    const dig = soloDigitos(c['N° de Cuenta']);
    return [c['Banco'], ab, cuantas[grupo(c)] > 1 && dig ? dig.slice(-3) : ''].filter(Boolean).join(' ');
  };
  return {
    deCuenta: etiqueta,
    /** Para un movimiento o cheque: banco, tipo y N° de cuenta tal como quedaron en la fila. */
    deFila: (banco, tipo, numero) => {
      const b = bancoCanon_(banco), num = sinCerosIzqCta_(soloDigitos(numero));
      if (!b) return '';
      const delBanco = cuentas.filter(c => bancoCanon_(c['Banco']) === b);
      let c = null;
      if (num) c = delBanco.find(x => { const n = sinCerosIzqCta_(soloDigitos(x['N° de Cuenta'])); return n && (n === num || (n.length >= 4 && num.length >= 4 && (n.slice(-num.length) === num || num.slice(-n.length) === n))); });
      if (!c && tipo) {
        const delTipo = delBanco.filter(x => x['Tipo de Cuenta'] === tipo);
        if (delTipo.length === 1) c = delTipo[0];
      }
      if (c) return etiqueta(c);
      return [String(banco).trim(), abrev(tipo)].filter(Boolean).join(' ');
    }
  };
}

/** Desplegable: la lista de la planilla más los valores que ya hay en la app (sin repetir). */
function espLista_(base, valores) {
  const vistos = {}, lista = [];
  base.concat(valores).forEach(v => {
    const s = String(v == null ? '' : v).trim();
    if (!s || s.length > 80 || vistos[claveTexto(s)]) return;
    vistos[claveTexto(s)] = true;
    lista.push(s);
  });
  return lista.slice(0, 200);
}

// ---------------------------------------------------------------------------------------------
// Armado de cada hoja
// ---------------------------------------------------------------------------------------------

/**
 * Cada hoja: {nombre, titulos, filas, color (de los títulos), anchos (en el ancho de Excel, como el
 * archivo), fechas, importes, enteros (índices de columna), listas {índice: [valores]}, congelar
 * [filas, columnas], filtro, oculta, ordenar, minFilas, extra(sh, n)}.
 */
function espArmarTodas_(d) {
  const et = espEtiquetador_(d.cuentas);
  const todas = [];
  const flujo = [];
  todas.push(espResumen_(d, et));

  // ----- Movimientos: TF (transferencias) y EFT (efectivo, uno por año como en la planilla) -----
  const tf = [], eftPorAnio = {};
  d.movs.forEach(m => {
    if (m['Origen'] === 'Resumen') return;  // renglones de resúmenes bancarios: son el lado del banco
    const inst = String(m['Instrumento'] || '').trim() || 'Transferencia';
    const id = String(m['ID Planilla'] || '').trim();
    const monto = espImporte_(m['Monto']);
    if (inst === 'Transferencia') {
      const cuenta = et.deFila(m['Banco'], m['Tipo de Cuenta'], m['N° de Cuenta']);
      const egreso = m['Condición'] === 'Egreso';
      const origen = m['Ordenante'] || (egreso ? '' : m['Contraparte']);
      const destino = m['Destinatario'] || (egreso ? m['Contraparte'] : '');
      const fila = [espNumeroDeId_(id, 'TF-'), m['Persona'], espFecha_(m['Fecha del Movimiento']), cuenta, espEntero_(m['N° de Referencia']),
        origen, destino, espMoneda_(m['Moneda'], 'Usd'), monto, m['Condición'], m['Concepto'], m['Clase'], m['Factura Asociada']];
      tf.push(fila);
      flujo.push(['TF', fila[0], fila[1], fila[2], origen, destino, monto, m['Condición'], m['Concepto']]);
    } else if (inst === 'Efectivo') {
      const viejo = /^EFT(\d{4})-(\d+)$/.exec(id);
      const anio = viejo ? viejo[1] : '';
      const n = viejo ? espEntero_(viejo[2]) : espNumeroDeId_(id, 'EFT-');
      const cond = m['Estado'] || m['Condición'];
      const fila = [n, m['Persona'], espFecha_(m['Fecha del Movimiento']), espMoneda_(m['Moneda'], 'Dolares'), monto, cond,
        m['Ordenante'], m['Destinatario'], m['Concepto']];
      (eftPorAnio[anio] = eftPorAnio[anio] || []).push(fila);
      flujo.push(['EFT', n, m['Persona'], fila[2], m['Ordenante'], m['Destinatario'], monto, cond, m['Concepto']]);
    }
  });

  const personasEft = ['A. Sammartino', 'Edith A.'];
  const eft = (nombre, filas, oculta) => ({
    nombre: nombre, oculta: oculta, color: ESP_COLOR.amarillo, filas: espOrdenar_(filas, [2, 0]), congelar: [1, 1], filtro: true,
    titulos: ['N°', 'Persona', 'Fecha', 'Moneda', 'Monto', 'Condicion', 'Origen', 'Destino', 'Concepto'],
    anchos: [4.88, 14.63, 12.63, 12.63, 12.63, 12.63, 16.13, 18.88, 28.25], fechas: [2], importes: [4], enteros: [0],
    listas: { 1: espLista_(personasEft, filas.map(f => f[1])), 3: espLista_(['Dolares', 'Euros', 'Pesos'], filas.map(f => f[3])), 5: espLista_(['Egreso', 'Ingreso'], filas.map(f => f[5])) },
    resaltar: [{ col: 1, texto: 'A. Sammartino', color: '#ffff00' }, { col: 1, texto: 'Edith A.', color: '#00ffff' }],
    // Totales de efectivo por persona y moneda, como en la planilla (K1:R1).
    extra: (sh, ult) => {
      const r = 'E2:E' + ult, mon = 'D2:D' + ult, per = 'B2:B' + ult;
      const celdas = [['Pesos Andres', 'Pesos', 'A. Sammartino'], ['Usd Andres', 'Dolares', 'A. Sammartino'], ['Pesos Edith', 'Pesos', 'Edith A.'], ['Usd Edith', 'Dolares', 'Edith A.']];
      celdas.forEach((c, i) => {
        sh.getRange(1, 11 + i * 2).setValue(c[0]).setBackground(ESP_COLOR.amarillo).setFontWeight('bold').setBorder(true, true, true, true, null, null, '#000000', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
        sh.getRange(1, 12 + i * 2).setFormula('=SUMIFS(' + r + ',' + mon + ',"' + c[1] + '",' + per + ',"' + c[2] + '")').setNumberFormat(ESP_IMPORTE);
      });
    }
  });
  todas.push(eft('EFT', eftPorAnio[''] || [], false));

  const cuentasTf = espLista_(['Bancor CC', 'Bancor CA', 'BBVA CA', 'BBVA CC', 'Ciudad CC', 'Hipotecario CA', 'Hipotecario CC', 'Santander CC', 'Mercado Pago', 'Personal Pay', 'Nacion CC', 'Galicia CC', 'Macro CC', 'Credicoop CC'],
    d.cuentas.map(et.deCuenta).concat(tf.map(f => f[3])));
  todas.push({
    nombre: 'TF', color: ESP_COLOR.amarillo, filas: espOrdenar_(tf, [2, 0]), congelar: [1, 1], filtro: true,
    titulos: ['N°', 'Persona', 'Fecha', 'Banco', 'Numero de ins', 'Origen', 'Destino', 'Moneda', 'Monto', 'Condicion', 'Concepto', 'Clase', 'FC asociada'],
    anchos: [4.75, 14.63, 12.63, 14.88, 18.75, 20.75, 26.75, 12.63, 14.13, 11.75, 51.38, 12.63, 13.75], fechas: [2], importes: [8], enteros: [0, 4],
    listas: {
      1: espLista_(['A. Sammartino', 'Darcla'], tf.map(f => f[1])), 3: cuentasTf, 7: espLista_(['Pesos', 'Usd'], []),
      9: espLista_(['Ingreso', 'Egreso', 'Egreso pendiente de firma'], tf.map(f => f[9])),
      11: espLista_(['Camara', 'Campo', 'Financiero', 'Personal', 'Mantenimientos'], tf.map(f => f[11]))
    }
  });

  // ----- Cheques: CH (emitidos) y CH T (de terceros). Los de Bolsa van en su hoja. -----
  const ch = [], cht = [];
  d.cheques.forEach(c => {
    if (c['Canal'] === 'Bolsa') return;
    const id = String(c['ID Planilla'] || '').trim();
    const imp = espImporte_(c['Importe']);
    const monto = imp === '' ? '' : Math.abs(imp);
    if (c['Tipo'] === 'Emitido') {
      const destino = c['Destino'] || c['Titular'];
      const fila = [espNumeroDeId_(id, 'CH-'), c['Persona'], espFecha_(c['Fecha de Emisión']), espFecha_(c['Fecha de Pago']),
        et.deFila(c['Banco'], c['Tipo de Cuenta'], c['N° de Cuenta']), c['Persona'], destino, espEntero_(c['Chequera']),
        espEntero_(c['N° de Cheque']), monto === '' ? '' : -monto, c['Estado'] || 'Pendiente', espFecha_(c['Fecha de Débito'], true), c['Concepto']];
      ch.push(fila);
      flujo.push(['CH', fila[0], fila[1], fila[3], fila[5], destino, fila[9], fila[10], c['Concepto']]);
    } else if (c['Tipo'] === 'De terceros') {
      const fila = [espNumeroDeId_(id, 'CHT-'), c['Persona'], espFecha_(c['Fecha de Emisión']), espFecha_(c['Fecha de Pago']),
        c['Banco Emisor'] || c['Banco Aceptante'], c['Titular'], c['Destino'], espEntero_(c['N° de Cheque']), monto,
        c['Estado'] || 'En cartera', espFecha_(c['Fecha de Débito'], true), c['Concepto']];
      cht.push(fila);
      flujo.push(['CH T', fila[0], fila[1], fila[3], fila[5], fila[6], monto, fila[9], c['Concepto']]);
    }
  });
  todas.push({
    nombre: 'CH', color: ESP_COLOR.amarillo, filas: espOrdenar_(ch, [3, 2, 8, 0]), congelar: [1, 1], filtro: true,
    titulos: ['N°', 'Persona', 'Fecha emision', 'Fecha vto', 'Banco', 'Origen', 'Destino', 'Chequera', 'Numero de ins', 'Monto', 'Condicion', 'Fecha debito', 'Concepto'],
    anchos: [4.75, 14.63, 12.63, 12.63, 15, 12.63, 34.13, 13.13, 12.63, 13.25, 12.63, 12.63, 70.5], fechas: [2, 3, 11], importes: [9], enteros: [0, 7, 8],
    listas: {
      1: espLista_(['A. Sammartino', 'Darcla'], ch.map(f => f[1])),
      4: espLista_(['Hipotecario CC', 'Bancor CC', 'BBVA CC 5616', 'BBVA CC 9282', 'Ciudad CC'], ch.map(f => f[4])),
      10: espLista_(ESTADOS_CHEQUE_EMITIDO.concat(['Devolucion']), ch.map(f => f[10]))
    }
  });
  const ultFlujo = espOrdenar_(flujo, [3, 0, 1]);
  todas.push({
    nombre: 'CH T', color: ESP_COLOR.amarillo, filas: espOrdenar_(cht, [3, 2, 11, 7, 0]), congelar: [1, 1], filtro: true,
    titulos: ['N°', 'Persona', 'Fecha emision', 'Fecha vto', 'Banco aceptante', 'Origen', 'Destino', 'Numero de ins', 'Monto', 'Condicion', 'Fecha acred/endoso', 'Concepto'],
    anchos: [4.75, 14.63, 12.63, 12.63, 17, 32.13, 27.38, 12.63, 12.75, 12.63, 11.63, 79.75], fechas: [2, 3, 10], importes: [8], enteros: [0, 7],
    listas: {
      1: espLista_(['A. Sammartino', 'Darcla'], cht.map(f => f[1])),
      4: espLista_(['Bancor', 'BBVA', 'Hipotecario', 'Fisico'], cht.map(f => f[4])),
      9: espLista_(['En cartera', 'Depositado', 'Endosado', 'EPYME', 'Anulado', 'Rechazado', 'Devolucion', 'Caducado', 'Descuento'], cht.map(f => f[9]))
    },
    // Total en cartera, como en la planilla (N1:O1).
    extra: (sh, ult) => {
      sh.getRange(1, 14).setValue('TOTAL EN CARTERA').setFontWeight('bold');
      sh.getRange(1, 15).setFormula('=SUMIFS(I2:I' + ult + ',J2:J' + ult + ',"En cartera",K2:K' + ult + ',"")').setNumberFormat(ESP_IMPORTE).setFontWeight('bold');
      sh.setColumnWidth(14, espPx_(17.88));
      sh.setColumnWidth(15, espPx_(14.13));
    }
  });

  // ----- FCI y Bolsa: las mismas columnas que la app -----
  const fci = d.fci.map(f => [f['Persona'], espFecha_(f['Fecha']), f['Banco'], f['Fondo'], f['Movimiento'], f['Solicitud o rendimiento'],
    f['Moneda'] === 'USD' ? 'Usd' : (f['Moneda'] || 'Pesos'), espImporte_(f['Monto'])]);
  todas.push({
    nombre: 'FCI', color: ESP_COLOR.verde, filas: espOrdenar_(fci, [1]), congelar: [1, 0], filtro: true,
    titulos: ['Persona', 'Fecha', 'Banco', 'Fondo', 'Movimiento', 'Solicitud o rendimiento', 'Moneda', 'Monto'],
    anchos: [14.5, 12.63, 14.75, 23.63, 12.63, 18, 12.63, 14.13], fechas: [1], importes: [7],
    listas: {
      0: espLista_(['A. Sammartino', 'Darcla'], fci.map(f => f[0])), 2: espLista_(['BBVA', 'BBVA CA', 'BBVA CC', 'Bancor', 'Bancor CC', 'Ciudad', 'Ciudad CC', 'Hipotecario', 'Hipotecario CA', 'Hipotecario CC', 'Macro', 'Macro CC', 'Macro CA'], fci.map(f => f[2])),
      4: espLista_(['Saldo', 'Rescate', 'Suscripcion'], fci.map(f => f[4])), 6: espLista_(['Pesos', 'Usd'], fci.map(f => f[6]))
    },
    filaSi: { col: 'E', valor: 'Saldo', color: '#ffff00' }
  });
  const bolsa = d.bolsa.map(b => [espFecha_(b['Fecha de carga']), espFecha_(b['Fecha de pago']), espEntero_(b['Numero de cheque']), b['ID'], b['ALYC'], b['SGR/Emisor'],
    b['Moneda'], espImporte_(b['Monto']), b['Condicion'], espFecha_(b['Fecha de debito'], true), b['Destino'], b['Concepto']]);
  todas.push({
    nombre: 'Bolsa', color: ESP_COLOR.verde, filas: espOrdenar_(bolsa, [1, 0, 9, 2]), congelar: [1, 0], filtro: true,
    titulos: ['Fecha de carga', 'Fecha de pago', 'Numero de cheque', 'ID', 'ALYC', 'SGR/Emisor', 'Moneda', 'Monto', 'Condicion', 'Fecha de debito', 'Destino', 'Concepto'],
    anchos: [12.63, 12.63, 12.63, 22.38, 12.63, 27.75, 14.63, 13.25, 20.63, 12.63, 20.63, 25.13], fechas: [0, 1, 9], importes: [7], enteros: [2],
    listas: {
      4: espLista_(['ACA Valores', 'S&C', 'INVIU', 'Cocos Capital SA', 'Rosario Valores SA'], bolsa.map(f => f[4])),
      6: espLista_(['Pesos', 'USD Billete', 'USD Oficial'], bolsa.map(f => f[6])),
      8: espLista_(['Pendiente de firma', 'Pendiente de aval', 'Custodia depositante', 'Negociado', 'Pagado', 'Devolucion', 'Rescatado', 'En cartera', 'Endosado', 'Depositado', 'Anulado'], bolsa.map(f => f[8]))
    },
    resaltar: [{ col: 5, texto: 'NO GARANTIZADO', color: '#ffff00' }, { col: 6, texto: 'NO GARANTIZADO', color: '#ffff00' }]
  });

  // ----- Flujo de fondos (oculta): todo junto, como en la planilla -----
  todas.push({
    nombre: 'Flujo de fondos', oculta: true, color: ESP_COLOR.amarillo, filas: ultFlujo, congelar: [1, 2], filtro: true,
    titulos: ['Instrumento', 'N°', 'Persona', 'Fecha', 'Origen', 'Destino', 'Monto', 'Condicion', 'Concepto'],
    anchos: [12.63, 6, 14.63, 12.63, 20.75, 26.75, 14.13, 12.63, 51.38], fechas: [3], importes: [6], enteros: [1]
  });

  // ----- Planes de pago -----
  const planes = d.comp.filter(c => c['Categoría'] === 'Plan de pago').map(c => {
    const m = /(\d+)\s+de\s+(\d+)/i.exec(c['Detalle'] || '');
    const monto = espImporte_(c['Monto'] || c['Monto Estimado']);
    return [espFecha_(c['Fecha de Vencimiento']), c['Concepto'], m ? Number(m[1]) : '', m ? Number(m[2]) : '', c['Cuenta'], c['Estado'] || 'Pendiente', monto === '' ? '' : -Math.abs(monto)];
  });
  todas.push({
    nombre: 'Planes de pago', color: ESP_COLOR.azul, filas: espOrdenar_(planes, [0]), congelar: [1, 0], filtro: true,
    titulos: ['Fecha vto.', 'N° de plan', 'Cuota', 'Total cuotas', 'Cuenta', 'Condicion', 'Monto'],
    anchos: [12.63, 19.38, 12.63, 12.63, 12.63, 12.63, 12.63], fechas: [0], importes: [6],
    listas: { 4: espLista_(['Bancor', 'Hipotecario', 'BBVA', 'CC BNA'], planes.map(f => f[4])), 5: ['Pendiente', 'Pagado'] },
    resaltar: [0, 1, 2, 3, 4, 5].map(i => ({ col: i, texto: 'Pendiente', color: '#ffff00' }))
  });

  // ----- Tarjetas y Pagos mensuales: una hoja por año; los años anteriores, ocultos -----
  const anioDe = c => { const iso = dmaAIso_(c['Fecha de Vencimiento']); return iso ? parseInt(iso.substring(0, 4), 10) : 0; };
  const anios = {};
  d.comp.forEach(c => { if (['Tarjeta', 'Pago mensual', 'Plan de pago'].indexOf(c['Categoría']) >= 0 && anioDe(c)) anios[anioDe(c)] = true; });
  anios[d.anio] = true;
  Object.keys(anios).map(Number).sort().forEach(anio => {
    const delAnio = d.comp.filter(c => anioDe(c) === anio);
    const tarjetas = delAnio.filter(c => c['Categoría'] === 'Tarjeta');
    // Los años sin datos no tienen hoja (salvo el actual, que siempre está).
    if (tarjetas.length || anio === d.anio) todas.push(espTarjetas_(tarjetas, anio, anio < d.anio));
    if (delAnio.length || anio === d.anio) todas.push(espPagosMensuales_(delAnio, anio, anio < d.anio));
  });

  // EFT de años anteriores (EFT 2025…), ocultas como en la planilla.
  Object.keys(eftPorAnio).filter(Boolean).sort().forEach(a => todas.push(eft('EFT ' + a, eftPorAnio[a], true)));
  return todas;
}

function espMesDe_(c) {
  const iso = dmaAIso_(c['Fecha de Vencimiento']);
  return iso ? parseInt(iso.substring(5, 7), 10) - 1 : -1;
}

/** Tarjetas: un bloque por tarjeta (estado por mes, monto en pesos y en dólares, vencimiento) y los totales. */
function espTarjetas_(comp, anio, oculta) {
  const tarjetas = [];
  const porTarjeta = {};
  comp.forEach(c => {
    const nombre = String(c['Concepto'] || '').trim();
    const m = espMesDe_(c);
    if (!nombre || m < 0) return;
    if (!porTarjeta[nombre]) { porTarjeta[nombre] = { estado: {}, pesos: {}, usd: {}, venc: {} }; tarjetas.push(nombre); }
    const t = porTarjeta[nombre];
    const usd = c['Moneda'] === 'USD';
    const monto = espImporte_(c['Monto']);
    if (!usd || !t.estado[m]) t.estado[m] = c['Estado'] || 'Pendiente';
    if (monto !== '') (usd ? t.usd : t.pesos)[m] = -Math.abs(monto);
    if (!t.venc[m]) t.venc[m] = espFecha_(c['Fecha de Vencimiento']);
  });
  const filas = [], estados = [], nombres = [];
  const fila = (titulo, mapa) => [titulo].concat(ESP_MESES.map((x, i) => mapa[i] === undefined ? '' : mapa[i]));
  tarjetas.forEach(n => {
    const t = porTarjeta[n];
    nombres.push(filas.length);
    estados.push(filas.length);
    filas.push(fila(n, t.estado));
    filas.push(fila('Monto pesos', t.pesos));
    filas.push(fila('Monto usd', t.usd));
    filas.push(fila('Vencimiento', t.venc));
  });
  const nDatos = filas.length;
  filas.push(fila('', {}), fila('', {}));
  const filaTotal = filas.length + 2;  // fila de la hoja (la 1 es la de títulos)
  filas.push(['TOTAL PESOS'].concat(ESP_MESES.map(() => '')), ['TOTAL USD'].concat(ESP_MESES.map(() => '')));
  return {
    nombre: 'Tarjetas ' + anio, oculta: oculta, color: ESP_COLOR.rojo, colores: { 0: '' }, filas: filas, congelar: [1, 1], filtro: false, sinOrden: true,
    titulos: [''].concat(ESP_MESES), anchos: [19.13].concat(ESP_MESES.map((x, i) => i === 5 ? 13.25 : 12.63)), sinBordesDatos: true,
    extra: (sh) => {
      const ultDatos = Math.max(nDatos + 1, 2);
      for (let j = 0; j < 12; j++) {
        const col = espCol_(j + 2);
        sh.getRange(filaTotal, j + 2).setFormula('=SUMIF($A$2:$A$' + ultDatos + ',"Monto pesos",' + col + '2:' + col + ultDatos + ')');
        sh.getRange(filaTotal + 1, j + 2).setFormula('=SUMIF($A$2:$A$' + ultDatos + ',"Monto usd",' + col + '2:' + col + ultDatos + ')');
      }
      sh.getRange(filaTotal, 1, 2, 13).setFontWeight('bold');
      sh.getRange(filaTotal, 2, 2, 12).setNumberFormat(ESP_IMPORTE);
      nombres.forEach(i => {
        const r = i + 2;
        sh.getRange(r, 1).setBackground(ESP_COLOR.oro).setFontWeight('bold');
        sh.getRange(r, 2, 1, 12).setBackground(ESP_COLOR.oro)
          .setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(['Pendiente', 'Pagado'], true).setAllowInvalid(true).build());
        sh.getRange(r + 1, 2, 2, 12).setNumberFormat(ESP_IMPORTE);
        sh.getRange(r + 3, 2, 1, 12).setNumberFormat(ESP_FECHA);
        sh.getRange(r, 1, 4, 13).setBorder(true, true, true, true, null, null, '#000000', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
      });
    }
  };
}

/** Pagos mensuales: una fila por concepto y, por mes, el importe y el estado; abajo el total y lo que falta pagar. */
function espPagosMensuales_(comp, anio, oculta) {
  const orden = [], filasPor = {};
  const agregar = (nombre, m, monto, estado) => {
    if (!filasPor[nombre]) { filasPor[nombre] = { monto: {}, estado: {} }; orden.push(nombre); }
    const f = filasPor[nombre];
    if (monto !== '') f.monto[m] = (f.monto[m] || 0) + monto;
    // Varias cuotas o tarjetas en el mismo renglón: queda pendiente si alguna lo está.
    f.estado[m] = f.estado[m] === 'Pendiente' || estado === 'Pendiente' ? 'Pendiente' : (estado || f.estado[m] || '');
  };
  const montoDe = c => { const v = espImporte_(c['Monto']); return v === '' ? '' : Math.abs(v); };
  comp.filter(c => c['Categoría'] === 'Tarjeta' && c['Moneda'] !== 'USD').forEach(c => {
    const m = espMesDe_(c); if (m >= 0) agregar('Tarjeta ' + String(c['Concepto'] || '').trim(), m, montoDe(c), c['Estado']);
  });
  comp.filter(c => c['Categoría'] === 'Pago mensual').forEach(c => {
    const m = espMesDe_(c); if (m >= 0 && String(c['Concepto'] || '').trim()) agregar(String(c['Concepto']).trim(), m, montoDe(c), c['Estado']);
  });
  comp.filter(c => c['Categoría'] === 'Plan de pago').forEach(c => {
    const m = espMesDe_(c); if (m >= 0) agregar('Planes de pago', m, montoDe(c), c['Estado']);
  });
  const filas = orden.map(n => {
    const f = filasPor[n];
    const r = [n];
    for (let m = 0; m < 12; m++) r.push(f.monto[m] === undefined ? '' : Math.round(f.monto[m] * 100) / 100, f.estado[m] || '');
    return r;
  });
  const nDatos = filas.length;
  const vacia = () => Array(25).fill('');
  filas.push(vacia(), vacia(), vacia());
  const titulos = ['Concepto'];
  ESP_MESES.forEach(m => titulos.push(m, ''));
  const anchos = [28];
  ESP_MESES.forEach(() => anchos.push(12.63, 3.63));
  return {
    nombre: 'Pagos mensuales ' + anio, oculta: oculta, color: ESP_COLOR.rosa, colores: { 0: ESP_COLOR.oro }, filas: filas, congelar: [1, 1], filtro: false, sinOrden: true,
    titulos: titulos, anchos: anchos, sinBordesDatos: true,
    extra: (sh) => {
      const ult = Math.max(nDatos + 1, 2);
      const fTotal = nDatos + 2, fPagar = nDatos + 4;
      sh.getRange(fTotal, 1).setValue('TOTAL').setFontWeight('bold');
      sh.getRange(fPagar, 1).setValue('A PAGAR').setFontWeight('bold');
      for (let m = 0; m < 12; m++) {
        const cm = espCol_(2 + m * 2), ce = espCol_(3 + m * 2);
        sh.getRange(fTotal, 2 + m * 2).setFormula('=SUM(' + cm + '2:' + cm + ult + ')');
        sh.getRange(fPagar, 2 + m * 2).setFormula('=SUMIFS(' + cm + '2:' + cm + ult + ',' + ce + '2:' + ce + ult + ',"Pendiente")');
      }
      if (nDatos) {
        sh.getRange(2, 1, nDatos, 1).setBackground(ESP_COLOR.amarillo).setFontWeight('bold');
        for (let m = 0; m < 12; m++) {
          sh.getRange(2, 2 + m * 2, nDatos, 1).setNumberFormat(ESP_IMPORTE);
          sh.getRange(2, 3 + m * 2, nDatos, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(['Pendiente', 'Pagado'], true).setAllowInvalid(true).build());
        }
        sh.getRange(2, 1, nDatos, 25).setBorder(true, true, true, true, true, null, '#000000', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
      }
      sh.getRange(fTotal, 2, 3, 24).setNumberFormat(ESP_IMPORTE);
      sh.getRange(fTotal, 1, 3, 25).setFontWeight('bold');
    }
  };
}

/**
 * Resumen del día: saldo de cada cuenta en pesos y en dólares (el último cargado), el FCI de cada
 * banco y el total; a la derecha, el listado de cuentas (banco, tipo, CBU y alias).
 */
function espResumen_(d, et) {
  // Último saldo de cada cuenta y del FCI de cada banco.
  const ultimo = {};
  d.saldos.forEach(s => {
    const iso = dmaAIso_(s['Fecha']);
    const k = s['Tipo'] === 'FCI' ? 'FCI|' + bancoCanon_(s['Banco']) + '|' + (s['Moneda'] === 'USD' ? 'USD' : 'Pesos') : s['Cuenta ID'];
    if (!k || !iso) return;
    if (!ultimo[k] || ultimo[k].iso <= iso) ultimo[k] = { iso: iso, saldo: espImporte_(s['Saldo']) };
  });
  const empresa = String(empresa_() || '').toLowerCase().replace(/(^|\s)\S/g, x => x.toUpperCase());
  const filas = [];
  const grupos = [];  // {desde, hasta} de cada banco, para la fórmula del total
  const bloque = (usd) => {
    const desde = filas.length;
    const cuentas = d.cuentas.filter(c => (c['Moneda'] === 'USD') === usd);
    const bancos = [];
    cuentas.forEach(c => { if (bancos.indexOf(c['Banco']) < 0) bancos.push(c['Banco']); });
    bancos.forEach(b => {
      const delBanco = cuentas.filter(c => c['Banco'] === b);
      const inicio = filas.length;
      const fci = ultimo['FCI|' + bancoCanon_(b) + '|' + (usd ? 'USD' : 'Pesos')];
      delBanco.forEach((c, i) => {
        const s = ultimo[c['ID']];
        filas.push([et.deCuenta(c), s ? s.saldo : '', i === 0 ? (fci ? fci.saldo : 0) : '', '']);
      });
      grupos.push({ desde: inicio, hasta: filas.length - 1 });
    });
    return { desde: desde, hasta: filas.length - 1 };
  };
  const pesos = bloque(false);
  filas.push(['', '', '', '']);  // total en pesos
  const filaTotalPesos = filas.length - 1;
  filas.push(['', '', '', ''], ['', '', '', ''], ['', '', '', '']);
  const filaTitUsd = filas.length;
  filas.push([empresa + ' U$D', 'Cuentas', 'FCI', 'TOTAL']);
  const usd = bloque(true);
  filas.push(['', '', '', '']);
  const filaTotalUsd = filas.length - 1;
  // Listado de cuentas en G:J, desde la fila 2.
  const listado = d.cuentas.map(c => [nombreBancoLargo_(c['Banco']), (c['Tipo de Cuenta'] === 'Cuenta corriente' ? 'Cuenta corriente' : 'Caja de ahorro') + (c['Moneda'] === 'USD' ? ' USD' : ''), c['CBU'], c['Alias']]);
  while (filas.length < listado.length) filas.push(['', '', '', '']);
  const completas = filas.map((f, i) => f.concat(['', ''], listado[i] || ['', '', '', '']));
  return {
    nombre: 'Resumen del día ' + d.anio, color: ESP_COLOR.celeste, colores: { 3: ESP_COLOR.rosa, 6: '', 7: '', 8: '', 9: '' },
    titulos: [empresa + ' $', 'Cuentas', 'FCI', 'TOTAL', '', '', 'Banco', 'Cuenta', 'CBU', 'Alias'], filas: completas,
    congelar: [1, 0], filtro: false, sinOrden: true, sinBordesDatos: true, textos: [8],
    anchos: [14.5, 13.25, 14.13, 14.13, 12.63, 12.63, 23, 16, 21.38, 21.5],
    extra: (sh) => {
      grupos.forEach(g => sh.getRange(g.desde + 2, 4).setFormula('=SUM(B' + (g.desde + 2) + ':C' + (g.hasta + 2) + ')'));
      const total = (fila, b) => { if (b.hasta >= b.desde) sh.getRange(fila + 2, 4).setFormula('=SUM(D' + (b.desde + 2) + ':D' + (b.hasta + 2) + ')').setFontWeight('bold'); };
      total(filaTotalPesos, pesos);
      total(filaTotalUsd, usd);
      const marcar = (b) => { if (b.hasta >= b.desde) sh.getRange(b.desde + 2, 1, b.hasta - b.desde + 1, 1).setBackground(ESP_COLOR.amarillo).setFontWeight('bold'); };
      marcar(pesos);
      marcar(usd);
      sh.getRange(filaTitUsd + 2, 1, 1, 3).setBackground(ESP_COLOR.celeste).setFontWeight('bold');
      sh.getRange(filaTitUsd + 2, 4).setBackground(ESP_COLOR.rosa).setFontWeight('bold');
      sh.getRange(2, 2, completas.length, 3).setNumberFormat(ESP_IMPORTE);
      sh.getRange(1, 7, Math.max(listado.length, 1) + 1, 4).setBorder(true, true, true, true, true, true, '#000000', SpreadsheetApp.BorderStyle.SOLID);
      sh.getRange(1, 1, Math.max(pesos.hasta, 0) + 3, 4).setBorder(true, true, true, true, true, null, '#000000', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
    }
  };
}

/** El nombre del banco como en el listado de cuentas de la planilla ("Bancor" → "Bco. de la prov. de Córdoba"). */
function nombreBancoLargo_(b) {
  const k = claveTexto(b);
  if (k === 'bancor') return 'Bco. de la prov. de Córdoba';
  if (k === 'nacion') return 'Bco. de la Nación';
  return String(b || '');
}

// ---------------------------------------------------------------------------------------------
// Escritura con formato
// ---------------------------------------------------------------------------------------------

/** Letra de una columna (1 → A, 27 → AA). */
function espCol_(n) {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** Ancho de columna de Excel (caracteres) → píxeles de Google Sheets (12,63 → 100). */
function espPx_(w) {
  return Math.max(20, Math.round(w * 7.92));
}

/** La hoja espejo con ese nombre, vacía y sin formato; null si ya hay una hoja de otro con ese nombre. */
function espHoja_(ss, nombre) {
  let sh = ss.getSheetByName(nombre);
  if (sh && !sh.getDeveloperMetadata().some(m => m.getKey() === MARCA_ESPEJO)) {
    if (sh.getLastRow() > 0 || sh.getLastColumn() > 0) return null;  // no la armó la app: no se toca
    sh.addDeveloperMetadata(MARCA_ESPEJO, '1');
  }
  if (!sh) {
    sh = ss.insertSheet(nombre, ss.getNumSheets());
    sh.addDeveloperMetadata(MARCA_ESPEJO, '1');
  }
  if (!sh.getProtections(SpreadsheetApp.ProtectionType.SHEET).length) {
    sh.protect().setWarningOnly(true).setDescription(ESP_NOTA);
  }
  const filtro = sh.getFilter();
  if (filtro) filtro.remove();
  sh.clearConditionalFormatRules();
  sh.setFrozenRows(0);
  sh.setFrozenColumns(0);
  const todo = sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns());
  todo.clearDataValidations();
  todo.clearNote();
  sh.clear();
  return sh;
}

/** Deja la hoja con exactamente esas filas y columnas (las celdas cuentan para el límite del libro). */
function espTamano_(sh, filas, cols) {
  const fr = sh.getMaxRows(), fc = sh.getMaxColumns();
  if (fr < filas) sh.insertRowsAfter(fr, filas - fr);
  else if (fr > filas) sh.deleteRows(filas + 1, fr - filas);
  if (fc < cols) sh.insertColumnsAfter(fc, cols - fc);
  else if (fc > cols) sh.deleteColumns(cols + 1, fc - cols);
}

function espEscribir_(ss, c) {
  const sh = espHoja_(ss, c.nombre);
  if (!sh) return false;
  const nc = c.titulos.length;
  const n = c.filas.length;
  // Lugar para seguir creciendo, como la planilla (sus hojas tienen 1.000 a 5.000 filas).
  const filasHoja = Math.max(n + 1, c.sinOrden ? n + 1 : Math.ceil((n + 200) / 500) * 500);
  const colsExtra = c.nombre === 'EFT' || /^EFT \d{4}$/.test(c.nombre) ? 18 : c.nombre === 'CH T' ? 15 : 0;
  espTamano_(sh, Math.max(filasHoja, 2), Math.max(nc, colsExtra));
  const ultFila = sh.getMaxRows();
  sh.getRange(1, 1, ultFila, sh.getMaxColumns()).setFontFamily('Arial').setFontSize(10).setVerticalAlignment('bottom');

  // Títulos.
  const tit = sh.getRange(1, 1, 1, nc);
  tit.setValues([c.titulos]).setFontWeight('bold').setBackground(c.color)
    .setBorder(true, true, true, true, true, null, '#000000', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  Object.keys(c.colores || {}).forEach(i => sh.getRange(1, Number(i) + 1).setBackground(c.colores[i] || null));
  if (c.titulos[0] === 'N°') sh.getRange(1, 1).setHorizontalAlignment('center');
  sh.getRange(1, 1).setNote(ESP_NOTA);

  // Datos.
  if (n) {
    const datos = sh.getRange(2, 1, n, nc);
    (c.textos || []).forEach(j => sh.getRange(2, j + 1, n, 1).setNumberFormat('@'));
    datos.setValues(c.filas.map(f => f.slice(0, nc).map(v => v == null ? '' : v)));
    if (!c.sinBordesDatos) datos.setBorder(null, true, true, true, true, null, '#000000', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  }
  const cuerpo = (j) => sh.getRange(2, j + 1, ultFila - 1, 1);
  (c.fechas || []).forEach(j => cuerpo(j).setNumberFormat(ESP_FECHA));
  (c.importes || []).forEach(j => cuerpo(j).setNumberFormat(ESP_IMPORTE));
  (c.enteros || []).forEach(j => cuerpo(j).setNumberFormat('0'));
  if (c.titulos[0] === 'N°') cuerpo(0).setHorizontalAlignment('center').setFontWeight('bold');

  // Desplegables: aceptan otros valores (los de la app se respetan tal cual).
  Object.keys(c.listas || {}).forEach(j => {
    const lista = c.listas[j];
    if (!lista.length) return;
    cuerpo(Number(j)).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(lista, true).setAllowInvalid(true).build());
  });

  // Colores condicionales, como en la planilla.
  const reglas = [];
  (c.resaltar || []).forEach(r => reglas.push(SpreadsheetApp.newConditionalFormatRule().whenTextContains(r.texto).setBackground(r.color).setRanges([cuerpo(r.col)]).build()));
  if (c.filaSi) {
    reglas.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied('=$' + c.filaSi.col + '2="' + c.filaSi.valor + '"')
      .setBackground(c.filaSi.color).setRanges([sh.getRange(2, 1, ultFila - 1, nc)]).build());
  }
  if (reglas.length) sh.setConditionalFormatRules(reglas);

  // Anchos, filas y columnas fijas, filtro.
  (c.anchos || []).forEach((w, j) => { if (j < sh.getMaxColumns()) sh.setColumnWidth(j + 1, espPx_(w)); });
  if (c.congelar) { sh.setFrozenRows(c.congelar[0]); sh.setFrozenColumns(c.congelar[1]); }
  if (c.filtro) sh.getRange(1, 1, ultFila, nc).createFilter();
  if (c.extra) c.extra(sh, ultFila);
  if (c.oculta) { if (!sh.isSheetHidden()) sh.hideSheet(); }
  else if (sh.isSheetHidden()) sh.showSheet();
  return true;
}
