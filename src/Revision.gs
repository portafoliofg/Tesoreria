/**
 * Revisión del día: la app busca sola lo que está mal o se quedó sin hacer, y avisa.
 *
 * Qué revisa (cada punto es un grupo de la vista "Revisión del día"):
 *  - Cheques vencidos sin estado: pendientes o en cartera con fecha de pago ya pasada (últimos 30 días;
 *    los más viejos van juntos en un solo renglón, porque ya deberían estar Caducados).
 *  - Saldos sin cargar: cuentas con el último saldo informado hace más de N días (y menos de 60: las que
 *    no tienen saldo hace más tiempo se toman como cuentas sin uso).
 *  - Cuentas en negativo y caja por debajo del mínimo (cuentas + FCI en pesos, si hay un mínimo cargado).
 *  - Movimientos que parecen repetidos (misma cuenta, fecha, importe, sentido y contraparte, últimos 60
 *    días) y cheques cargados dos veces (mismo tipo, banco y número).
 *  - Compromisos y facturas vencidos sin pagar (las facturas solo para quien tiene acceso a Facturas).
 *  - Anticipos sin aplicar: cuentas de anticipos con saldo a favor que lleva más de N días sin factura.
 *  - Lo que vence hoy o el próximo día hábil: cheques emitidos, compromisos y facturas.
 *  - Rechazos nuevos en el BCRA de libradores con cheques en cartera (lo revisa la corrida de la mañana).
 *  - Cheques que el BCRA informa rechazados y en la app tienen otro estado (en cartera, depositado…).
 *  - Cheques rechazados sin resolver (estado Rechazado y su seguimiento en la hoja Rechazos no está
 *    Reemplazado, Cobrado ni Incobrable): sin gestionar, más de 15 días sin novedades o próximo paso vencido.
 *
 * La vista la calcula en el momento (obtenerRevision). Además, revisarAlertas (el activador de cada
 * hora, ver Código.gs) llama a revisionDeLaManana_: una vez por día, desde la hora configurada, consulta
 * el BCRA y manda el resumen por WhatsApp a los usuarios que lo tienen configurado.
 * "Ignorar" un renglón lo saca de la revisión para todos (se guarda su clave; se puede deshacer).
 *
 * Propiedades del script: REVISION_CONFIG, REVISION_ULTIMA, REVISION_IGNORADOS, REVISION_BCRA y
 * REVISION_BCRA_NOV.
 */

const PROP_REV_CONFIG = 'REVISION_CONFIG';
const PROP_REV_ULTIMA = 'REVISION_ULTIMA';
const PROP_REV_IGNORADOS = 'REVISION_IGNORADOS';
const PROP_REV_BCRA = 'REVISION_BCRA';
const PROP_REV_BCRA_NOV = 'REVISION_BCRA_NOV';
const REV_MAX_IGNORADOS = 150;
const REV_MAX_BCRA = 150;          // CUIT que se revisan en el BCRA por mañana
const REV_DIAS_NOVEDAD_BCRA = 14;  // cuántos días se muestra un rechazo nuevo

const REV_CONFIG_DEFECTO = { hora: 7, whatsapp: true, saldoMinimo: 0, diasSaldo: 4, diasAnticipo: 60 };

function revConfig_() {
  let c = {};
  try { c = JSON.parse(propiedades_().getProperty(PROP_REV_CONFIG) || '{}') || {}; } catch (e) { c = {}; }
  return Object.assign({}, REV_CONFIG_DEFECTO, c);
}

function revJson_(prop, defecto) {
  try { const v = JSON.parse(propiedades_().getProperty(prop) || 'null'); return v == null ? defecto : v; } catch (e) { return defecto; }
}

/** "dd/mm/aaaa" o "aaaa-mm-dd" (con o sin hora) → "aaaa-mm-dd"; '' si no es una fecha. */
function revIso_(s) {
  const t = String(s || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.substring(0, 10);
  const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2) : '';
}

function revDias_(desdeIso, hastaIso) {
  return Math.round((Date.UTC(+hastaIso.substring(0, 4), +hastaIso.substring(5, 7) - 1, +hastaIso.substring(8, 10)) -
    Date.UTC(+desdeIso.substring(0, 4), +desdeIso.substring(5, 7) - 1, +desdeIso.substring(8, 10))) / 86400000);
}

/** El próximo día hábil después de hoy (sábado y domingo no cuentan; los feriados sí). */
function revProximoHabil_(hoy) {
  let d = sumarDias(hoy, 1);
  while (diaSemana(d) > 5) d = sumarDias(d, 1);
  return d;
}

function revImporte_(n, moneda) {
  return moneda === 'USD' ? 'U$S ' + formatoPesos(n).replace('$ ', '') : formatoPesos(n);
}

