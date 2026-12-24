/**
 * Cheques físicos — lectura de fotos y PDF escaneados (uno o varios cheques por imagen).
 *
 * El importe y las fechas van escritos a mano y el OCR de la página no los lee: la imagen se
 * manda a Gemini (la misma clave del asistente) y vuelve cada cheque con sus datos. No guarda
 * nada: la página controla lo leído, lo muestra y el usuario lo confirma. Si Gemini no está o
 * falla, la página usa lo que pueda leer del texto impreso.
 */
const CHF_MAX_BASE64 = 9000000;
const CHF_SEG_OTRO = 20;   // pasado esto no se prueba con otro modelo: la página deja de esperar a los 45 s

function leerChequesFisicos_(d, u) {
  const img = String(d.imagen || '');
  if (!/^[A-Za-z0-9+\/]+=*$/.test(img.substring(0, 200)) || img.length < 1000) return { ok: false, error: 'La imagen llegó vacía.' };
  if (img.length > CHF_MAX_BASE64) return { ok: false, error: 'La imagen es demasiado grande.' };
  const clave = asisClave_();
  if (!clave) return { ok: false, error: 'Gemini no está configurado.' };
  const pedido = 'La imagen tiene uno o más cheques argentinos en papel, impresos y completados a mano. Devolvé SOLO un JSON:\n' +
    '{"cheques": [{"caja": [ymin, xmin, ymax, xmax], "banco": "", "codigo_banco": "", "numero": "", "digito_numero": "", ' +
    '"fecha_emision": "DD/MM/AAAA", "fecha_pago": "DD/MM/AAAA", "importe": número, "importe_letras": "", "moneda": "ARS" o "USD", ' +
    '"librador": "", "cuit_librador": "", "beneficiario": "", "dudosos": []}]}\n' +
    'Reglas:\n' +
    '- Un elemento por cada cheque, en orden de arriba hacia abajo. No mezcles datos de un cheque con los de otro.\n' +
    '- caja: el rectángulo que ocupa el cheque entero en la imagen, de 0 a 1000.\n' +
    '- numero: los 8 dígitos impresos, con los ceros de adelante. En el recuadro de la derecha hay tres renglones: ' +
    'banco-sucursal-código postal, número de cheque y cuenta, cada uno seguido de un dígito verificador separado por un espacio. ' +
    'codigo_banco son los 3 primeros dígitos del primer renglón y digito_numero el verificador del segundo. No agregues ese verificador al número.\n' +
    '- fecha_emision es la de la primera línea (lugar y fecha) y fecha_pago la del renglón que empieza con "EL". Si es un cheque común, sin fecha de pago, dejala vacía.\n' +
    '- importe: el número escrito en el recuadro del signo $, con punto decimal. En la Argentina el punto separa miles y la coma, centavos; los centavos pueden estar escritos más arriba o subrayados.\n' +
    '- importe_letras: transcribí tal cual el renglón "LA CANTIDAD DE PESOS". Leelo por separado: no lo completes ni lo corrijas a partir del número.\n' +
    '- librador: el titular de la cuenta impreso en el cheque (si hay varios, el primero que figura con su CUIT o CUIL) y cuit_librador el suyo. No es el nombre del sello ni el del banco.\n' +
    '- beneficiario: lo escrito en "PAGUESE A". Si está en blanco, vacío.\n' +
    '- No inventes: lo que no se lea va vacío (o 0 el importe). En dudosos poné los nombres de los campos que leíste con dudas.\n' +
    '- Si no hay ningún cheque, devolvé {"cheques": []}.';
  const contenido = [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: img } }, { text: pedido }] }];
  const modelos = asisModelos_(clave).slice(0, 3);
  let ultimo = 'Se agotó la cuota gratuita de Gemini por ahora.';
  const inicio = Date.now();
  for (let i = 0; i < modelos.length; i++) {
    if (i > 0 && Date.now() - inicio > CHF_SEG_OTRO * 1000) break;
    // Que piense poco (como el asistente): sin esto puede tardar más de un minuto con una foto.
    const config = { responseMimeType: 'application/json', temperature: 0, maxOutputTokens: 16000 };
    const pensar = asisConfigPensar_(modelos[i]);
    if (pensar) config.thinkingConfig = pensar;
    const t0 = Date.now();
    const r = asisLlamarGemini_(clave, modelos[i], { contents: contenido, generationConfig: config });
    console.log('Cheques en papel · ' + modelos[i] + ' · ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s · ' + (r.ok ? 'ok' : r.error));
    if (!r.ok) { ultimo = r.error; if (r.siguiente) continue; break; }
    const txt = (r.contenido.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
    let j = null;
    try { j = JSON.parse(txt); } catch (e) {
      const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
      if (a >= 0 && b > a) { try { j = JSON.parse(txt.substring(a, b + 1)); } catch (e2) {} }
    }
    if (!j || !Array.isArray(j.cheques)) { ultimo = 'Gemini devolvió algo que no se pudo leer.'; continue; }
    return { ok: true, modelo: modelos[i], segundos: Math.round((Date.now() - inicio) / 100) / 10, cheques: j.cheques.slice(0, 40).map(chfLimpiar_) };
  }
  return { ok: false, error: ultimo };
}

function chfLimpiar_(c) {
  c = c || {};
  const t = (v, n) => String(v == null ? '' : v).trim().substring(0, n);
  const fecha = v => { const f = tjFecha_(v); return f && fechaDmaValida_(f) ? f : ''; };
  const caja = Array.isArray(c.caja) && c.caja.length === 4 ? c.caja.map(Number) : [];
  // Número JSON (punto decimal); si vino como texto se interpreta con formato argentino o con punto decimal.
  const s = String(c.importe == null ? '' : c.importe).trim();
  const importe = /^\d+(\.\d{1,2})?$/.test(s) ? Number(s) : Math.abs(tjNumero_(s));
  return {
    caja: caja.every(n => isFinite(n)) ? caja : [], banco: t(c.banco, 60), codigoBanco: soloDigitos(c.codigo_banco).substring(0, 3),
    numero: soloDigitos(c.numero).substring(0, 12), digito: soloDigitos(c.digito_numero).substring(0, 1),
    emision: fecha(c.fecha_emision), pago: fecha(c.fecha_pago), importe: importe > 0 ? tjTexto_(importe) : '', letras: t(c.importe_letras, 300),
    moneda: /usd|u\$s|dolar/i.test(String(c.moneda || '')) ? 'USD' : 'Pesos',
    librador: t(c.librador, 120), cuit: soloDigitos(c.cuit_librador).substring(0, 11), beneficiario: t(c.beneficiario, 120),
    dudosos: (Array.isArray(c.dudosos) ? c.dudosos : []).map(x => t(x, 30))
  };
}
