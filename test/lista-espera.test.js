// Lista de espera en la planilla de Google, con la API de Sheets mockeada: la fila
// sale bien armada y, si Google falla, los datos quedan en el log con [alerta]
// y la familia igual recibe ok.
//   npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  crearListaEspera, COLUMNAS, HERRAMIENTA_LISTA_ESPERA, fechaArt, edadConAnios, leerCredenciales,
} from '../lista-espera.js';
import { crearAlertas } from '../alertas.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const CREDENCIALES = JSON.stringify({
  type: 'service_account',
  client_email: 'bot@futbol-queens.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  token_uri: 'https://oauth2.googleapis.com/token',
});

// 2/12/2026 17:35 UTC = 14:35 en Buenos Aires.
const AHORA = new Date('2026-12-02T17:35:00Z');

const DATOS = {
  jugadora: 'Martina', edad: '9', sede: 'Caballito', adulto: 'Laura',
  whatsapp: '+54 11 5555 1234', pidio_prueba: false, comentario: 'puede martes o jueves',
};

// fetch falso: el token de Google y el append de Sheets. `sheets` decide qué
// contesta la API de Sheets.
function fetchFalso({ sheets = () => ({ status: 200, body: { updates: { updatedRows: 1 } } }) } = {}) {
  const llamadas = [];
  const fn = async (url, opciones) => {
    llamadas.push({ url, ...opciones });
    const r = url.startsWith('https://oauth2.googleapis.com/token')
      ? { status: 200, body: { access_token: 'token-de-prueba', expires_in: 3600 } }
      : sheets();
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
      text: async () => JSON.stringify(r.body),
    };
  };
  return { fn, llamadas };
}

function lista(extra = {}) {
  const logs = [];
  const errores = [];
  const l = crearListaEspera({
    credencialesJson: CREDENCIALES,
    sheetId: 'planilla-123',
    ahora: () => AHORA,
    log: (m) => logs.push(m),
    logError: (m) => errores.push(m),
    ...extra,
  });
  return { l, logs, errores };
}

test('la fila sale de A a K con el formato del año pasado, en la pestaña por defecto y como texto (RAW)', async () => {
  const { fn, llamadas } = fetchFalso();
  const { l, logs, errores } = lista({ fetchFn: fn });
  assert.equal(l.configurado, true);

  const r = await l.registrar(DATOS, { canal: 'instagram', usuario: '17841400000000000' });
  assert.deepEqual(r, { ok: true });

  const append = llamadas.find((c) => c.url.includes('sheets.googleapis.com'));
  const url = new URL(append.url);
  assert.equal(decodeURIComponent(url.pathname), "/v4/spreadsheets/planilla-123/values/'Lista de espera'!A:K:append");
  assert.equal(url.searchParams.get('valueInputOption'), 'RAW');
  assert.equal(url.searchParams.get('insertDataOption'), 'INSERT_ROWS');
  assert.equal(append.headers.Authorization, 'Bearer token-de-prueba');

  const { values } = JSON.parse(append.body);
  assert.deepEqual(COLUMNAS, [
    'Nombre (adulto)', 'Sede preferida', 'WhatsApp', 'Fecha', 'Edad nena', 'Contactado', 'SITUACION',
    'Jugadora', 'Pidió prueba', 'Instagram', 'Comentario',
  ]);
  assert.deepEqual(values, [[
    'Laura',                   // A Nombre (adulto)
    'Caballito',               // B Sede preferida
    '541155551234',            // C WhatsApp, solo dígitos y como texto
    '02/12/2026',              // D Fecha en ART
    '9 años',                  // E Edad nena
    '',                        // F Contactado: vacía
    '',                        // G SITUACION: vacía
    'Martina',                 // H Jugadora
    'No',                      // I Pidió prueba
    '17841400000000000',       // J Instagram
    'puede martes o jueves',   // K Comentario
  ]]);
  assert.ok(values[0].every((v) => typeof v === 'string'), 'todo como texto');
  assert.deepEqual(logs, ['[lista-espera] Martina · 9 años · Caballito']);
  assert.deepEqual(errores, []);
});