const REV_GRUPOS = [
  { id: 'bcraCheques', titulo: 'Rechazados según el BCRA (en la app figuran con otro estado)', nivel: 'alto', vista: 'cheques' },
  { id: 'bcra', titulo: 'Rechazos nuevos en el BCRA', nivel: 'alto', vista: 'cheques' },
  { id: 'rechazados', titulo: 'Cheques rechazados sin resolver', nivel: 'alto', vista: 'cheques' },
  { id: 'negativo', titulo: 'Cuentas en negativo', nivel: 'alto', vista: 'flujo' },
  { id: 'minimo', titulo: 'Caja por debajo del mínimo', nivel: 'alto', vista: 'flujo' },
  { id: 'cheques', titulo: 'Cheques vencidos sin estado', nivel: 'medio', vista: 'cheques' },
  { id: 'compromisos', titulo: 'Compromisos vencidos sin pagar', nivel: 'medio', vista: 'compromisos' },
  { id: 'facturas', titulo: 'Facturas vencidas sin pagar', nivel: 'medio', vista: 'facturas', soloFacturas: true },
  { id: 'saldos', titulo: 'Saldos sin cargar', nivel: 'medio', vista: 'inicio' },
  { id: 'repetidos', titulo: 'Posibles duplicados', nivel: 'medio', vista: 'transferencias' },
  { id: 'anticipos', titulo: 'Anticipos sin aplicar', nivel: 'bajo', vista: 'anticipos' },
  { id: 'manana', titulo: 'Vence hoy o el próximo día hábil', nivel: 'info', vista: 'compromisos' }
];

/**
 * Calcula la revisión. conFacturas: incluir las facturas (solo para quien tiene acceso a Facturas).
 * Devuelve {hoy, grupos: [{id, titulo, nivel, vista, items: [{k, texto, detalle, importe, moneda}]}], ignorados}.
 */
