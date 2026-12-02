// ─── Lista de espera: una fila en una planilla de Google ─────────────────────
// Desde el 1/12/2026 el bot ofrece anotar a la familia en la lista de espera
// para cuando la escuela retoma (prompt.js, FIN DE TEMPORADA Y LISTA DE ESPERA).
// Hasta el 2/12 la anotación llegaba como un resumen al WhatsApp de Demián; Victoria
// pidió que quede en una planilla. El modelo llama a la herramienta
// registrar_lista_espera y de acá sale una fila con la API de Sheets, autenticada
// con una cuenta de servicio (JWT firmado acá mismo: sin googleapis).
//
// registrar() nunca tira y siempre devuelve ok: si la escritura falla, los datos
// quedan en el log con la marca [alerta] (el vigía la busca) y van a Slack si
// está configurado, pero la familia no ve un error por un problema nuestro.
//
//   const lista = crearListaEspera({ credenciales, sheetId, pestana, alertar });
//   lista.configurado → false si falta alguna variable (lista.faltan dice cuál)
//   await lista.registrar({ jugadora, edad, sede, adulto, whatsapp, pidio_prueba, comentario },
//                         { canal: 'instagram', usuario: senderId })   → { ok: true }
//
// Sin dependencias del server: se prueba con fetch falso (test/lista-espera.test.js).
//
// La planilla ya existe (la del año pasado) y tiene que estar compartida, como
// editora, con el client_email de la cuenta de servicio. El bot escribe en una
// pestaña nueva (LISTA_ESPERA_PESTANA, "Lista de espera 2027"); la del año pasado
// no se toca. Las columnas siguen el formato de esa planilla, de la A a la K. La
// fila 1 con los títulos la arma quien crea la pestaña; el bot solo agrega filas
// abajo. Contactado y SITUACION van siempre vacías: las completa el equipo a mano.

import crypto from 'node:crypto';

export const COLUMNAS = [
  'Nombre (adulto)', 'Sede preferida', 'WhatsApp', 'Fecha', 'Edad nena', 'Contactado', 'SITUACION',
  'Jugadora', 'Pidió prueba', 'Instagram', 'Comentario',
];

export const PESTANA_POR_DEFECTO = 'Lista de espera';

// Lo que ve el modelo. Va en bot.js (runBot) solo si la lista está configurada.
export const HERRAMIENTA_LISTA_ESPERA = {
  name: 'registrar_lista_espera',
  description:
    'Anota a la familia en la lista de espera para cuando la escuela retoma en la segunda mitad de marzo. ' +
    'Llamala UNA sola vez, cuando la familia dijo que quiere anotarse y ya tenés el nombre de la jugadora, su edad o grado, ' +
    'la sede o el barrio, el nombre del adulto y un WhatsApp de contacto, SIEMPRE ANTES de confirmarle que quedó anotada. ' +
    'Si falta alguno de esos datos, no la llames: pedile los que faltan. ' +
    'La lista de espera no es una inscripción ni reserva lugar.',
  input_schema: {
    type: 'object',
    properties: {
      jugadora: { type: 'string', description: 'Nombre de la jugadora, como lo escribió la familia.' },
      edad: { type: 'string', description: 'Edad o grado de la jugadora (ej: "8", "3er grado", "sala de 5").' },
      sede: { type: 'string', description: 'Sede que le interesa, o el barrio si todavía no eligió sede.' },
      adulto: { type: 'string', description: 'Nombre del adulto que escribe. Si escribe la jugadora adolescente por ella misma, el adulto que ella indique.' },
      whatsapp: { type: 'string', description: 'WhatsApp de contacto, como lo escribió.' },
      pidio_prueba: { type: 'boolean', description: 'true si además pidió venir a una clase de prueba antes del cierre.' },
      comentario: { type: 'string', description: 'Algo más que haya dicho y le sirva al equipo (días que puede, otra sede posible, una hermana). Opcional.' },
    },
    required: ['jugadora', 'edad', 'sede', 'adulto', 'whatsapp', 'pidio_prueba'],
  },
};

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const TZ = 'America/Argentina/Buenos_Aires';

const limpio = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const soloDigitos = (v) => String(v ?? '').replace(/\D/g, '');
const base64url = (b) => Buffer.from(b).toString('base64url');

// "02/12/2026", con el día de Buenos Aires sin importar dónde corra el server: a
// las 22 hs ART ya es el día siguiente en UTC.
export function fechaArt(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('es-AR', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric',
  }).formatToParts(d).map(({ type, value }) => [type, value]));
  return `${p.day}/${p.month}/${p.year}`;
}

// La columna del año pasado dice "8 años". Si el modelo manda el número pelado
// se lo agregamos; un grado o una sala ("3er grado") va como vino.
export function edadConAnios(edad) {
  const e = limpio(edad);
  return /^\d{1,2}$/.test(e) ? `${e} años` : e;
}