test('el JWT va firmado por la cuenta de servicio, con el scope de Sheets', async () => {
  const { fn, llamadas } = fetchFalso();
  const { l } = lista({ fetchFn: fn });
  await l.registrar(DATOS, { canal: 'web' });

  const pedido = llamadas.find((c) => c.url.startsWith('https://oauth2.googleapis.com/token'));
  const form = new URLSearchParams(pedido.body);
  assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [cabecera, cuerpo, firma] = form.get('assertion').split('.');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${cabecera}.${cuerpo}`), publicKey, Buffer.from(firma, 'base64url')));
  const claims = JSON.parse(Buffer.from(cuerpo, 'base64url').toString());
  assert.equal(claims.iss, 'bot@futbol-queens.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/spreadsheets');
  assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
  assert.equal(claims.exp - claims.iat, 3600);
});

test('el token se reusa entre anotaciones', async () => {
  const { fn, llamadas } = fetchFalso();
  const { l } = lista({ fetchFn: fn });
  await l.registrar(DATOS, { canal: 'web' });
  await l.registrar({ ...DATOS, jugadora: 'Sofi' }, { canal: 'web' });
  assert.equal(llamadas.filter((c) => c.url.includes('oauth2')).length, 1);
  assert.equal(llamadas.filter((c) => c.url.includes('sheets')).length, 2);
});

test('pestaña "Lista de espera 2027" en el rango; pidió prueba → "Sí"; edad con grado va como vino', async () => {
  const { fn, llamadas } = fetchFalso();
  const { l } = lista({ fetchFn: fn, pestana: 'Lista de espera 2027' });
  await l.registrar({ ...DATOS, edad: '3er grado', pidio_prueba: true, comentario: undefined }, { canal: 'web', usuario: '(chat web)' });
  const append = llamadas.find((c) => c.url.includes('sheets'));
  assert.ok(decodeURIComponent(append.url).includes("/values/'Lista de espera 2027'!A:K:append"));
  const [fila] = JSON.parse(append.body).values;
  assert.equal(fila.length, 11);
  assert.equal(fila[4], '3er grado');
  assert.equal(fila[8], 'Sí');
  assert.equal(fila[9], '(chat web)');
  assert.equal(fila[10], '');
});

test('una comilla en el nombre de la pestaña se escapa en el rango', async () => {
  const { fn, llamadas } = fetchFalso();
  const { l } = lista({ fetchFn: fn, pestana: "Espera '27" });
  await l.registrar(DATOS, { canal: 'web' });
  assert.ok(decodeURIComponent(llamadas.find((c) => c.url.includes('sheets')).url).includes("/values/'Espera ''27'!A:K:append"));
});

test('Sheets falla → [alerta] con todos los datos, sin [lista-espera], y la familia igual recibe ok', async () => {
  const { fn } = fetchFalso({ sheets: () => ({ status: 403, body: { error: { message: 'The caller does not have permission' } } }) });
  const { l, logs, errores } = lista({ fetchFn: fn });

  const r = await l.registrar(DATOS, { canal: 'instagram', usuario: '17841400000000000' });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(logs, []);
  assert.equal(errores.length, 1);
  const alerta = errores[0];
  assert.ok(alerta.startsWith('[alerta] Lista de espera sin guardar: '), alerta);
  for (const dato of ['Nombre (adulto): Laura', 'Sede preferida: Caballito', 'WhatsApp: 541155551234',
    'Fecha: 02/12/2026', 'Edad nena: 9 años', 'Jugadora: Martina', 'Pidió prueba: No',
    'Instagram: 17841400000000000', 'Comentario: puede martes o jueves', 'Canal: instagram', 'Sheets respondió 403']) {
    assert.ok(alerta.includes(dato), `falta "${dato}" en: ${alerta}`);
  }
});

test('Sheets falla con alertas.js de verdad → sale por alertar() con la marca [alerta], una por cada familia', async () => {
  const { fn } = fetchFalso({ sheets: () => ({ status: 500, body: {} }) });
  const logAlertas = [];
  const { alertar } = crearAlertas({ log: (m) => logAlertas.push(m) });
  const { l } = lista({ fetchFn: fn, alertar });
  await l.registrar(DATOS, { canal: 'web' });
  await l.registrar({ ...DATOS, jugadora: 'Sofi' }, { canal: 'web' });
  assert.equal(logAlertas.length, 2, 'el freno de repetidos no se come la segunda');
  assert.ok(logAlertas.every((m) => m.startsWith('[alerta] Lista de espera sin guardar: ')));
  assert.ok(logAlertas[1].includes('Sofi'));
});

test('fetch que tira (red caída) → [alerta] y ok', async () => {
  const { l, errores } = lista({ fetchFn: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
  assert.deepEqual(await l.registrar(DATOS, { canal: 'web' }), { ok: true });
  assert.equal(errores.length, 1);
  assert.ok(errores[0].includes('ENOTFOUND') && errores[0].includes('Martina'));
});

test('sin variables: configurado false y faltan dice cuáles', () => {
  const sinNada = crearListaEspera({});
  assert.equal(sinNada.configurado, false);
  assert.deepEqual(sinNada.faltan, ['GOOGLE_SERVICE_ACCOUNT_JSON', 'LISTA_ESPERA_SHEET_ID']);
  assert.equal(sinNada.pestana, 'Lista de espera');

  const jsonRoto = crearListaEspera({ credencialesJson: '{nope', sheetId: 'x' });
  assert.deepEqual(jsonRoto.faltan, ['GOOGLE_SERVICE_ACCOUNT_JSON no es un JSON válido']);
});

test('credenciales en base64 y con \\n literales en la clave', () => {
  const conEscapes = JSON.stringify({ client_email: 'a@b', private_key: '-----BEGIN-----\\nabc\\n-----END-----' });
  const c = leerCredenciales(Buffer.from(conEscapes).toString('base64'));
  assert.equal(c.private_key, '-----BEGIN-----\nabc\n-----END-----');
});

test('fecha con el día de Buenos Aires, con cero adelante', () => {
  assert.equal(fechaArt(new Date('2027-01-05T03:07:00Z')), '05/01/2027');
  // 23:30 del 4/1 en Buenos Aires ya es 5/1 en UTC: va el 4.
  assert.equal(fechaArt(new Date('2027-01-05T02:30:00Z')), '04/01/2027');
});

test('edad: número pelado → "N años"; lo demás como vino', () => {
  assert.equal(edadConAnios('8'), '8 años');
  assert.equal(edadConAnios(8), '8 años');
  assert.equal(edadConAnios('8 años'), '8 años');
  assert.equal(edadConAnios('sala de 5'), 'sala de 5');
});

test('la herramienta pide los campos que completa el bot', () => {
  assert.equal(HERRAMIENTA_LISTA_ESPERA.name, 'registrar_lista_espera');
  assert.deepEqual(HERRAMIENTA_LISTA_ESPERA.input_schema.required,
    ['jugadora', 'edad', 'sede', 'adulto', 'whatsapp', 'pidio_prueba']);
  assert.ok('comentario' in HERRAMIENTA_LISTA_ESPERA.input_schema.properties);
});