function calcularRevision_(hoy, conFacturas) {
  const cfg = revConfig_();
  const ignorados = {};
  revJson_(PROP_REV_IGNORADOS, []).forEach(x => { if (x && x.k) ignorados[x.k] = true; });
  const items = {};
  REV_GRUPOS.forEach(g => { items[g.id] = []; });
  const agregar = (grupo, it) => { if (!ignorados[it.k]) items[grupo].push(it); };
  const manana = revProximoHabil_(hoy);

  // ----- Cheques -----
  const cheques = leerFilas_(SHEET_CHEQUES, HEADERS_CHEQUES);
  let viejos = 0, viejosTotal = 0;
  cheques.forEach(c => {
    if (c['Conciliación'] || ESTADOS_ABIERTOS_SRV.indexOf(claveTexto(c['Estado'])) < 0) return;
    const iso = revIso_(c['Fecha de Pago']);
    if (!iso) return;
    const moneda = c['Moneda'] === 'USD' ? 'USD' : 'Pesos';
    const imp = Math.abs(importeANumero(c['Importe']));
    const emitido = c['Tipo'] === 'Emitido';
    const nombre = (emitido ? 'Emitido' : 'De terceros') + ' N° ' + (c['N° de Cheque'] || 's/n') + ' · ' + (c['Banco'] || '') + ' · ' + (c['Titular'] || c['Destino'] || 's/titular');
    if (iso < hoy) {
      const dias = revDias_(iso, hoy);
      if (dias > 30) { viejos++; viejosTotal += moneda === 'Pesos' ? imp : 0; return; }
      agregar('cheques', { k: 'ch|' + c['Tipo'] + '|' + c['Banco'] + '|' + c['N° de Cheque'], texto: nombre,
        detalle: 'Venció el ' + isoAMostrar(iso) + ' (hace ' + dias + (dias === 1 ? ' día' : ' días') + ') y sigue ' + (c['Estado'] || 'sin estado') + (emitido ? ': ¿ya se debitó?' : ': ¿se depositó o endosó?'),
        importe: imp, moneda: moneda, fecha: iso });
    } else if (emitido && iso <= manana) {
      agregar('manana', { k: 'mch|' + c['Banco'] + '|' + c['N° de Cheque'] + '|' + iso, texto: 'Cheque emitido N° ' + (c['N° de Cheque'] || 's/n') + ' · ' + (c['Destino'] || c['Titular'] || ''),
        detalle: 'Se debita el ' + isoAMostrar(iso), importe: imp, moneda: moneda, fecha: iso });
    }
  });
  if (viejos) {
    agregar('cheques', { k: 'ch-viejos|' + hoy.substring(0, 7), texto: viejos + ' cheque(s) vencidos hace más de 30 días',
      detalle: 'Siguen pendientes o en cartera: pasalos a Pagado, Depositado, Endosado o Caducado.', importe: viejosTotal, moneda: 'Pesos', fecha: '' });
  }

  // Cheques cargados dos veces: mismo tipo, banco y número.
  const vistos = {};
  cheques.forEach(c => {
    const num = soloDigitos(c['N° de Cheque']);
    if (!num || claveTexto(c['Estado']) === 'anulado') return;
    const k = c['Tipo'] + '|' + claveTexto(c['Banco']) + '|' + sinCerosIzq_(num);
    (vistos[k] = vistos[k] || []).push(c);
  });
  Object.keys(vistos).forEach(k => {
    const l = vistos[k];
    if (l.length < 2) return;
    agregar('repetidos', { k: 'dch|' + k, texto: 'Cheque ' + (l[0]['Tipo'] === 'Emitido' ? 'emitido' : 'de terceros') + ' N° ' + l[0]['N° de Cheque'] + ' · ' + l[0]['Banco'] + ' cargado ' + l.length + ' veces',
      detalle: l.map(c => (c['Fecha de Pago'] || 's/fecha') + ' · ' + (c['Importe'] || '') + ' · ' + (c['Estado'] || 'sin estado')).join(' | '),
      importe: Math.abs(importeANumero(l[0]['Importe'])), moneda: l[0]['Moneda'] === 'USD' ? 'USD' : 'Pesos', fecha: '' });
  });

  // ----- Movimientos repetidos (últimos 60 días) -----
  const desde60 = sumarDias(hoy, -60);
  const grupos = {};
  leerFilas_(SHEET_TRANSFERENCIAS, HEADERS_TRANSFERENCIAS).forEach(t => {
    const iso = revIso_(t['Fecha del Movimiento']);
    if (!iso || iso < desde60) return;
    const monto = Math.abs(importeANumero(t['Monto']));
    if (!monto) return;
    const contra = claveTexto(t['Contraparte'] || t['Destinatario'] || t['Ordenante'] || t['Concepto'] || '');
    const k = soloDigitos(t['N° de Cuenta']) + '|' + iso + '|' + monto.toFixed(2) + '|' + claveTexto(t['Condición']) + '|' + contra;
    (grupos[k] = grupos[k] || []).push(t);
  });
  Object.keys(grupos).forEach(k => {
    const l = grupos[k];
    if (l.length < 2) return;
    const t = l[0];
    agregar('repetidos', { k: 'dmov|' + k, texto: l.length + ' movimientos iguales · ' + (t['Banco'] || '') + ' ' + (t['N° de Cuenta'] || '') + ' · ' + (t['Fecha del Movimiento'] || ''),
      detalle: (t['Condición'] || '') + ' · ' + (t['Contraparte'] || t['Destinatario'] || t['Concepto'] || 'sin contraparte') + ' · N° interno ' + l.map(x => x['N° Interno'] || '?').join(', '),
      importe: Math.abs(importeANumero(t['Monto'])), moneda: t['Moneda'] === 'USD' ? 'USD' : 'Pesos', fecha: revIso_(t['Fecha del Movimiento']) });
  });

  // ----- Saldos: sin cargar, en negativo y caja mínima -----
  const ultimos = {};
  leerFilas_(SHEET_SALDOS, HEADERS_SALDOS).forEach(s => {
    const k = s['Cuenta ID'];
    const iso = revIso_(s['Fecha']);
    if (!k || !iso) return;
    const prev = ultimos[k];
    if (!prev || iso > prev.iso || (iso === prev.iso && String(s['Fecha de Carga']) > String(prev.s['Fecha de Carga']))) ultimos[k] = { iso: iso, s: s };
  });
  const cuentas = leerFilas_(SHEET_CUENTAS, HEADERS_CUENTAS).filter(c => c['ID']);
  cuentas.forEach(c => {
    const u = ultimos[c['ID']];
    if (!u) return;
    const dias = revDias_(u.iso, hoy);
    if (dias > cfg.diasSaldo && dias <= 60) {
      agregar('saldos', { k: 'sal|' + c['ID'] + '|' + u.iso, texto: c['Banco'] + ' · ' + (c['Tipo de Cuenta'] || '') + ' ' + (c['N° de Cuenta'] || ''),
        detalle: 'Último saldo: ' + isoAMostrar(u.iso) + ' (hace ' + dias + ' días)', importe: importeANumero(u.s['Saldo']), moneda: c['Moneda'] === 'USD' ? 'USD' : 'Pesos', fecha: u.iso });
    }
  });
  let cajaPesos = 0, ultimoFci = '';
  const fcis = [];
  Object.keys(ultimos).forEach(k => {
    const x = ultimos[k], s = x.s;
    if (s['Moneda'] === 'USD') return;
    const saldo = importeANumero(s['Saldo']);
    if (s['Tipo'] === 'FCI' || String(k).indexOf('FCI|') === 0) { fcis.push({ iso: x.iso, saldo: saldo }); if (x.iso > ultimoFci) ultimoFci = x.iso; return; }
    if (revDias_(x.iso, hoy) > 60) return;
    cajaPesos += saldo;
    if (saldo < -0.005) {
      agregar('negativo', { k: 'neg|' + k + '|' + x.iso, texto: s['Banco'] + ' ' + (s['N° de Cuenta'] || ''), detalle: 'Saldo al ' + isoAMostrar(x.iso) + '. Cubrirla para no pagar descubierto.',
        importe: saldo, moneda: 'Pesos', fecha: x.iso });
    }
  });
  // Los FCI informados hace más de 45 días respecto del último no cuentan (igual que en la app).
  fcis.forEach(f => { if (f.iso >= sumarDias(ultimoFci, -45)) cajaPesos += f.saldo; });
  if (cfg.saldoMinimo > 0 && cajaPesos < cfg.saldoMinimo) {
    agregar('minimo', { k: 'min|' + hoy, texto: 'Cuentas + FCI en pesos (mínimo ' + formatoPesos(cfg.saldoMinimo) + ')',
      detalle: 'El mínimo es ' + formatoPesos(cfg.saldoMinimo) + ': faltan ' + formatoPesos(cfg.saldoMinimo - cajaPesos) + '.', importe: cajaPesos, moneda: 'Pesos', fecha: hoy });
  }

  // ----- Compromisos -----
  leerFilas_(SHEET_COMPROMISOS, HEADERS_COMPROMISOS).forEach(c => {
    if (!c['ID'] || c['Estado'] === 'Pagado') return;
    const iso = revIso_(c['Fecha de Vencimiento']);
    if (!iso) return;
    const monto = Math.abs(importeANumero(c['Monto'] || c['Monto Estimado']));
    const moneda = c['Moneda'] === 'USD' ? 'USD' : 'Pesos';
    const nombre = (c['Concepto'] || c['Categoría'] || 'Compromiso') + (c['Detalle'] ? ' · ' + c['Detalle'] : '');
    if (iso < hoy && iso >= desde60) {
      agregar('compromisos', { k: 'com|' + c['ID'], texto: nombre, detalle: 'Venció el ' + isoAMostrar(iso) + (c['Categoría'] ? ' · ' + c['Categoría'] : ''), importe: monto, moneda: moneda, fecha: iso });
    } else if (iso >= hoy && iso <= manana) {
      agregar('manana', { k: 'mcom|' + c['ID'], texto: nombre, detalle: 'Vence el ' + isoAMostrar(iso) + (c['Categoría'] ? ' · ' + c['Categoría'] : ''), importe: monto, moneda: moneda, fecha: iso });
    }
  });

  // ----- Facturas -----
  if (conFacturas) {
    leerFilas_(SHEET_FACTURAS, HEADERS_FACTURAS).forEach(f => {
      if (!f['ID'] || f['Estado'] === 'Pagada' || f['Estado'] === 'Anulada' || claveTexto(f['Tipo']).indexOf('credito') >= 0) return;
      const iso = revIso_(f['Vencimiento']);
      if (!iso) return;
      const debe = Math.max(0, Math.abs(importeANumero(f['Total'])) - Math.abs(importeANumero(f['Pagado'])));
      if (debe < 0.5) return;
      const moneda = f['Moneda'] === 'USD' ? 'USD' : 'Pesos';
      const numero = [f['Punto de Venta'], f['Número']].filter(x => String(x || '').trim()).join('-');
      const nombre = (f['Proveedor'] || 's/proveedor') + ' · ' + ((f['Tipo'] || '') + ' ' + numero).trim();
      if (iso < hoy) agregar('facturas', { k: 'fac|' + f['ID'], texto: nombre, detalle: 'Venció el ' + isoAMostrar(iso), importe: debe, moneda: moneda, fecha: iso });
      else if (iso <= manana) agregar('manana', { k: 'mfac|' + f['ID'], texto: 'Factura ' + nombre, detalle: 'Vence el ' + isoAMostrar(iso), importe: debe, moneda: moneda, fecha: iso });
    });
  }

  // ----- Anticipos sin aplicar (lo aplicado consume primero lo más viejo, como en la vista) -----
  const ant = antLeer_();
  ant.filter(f => f['Registro'] === REG_CUENTA_ANT).forEach(cta => {
    const its = ant.filter(f => f['ID Cuenta'] === cta['ID'] && f['Registro'] !== REG_CUENTA_ANT);
    const anticipos = its.filter(f => f['Registro'] === REG_ANTICIPO).sort((a, b) => revIso_(a['Fecha']).localeCompare(revIso_(b['Fecha'])));
    const aplicado = its.filter(f => f['Registro'] === REG_APLICACION).reduce((a, f) => a + importeANumero(f['Reconocido']), 0);
    const anticipado = anticipos.reduce((a, f) => a + importeANumero(f['Reconocido']), 0);
    const saldo = anticipado - aplicado;
    if (saldo <= 0.5) return;
    let resta = aplicado, masViejo = '';
    for (let i = 0; i < anticipos.length; i++) {
      const v = importeANumero(anticipos[i]['Reconocido']);
      if (resta >= v - 0.005) { resta -= v; continue; }
      masViejo = revIso_(anticipos[i]['Fecha']);
      break;
    }
    const dias = masViejo ? revDias_(masViejo, hoy) : 0;
    if (dias <= cfg.diasAnticipo) return;
    agregar('anticipos', { k: 'ant|' + cta['ID'] + '|' + masViejo, texto: cta['Cuenta'],
      detalle: 'Tiene ' + revImporte_(saldo, cta['Moneda'] === 'USD' ? 'USD' : 'Pesos') + ' a cuenta; lo más viejo sin factura es del ' + isoAMostrar(masViejo) + ' (' + dias + ' días).',
      importe: saldo, moneda: cta['Moneda'] === 'USD' ? 'USD' : 'Pesos', fecha: masViejo });
  });

  // ----- Cheques que el BCRA informa rechazados y en la app tienen otro estado (los encuentra la lectura del BCRA) -----
  const CERRADOS_CH = ['rechazado', 'anulado', 'devolucion', 'caducado'];
  revJson_(PROP_REV_BCRA_DISCREP, []).forEach(x => {
    if (!x) return;
    const c = cheques.find(ch => (x.id && ch['ID Planilla'] === x.id) || (!x.id && ch['N° de Cheque'] === x.numero && claveTexto(ch['Banco']) === claveTexto(x.banco)));
    if (!c || CERRADOS_CH.indexOf(claveTexto(c['Estado'])) >= 0) return;
    agregar('bcraCheques', { k: 'bch|' + (x.id || x.banco + '|' + x.numero) + '|' + x.fechaRechazo,
      texto: 'N° ' + x.numero + ' · ' + x.banco + ' · ' + x.titular,
      detalle: (x.seguro ? 'El BCRA lo informa rechazado' : 'Posible: el BCRA informa rechazado el N° ' + x.numeroBcra + ' por el mismo importe') +
        (x.fechaRechazo ? ' el ' + x.fechaRechazo : '') + (x.causal ? ' (' + x.causal + ')' : '') + (x.pagadoEl ? ', pagado el ' + x.pagadoEl : '') +
        '. En la app está ' + (c['Estado'] || 'sin estado') + '.',
      importe: x.importe, moneda: x.moneda, fecha: revIso_(x.fechaRechazo),
      cheque: { id: c['ID Planilla'] || '', banco: c['Banco'] || '', numero: c['N° de Cheque'] || '', tipo: c['Tipo'] || '', estado: c['Estado'] || '' },
      bcra: { seguro: x.seguro, fechaRechazo: x.fechaRechazo, causal: x.causal, numeroBcra: x.numeroBcra, montoBcra: x.montoBcra, entidad: x.entidad, pagadoEl: x.pagadoEl } });
  });

  // ----- Cheques rechazados sin resolver (los mismos criterios que la ventana de Rechazados) -----
  const segs = {};
  try { leerFilas_(SHEET_RECHAZOS, HEADERS_RECHAZOS).forEach(s => { if (s['Clave Cheque']) segs[s['Clave Cheque']] = s; }); } catch (e) {}
  const CERRADAS = ['Reemplazado', 'Cobrado', 'Incobrable'];
  cheques.forEach(c => {
    if (claveTexto(c['Estado']) !== 'rechazado') return;
    const clave = c['ID Planilla'] ? 'P:' + c['ID Planilla'] : claveCheque_(c['Banco'], c['N° de Cheque']);
    const seg = segs[clave] || null;
    const gestion = seg ? seg['Gestión'] || 'Sin gestionar' : 'Sin gestionar';
    if (CERRADAS.indexOf(gestion) >= 0) return;
    const motivos = [];
    const act = seg ? revIso_(seg['Actualizado']) : '';
    if (act && revDias_(act, hoy) > 15) motivos.push(revDias_(act, hoy) + ' días sin novedades');
    const prox = seg ? revIso_(seg['Fecha Próximo Paso']) : '';
    if (prox && prox < hoy) motivos.push('el próximo paso era el ' + isoAMostrar(prox) + (seg['Próximo Paso'] ? ' (' + seg['Próximo Paso'] + ')' : ''));
    const emitido = c['Tipo'] === 'Emitido';
    agregar('rechazados', { k: 'rch|' + clave + '|' + gestion + '|' + prox, texto: (emitido ? 'Propio (emitido)' : 'De terceros') + ' N° ' + (c['N° de Cheque'] || 's/n') + ' · ' + (c['Banco'] || '') + ' · ' + (c['Titular'] || c['Destino'] || 's/titular'),
      detalle: 'Gestión: ' + gestion + (seg && seg['Responsable'] ? ' · ' + seg['Responsable'] : '') + (motivos.length ? ' · ' + motivos.join(', ') : '') + (emitido ? ' · Cheque propio rechazado: hay que cubrirlo.' : ''),
      importe: Math.abs(importeANumero(c['Importe'])), moneda: c['Moneda'] === 'USD' ? 'USD' : 'Pesos', fecha: revIso_(c['Fecha de Pago']) });
  });

  // ----- Rechazos nuevos en el BCRA (los encuentra la corrida de la mañana) -----
  const limiteNov = sumarDias(hoy, -REV_DIAS_NOVEDAD_BCRA);
  revJson_(PROP_REV_BCRA_NOV, []).forEach(n => {
    if (!n || n.fecha < limiteNov) return;
    agregar('bcra', { k: 'bcra|' + n.cuit + '|' + n.ahora, texto: (n.titular || n.nombre || 'Librador') + ' · CUIT ' + n.cuit,
      detalle: 'El ' + isoAMostrar(n.fecha) + ' el BCRA pasó de ' + n.antes + ' a ' + n.ahora + ' cheque(s) rechazado(s)' + (n.sinPagar ? ' (' + n.sinPagar + ' sin pagar)' : '') +
        '. Hay ' + n.cheques + ' cheque(s) suyo(s) en cartera.', importe: n.enCartera || 0, moneda: 'Pesos', fecha: n.fecha });
  });

  const salida = REV_GRUPOS.filter(g => !g.soloFacturas || conFacturas).map(g => {
    const l = items[g.id].sort((a, b) => String(b.fecha || '').localeCompare(String(a.fecha || '')));
    return { id: g.id, titulo: g.titulo, nivel: g.nivel, vista: g.vista, items: l };
  });
  return { hoy: hoy, manana: manana, grupos: salida, ignorados: Object.keys(ignorados).length, config: cfg };
}