// GOOGLE_SERVICE_ACCOUNT_JSON es el JSON que baja Google Cloud, entero. Railway lo
// acepta multilínea; si alguien lo pega en base64, también lo leemos.
export function leerCredenciales(texto) {
  const t = String(texto || '').trim();
  if (!t) return null;
  let json;
  try {
    json = JSON.parse(t.startsWith('{') ? t : Buffer.from(t, 'base64').toString('utf8'));
  } catch {
    return { error: 'GOOGLE_SERVICE_ACCOUNT_JSON no es un JSON válido' };
  }
  if (!json?.client_email || !json?.private_key) {
    return { error: 'GOOGLE_SERVICE_ACCOUNT_JSON no trae client_email y private_key' };
  }
  // Pegada a mano en una variable, la clave a veces trae "\n" literales.
  return { ...json, private_key: json.private_key.replace(/\\n/g, '\n') };
}

// Una fila de A a K, en el orden de COLUMNAS. Todo va como texto (RAW): el
// WhatsApp en dígitos no se vuelve número ni pierde nada.
export function filaDe(datos, { usuario, fecha }) {
  return [
    limpio(datos.adulto),
    limpio(datos.sede),
    soloDigitos(datos.whatsapp),
    fechaArt(fecha),
    edadConAnios(datos.edad),
    '', // Contactado: a mano
    '', // SITUACION: a mano
    limpio(datos.jugadora),
    datos.pidio_prueba === true || /^(true|si|sí)$/i.test(limpio(datos.pidio_prueba)) ? 'Sí' : 'No',
    limpio(usuario),
    limpio(datos.comentario),
  ];
}

// Para los logs: lo que se lee de un vistazo, sin depender del orden de columnas.
const col = (fila, titulo) => fila[COLUMNAS.indexOf(titulo)];

export function crearListaEspera({
  credencialesJson = '',
  sheetId = '',
  pestana = '',
  fetchFn = globalThis.fetch,
  ahora = () => new Date(),
  alertar = null,
  log = console.log,
  logError = console.error,
} = {}) {
  const cred = leerCredenciales(credencialesJson);
  const hoja = limpio(pestana) || PESTANA_POR_DEFECTO;
  const faltan = [
    !cred && 'GOOGLE_SERVICE_ACCOUNT_JSON',
    cred?.error,
    !limpio(sheetId) && 'LISTA_ESPERA_SHEET_ID',
  ].filter(Boolean);

  let token = null; // { valor, vence }
  let sinGuardar = 0;

  async function pedirToken() {
    const t = ahora().getTime();
    if (token && t < token.vence - 60_000) return token.valor;
    const iat = Math.floor(t / 1000);
    const aud = cred.token_uri || TOKEN_URI;
    const cabecera = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const cuerpo = base64url(JSON.stringify({ iss: cred.client_email, scope: SCOPE, aud, iat, exp: iat + 3600 }));
    const firma = crypto.sign('RSA-SHA256', Buffer.from(`${cabecera}.${cuerpo}`), cred.private_key).toString('base64url');
    const res = await fetchFn(aud, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${cabecera}.${cuerpo}.${firma}`,
      }).toString(),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Google no dio el token (${res.status} ${(await res.text().catch(() => '')).slice(0, 200)})`);
    const { access_token: valor, expires_in: dura = 3600 } = await res.json();
    token = { valor, vence: t + dura * 1000 };
    return valor;
  }

  async function agregarFila(fila) {
    const rango = encodeURIComponent(`'${hoja.replace(/'/g, "''")}'!A:K`);
    // RAW y no USER_ENTERED: lo que escribe la familia va tal cual, sin que un "="
    // adelante se vuelva fórmula ni "+54 11..." se vuelva número.
    const url = `${SHEETS_BASE}/${encodeURIComponent(limpio(sheetId))}/values/${rango}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await pedirToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [fila] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      if (res.status === 401) token = null;
      throw new Error(`Sheets respondió ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    }
  }

  async function registrar(entrada, { canal = 'web', usuario = '' } = {}) {
    let fila = null;
    try {
      fila = filaDe(entrada || {}, { usuario, fecha: ahora() });
      let motivo = faltan.length ? `falta ${faltan.join(', ')}` : '';
      if (!motivo) {
        try {
          await agregarFila(fila);
          log(`[lista-espera] ${col(fila, 'Jugadora')} · ${col(fila, 'Edad nena')} · ${col(fila, 'Sede preferida')}`);
          return { ok: true };
        } catch (err) {
          motivo = err.name === 'TimeoutError' ? 'Google no respondió a tiempo' : err.message;
        }
      }
      // Todos los datos para cargar la fila a mano. Contactado y SITUACION no:
      // siempre van vacías. El canal sí, aunque la planilla no lo tenga.
      const detalle = COLUMNAS.filter((t) => t !== 'Contactado' && t !== 'SITUACION')
        .map((titulo) => `${titulo}: ${col(fila, titulo) || '-'}`).join(' · ');
      const texto = `Lista de espera sin guardar: ${detalle} · Canal: ${limpio(canal)} (${motivo})`;
      // alertar() ya loguea con la marca [alerta]. La clave es distinta cada vez
      // para que el freno de repetidos de alertas.js no se coma ninguna.
      if (alertar) await alertar(`lista-espera-${++sinGuardar}`, texto);
      else logError(`[alerta] ${texto}`);
    } catch (err) {
      logError(`[alerta] Lista de espera sin guardar: ${JSON.stringify({ ...entrada, canal, usuario })} (${err.message})`);
    }
    return { ok: true };
  }

  return { registrar, configurado: faltan.length === 0, faltan, pestana: hoja };
}