/** Acción obtenerRevision: la revisión de hoy, la última corrida de la mañana y si el activador está prendido. */
function obtenerRevision_(d, u) {
  const r = calcularRevision_(ahoraLocal().hoy, tieneAccesoFacturas_(u));
  return Object.assign({ ok: true, ultima: revJson_(PROP_REV_ULTIMA, null), automatico: avisosActivos(), admin: esAdmin_(u),
    bcraFecha: propiedades_().getProperty(PROP_REV_BCRA_DISCREP + '_FECHA') || '' }, r);
}

/** d: {k, deshacer}. Ignorar saca el renglón de la revisión para todos; deshacer = volver a mostrar todos. */
function ignorarRevision_(d, u) {
  return conLock_(() => {
    const p = propiedades_();
    if (d.deshacer) {
      p.deleteProperty(PROP_REV_IGNORADOS);
      registrar_(u, 'Revisión del día', 'Volver a mostrar lo ignorado', '', '', '');
      return { ok: true };
    }
    const k = String(d.k || '').substring(0, 200);
    if (!k) return { ok: false, error: 'Falta qué ignorar.' };
    const lista = revJson_(PROP_REV_IGNORADOS, []).filter(x => x && x.k !== k);
    lista.push({ k: k, fecha: ahoraLocal().hoy, por: nombreDe_(u) });
    // Si no entra (9 KB por propiedad), se olvidan los más viejos.
    let l = lista.slice(-REV_MAX_IGNORADOS);
    while (l.length && JSON.stringify(l).length > 8500) l = l.slice(1);
    p.setProperty(PROP_REV_IGNORADOS, JSON.stringify(l));
    registrar_(u, 'Revisión del día', 'Ignorar: ' + String(d.texto || k).substring(0, 150), k, '', '');
    return { ok: true };
  });
}

/** d: {hora, whatsapp, saldoMinimo, diasSaldo, diasAnticipo}. Solo administradores. */
function guardarConfigRevision_(d, u) {
  if (!esAdmin_(u)) return soloAdmin_();
  const ent = (v, min, max, def) => { const n = parseInt(v, 10); return isNaN(n) ? def : Math.max(min, Math.min(max, n)); };
  const antes = revConfig_();
  const c = {
    hora: ent(d.hora, 0, 23, REV_CONFIG_DEFECTO.hora),
    whatsapp: !!d.whatsapp,
    saldoMinimo: Math.max(0, importeANumero(d.saldoMinimo)),
    diasSaldo: ent(d.diasSaldo, 1, 30, REV_CONFIG_DEFECTO.diasSaldo),
    diasAnticipo: ent(d.diasAnticipo, 7, 365, REV_CONFIG_DEFECTO.diasAnticipo)
  };
  propiedades_().setProperty(PROP_REV_CONFIG, JSON.stringify(c));
  registrar_(u, 'Cambio de configuración', 'Revisión del día', '', antes, c);
  return { ok: true, config: c };
}

/**
 * Lectura del BCRA sobre los cheques de terceros, por librador (CUIT del cheque, o de la hoja Libradores
 * por titular). Revisa los cheques abiertos (en cartera o custodia) y los depositados o acreditados con
 * fecha de pago de los últimos REV_DIAS_DEPOSITADOS días (un rechazo puede llegar después del depósito).
 *  1) Rechazos nuevos: compara la cantidad de rechazos informados con la de la última vez. La primera
 *     vez que se ve un CUIT solo se anota (no avisa).
 *  2) Estado distinto: si el BCRA informa rechazado un cheque de ese librador con el mismo número (sin
 *     ceros a la izquierda), y en la app no está Rechazado, queda en REVISION_BCRA_DISCREP. Si el número
 *     no coincide pero el importe sí (al centavo) y el rechazo es de cerca de la fecha de pago, queda
 *     como "posible". La app lo muestra en la revisión y en un cuadro al entrar, para corregirlo.
 * Devuelve {novedades, discrepancias, consultados}.
 */
const PROP_REV_BCRA_DISCREP = 'REVISION_BCRA_DISCREP';
const REV_DIAS_DEPOSITADOS = 120;

function revisarBcraCartera_(hoy) {
  const cuitPorTitular = {};
  try {
    leerFilas_(SHEET_LIBRADORES, HEADERS_LIBRADORES).forEach(f => { if (f['Clave'] && f['CUIT']) cuitPorTitular[f['Clave']] = soloDigitos(f['CUIT']); });
  } catch (e) {}
  const desde = sumarDias(hoy, -REV_DIAS_DEPOSITADOS);
  const porCuit = {};
  leerFilas_(SHEET_CHEQUES, HEADERS_CHEQUES).forEach(c => {
    if (c['Tipo'] === 'Emitido') return;
    const est = claveTexto(c['Estado']);
    const abierto = !c['Conciliación'] && ESTADOS_ABIERTOS_SRV.indexOf(est) >= 0;
    const cobrado = (est === 'depositado' || est === 'acreditado') && revIso_(c['Fecha de Pago']) >= desde;
    if (!abierto && !cobrado) return;
    const clave = claveTexto(c['Titular']).replace(/\s+/g, ' ');
    const cuit = soloDigitos(c['CUIT']) || cuitPorTitular[clave] || '';
    if (!bcraCuitValido_(cuit)) return;
    const x = porCuit[cuit] = porCuit[cuit] || { titular: c['Titular'], cheques: 0, enCartera: 0, lista: [] };
    x.lista.push(c);
    if (abierto) {
      x.cheques++;
      if (c['Moneda'] !== 'USD') x.enCartera += Math.abs(importeANumero(c['Importe']));
    }
  });
  // Primero los libradores con más plata en juego.
  const cuits = Object.keys(porCuit).sort((a, b) => porCuit[b].enCartera - porCuit[a].enCartera).slice(0, REV_MAX_BCRA);
  const p = propiedades_();
  if (!cuits.length) { p.setProperty(PROP_REV_BCRA_DISCREP, '[]'); return { novedades: [], discrepancias: [], consultados: 0 }; }
  const resultados = {};
  for (let i = 0; i < cuits.length; i += BCRA_MAX_POR_PEDIDO) Object.assign(resultados, bcraConsultar_(cuits.slice(i, i + BCRA_MAX_POR_PEDIDO)));

  const vistos = revJson_(PROP_REV_BCRA, {});
  const novedades = [], discrepancias = [];
  const sinCeros = s => sinCerosIzq_(soloDigitos(s));
  cuits.forEach(cuit => {
    const r = resultados[cuit];
    if (!r || r.nivel === 'error' || r.incompleto) return;
    const x = porCuit[cuit];
    const ahora = r.rechazos.total;
    if (x.cheques && vistos[cuit] != null && ahora > vistos[cuit]) {
      novedades.push({ cuit: cuit, titular: x.titular, nombre: r.nombre, antes: vistos[cuit], ahora: ahora, sinPagar: r.rechazos.sinPagar,
        cheques: x.cheques, enCartera: x.enCartera, fecha: hoy });
    }
    vistos[cuit] = ahora;
    // Cada cheque de la app contra el detalle de rechazos del librador.
    (r.detalle || []).forEach(rech => {
      const num = sinCeros(rech.numero);
      let c = num ? x.lista.find(ch => sinCeros(ch['N° de Cheque']) === num) : null;
      let seguro = !!c;
      if (!c) {
        c = x.lista.find(ch => Math.abs(Math.abs(importeANumero(ch['Importe'])) - Number(rech.monto)) < 0.01 &&
          rech.iso && revIso_(ch['Fecha de Pago']) && Math.abs(revDias_(revIso_(ch['Fecha de Pago']), rech.iso)) <= 15);
        seguro = false;
      }
      if (!c || discrepancias.some(dd => dd.id === (c['ID Planilla'] || '') && dd.numero === c['N° de Cheque'] && dd.banco === c['Banco'])) return;
      discrepancias.push({
        id: c['ID Planilla'] || '', banco: c['Banco'] || '', numero: c['N° de Cheque'] || '', tipo: c['Tipo'] || '', titular: c['Titular'] || '',
        cuit: cuit, importe: Math.abs(importeANumero(c['Importe'])), moneda: c['Moneda'] === 'USD' ? 'USD' : 'Pesos', fechaPago: c['Fecha de Pago'] || '',
        estado: c['Estado'] || '', seguro: seguro, numeroBcra: rech.numero, montoBcra: Number(rech.monto) || 0, fechaRechazo: rech.fecha || '',
        causal: String(rech.causal || '').substring(0, 60), entidad: String(rech.entidad || '').substring(0, 60), pagadoEl: rech.pago || '', visto: hoy
      });
    });
  });
  // Solo se recuerdan los CUIT que hoy se revisan (así la propiedad no crece sin límite).
  const nuevos = {};
  cuits.forEach(c => { if (vistos[c] != null) nuevos[c] = vistos[c]; });
  p.setProperty(PROP_REV_BCRA, JSON.stringify(nuevos));
  if (novedades.length) {
    const limite = sumarDias(hoy, -REV_DIAS_NOVEDAD_BCRA);
    const todas = revJson_(PROP_REV_BCRA_NOV, []).filter(n => n && n.fecha >= limite).concat(novedades).slice(-30);
    p.setProperty(PROP_REV_BCRA_NOV, JSON.stringify(todas));
  }
  // Los seguros primero; si no entra en una propiedad (9 KB), se dejan los de más importe.
  let guardar = discrepancias.sort((a, b) => (b.seguro - a.seguro) || (b.importe - a.importe));
  while (guardar.length && JSON.stringify(guardar).length > 8500) guardar = guardar.slice(0, -1);
  p.setProperty(PROP_REV_BCRA_DISCREP, JSON.stringify(guardar));
  p.setProperty(PROP_REV_BCRA_DISCREP + '_FECHA', ahoraTexto_());
  return { novedades: novedades, discrepancias: guardar, consultados: cuits.length };
}

/** Acción revisarBcraAhora: hace ya la lectura del BCRA de la mañana (puede tardar un minuto). */
function revisarBcraAhora_(d, u) {
  // Sin el lock general (la consulta tarda y frenaría a los demás): una marca en la caché evita dos a la vez.
  const cache = CacheService.getScriptCache();
  if (cache.get('bcra_revisando')) return { ok: false, error: 'Ya hay una consulta al BCRA en curso. Probá en un minuto.' };
  cache.put('bcra_revisando', '1', 300);
  try {
    const r = revisarBcraCartera_(ahoraLocal().hoy);
    registrar_(u, 'Revisión del día', 'Consulta al BCRA de ' + r.consultados + ' librador(es): ' + r.discrepancias.length + ' cheque(s) con estado distinto', '', '', '');
    return { ok: true, consultados: r.consultados, discrepancias: r.discrepancias.length, novedades: r.novedades.length };
  } finally {
    cache.remove('bcra_revisando');
  }
}

/** Texto de WhatsApp con el resumen de la revisión; '' si no hay nada. */
function textoRevision_(r) {
  const conItems = r.grupos.filter(g => g.items.length);
  if (!conItems.length) return '';
  const lineas = [];
  conItems.forEach(g => {
    lineas.push('*' + g.titulo + '* (' + g.items.length + ')');
    g.items.slice(0, 3).forEach(it => lineas.push('• ' + it.texto + (it.importe ? ' · ' + revImporte_(Math.abs(it.importe), it.moneda) : '')));
    if (g.items.length > 3) lineas.push('… y ' + (g.items.length - 3) + ' más');
  });
  let t = '*Tesorería · Revisión del día ' + isoAMostrar(r.hoy) + '*\n' + lineas.join('\n') + '\nEl detalle está en la app, en Control → Revisión del día.';
  if (t.length > 3500) t = t.substring(0, 3450) + '\n…';
  return t;
}

/**
 * Acción probarRevision: manda ya, al WhatsApp del que la pide, el resumen que le llegaría mañana a la
 * hora configurada, calculado con los datos de hoy y la fecha de mañana. No consulta el BCRA ni toca nada
 * guardado: los rechazos nuevos que se vean son los que ya encontró la revisión de la mañana.
 * Devuelve {ok, enviado, avisos: [...] (por qué mañana podría no llegar)}.
 */
function probarRevision_(d, u) {
  const cfg = revConfig_();
  const manana = sumarDias(ahoraLocal().hoy, 1);
  const r = calcularRevision_(manana, tieneAccesoFacturas_(u));
  const texto = textoRevision_(r);
  const hora = ('0' + cfg.hora).slice(-2) + ':00';
  const avisos = [];
  if (!avisosActivos()) avisos.push('El envío automático está apagado (Alertas → Configuración): mañana no llega nada si no se prende.');
  if (!cfg.whatsapp) avisos.push('En Configurar está apagado «Mandar el resumen por WhatsApp».');
  if (!texto) avisos.push('Con los datos de hoy no hay nada para avisar: mañana no llegaría ningún mensaje.');
  let msg = '*PRUEBA · Así te llegaría mañana a las ' + hora + '*\n\n';
  msg += texto || '*Tesorería · Revisión del día ' + isoAMostrar(manana) + '*\nNo hay nada para avisar: mañana no se manda ningún mensaje.';
  if (avisos.length) msg += '\n\n_' + avisos.join(' ') + '_';
  enviarWhatsapp_(u, msg);
  registrar_(u, 'Revisión del día', 'Prueba del resumen por WhatsApp', '', '', '');
  return { ok: true, enviado: true, vacio: !texto, avisos: avisos, hora: hora };
}

/**
 * La llama revisarAlertas (cada hora). Una vez por día, desde la hora configurada: revisa el BCRA,
 * calcula la revisión, guarda el resumen y la manda por WhatsApp a cada usuario con WhatsApp
 * (con o sin facturas, según su acceso). Si no hay nada para avisar, no manda nada.
 */
function revisionDeLaManana_(usuarios, ahora) {
  const cfg = revConfig_();
  const p = propiedades_();
  const ultima = revJson_(PROP_REV_ULTIMA, null);
  if (ahora.hora < cfg.hora || (ultima && ultima.fecha === ahora.hoy)) return;
  // Se marca antes de mandar: si algo falla, no se repite cada hora.
  p.setProperty(PROP_REV_ULTIMA, JSON.stringify({ fecha: ahora.hoy, hora: ahoraTexto_(), estado: 'en curso' }));
  let novedades = [], errBcra = '';
  try { novedades = revisarBcraCartera_(ahora.hoy).novedades; } catch (e) { errBcra = e.message; console.error('Revisión del día, BCRA: ' + e.message); }
  const conFac = calcularRevision_(ahora.hoy, true);
  const sinFac = calcularRevision_(ahora.hoy, false);
  const resumen = {};
  conFac.grupos.forEach(g => { if (g.items.length) resumen[g.id] = g.items.length; });
  let enviados = 0;
  if (cfg.whatsapp) {
    const accesoFac = idsAccesoFacturas_();
    Object.keys(usuarios).forEach(id => {
      const u = usuarios[id];
      if (!u['Teléfono WhatsApp'] || !p.getProperty('WA_APIKEY_' + id)) return;
      const texto = textoRevision_(accesoFac.indexOf(id) >= 0 ? conFac : sinFac);
      if (!texto) return;
      try { enviarWhatsapp_(u, texto); enviados++; } catch (e) { console.error('Revisión del día a ' + u['Usuario'] + ': ' + e.message); }
    });
  }
  p.setProperty(PROP_REV_ULTIMA, JSON.stringify({ fecha: ahora.hoy, hora: ahoraTexto_(), estado: 'lista', resumen: resumen,
    bcraNuevos: novedades.length, errorBcra: errBcra, enviados: enviados }));
}
