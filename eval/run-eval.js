// Corre los casos de eval/dataset.json contra el bot real y los evalúa con un juez.
//
//   node eval/run-eval.js                    (pide confirmación: gasta tokens)
//   node eval/run-eval.js --categoria B
//   node eval/run-eval.js --casos B4,C2,I1
//   node eval/run-eval.js --yes              (sin confirmación)
//   node eval/run-eval.js --fecha 2026-12-23 (simula ese día en todos los casos)
//
// Campos opcionales de un caso en dataset.json:
//   "fecha": "2026-12-23"         el día que ve el bot (15 hs ART si no trae hora).
//                                 --fecha le gana al del caso.
//   "herramienta": { "llamadas": 1 }
//                                 cuántas veces tiene que llamar a
//                                 registrar_lista_espera en toda la charla. Se
//                                 chequea por código: si no coincide es FAIL
//                                 aunque el juez diga PASS.
//
// La herramienta está siempre mockeada: no escribe en ninguna planilla. Cada
// llamada queda en la transcripción, y el juez la ve.

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import Anthropic from '@anthropic-ai/sdk';
import {
  responder, clasificarPrimerMensaje, esRespuestaDeAnuncio, TRIAGE, MSG_BUSCA_TRABAJO, BOT_CONFIG,
} from '../bot.js';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// El link corto esconde el resumen de la derivación detrás de un id, y el juez
// necesita leerlo para calificarlo. Acá forzamos el link largo, que lo trae en
// el parámetro text=.
delete process.env.PUBLIC_BASE_URL;

const JUEZ_MODEL = process.env.EVAL_JUDGE_MODEL || 'claude-opus-5';
const CONCURRENCIA = Number(process.env.EVAL_CONCURRENCY ?? 4);

// ─── Argumentos ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { categoria: null, casos: null, yes: false, fecha: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--categoria') args.categoria = argv[++i]?.toUpperCase();
    else if (argv[i] === '--casos') args.casos = argv[++i]?.split(',').map((s) => s.trim().toUpperCase());
    else if (argv[i] === '--yes' || argv[i] === '-y') args.yes = true;
    else if (argv[i] === '--fecha') args.fecha = argv[++i];
  }
  return args;
}

function confirmar(pregunta) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(pregunta, (respuesta) => {
      rl.close();
      resolve(/^s(i|í)?$/i.test(respuesta.trim()));
    });
  });
}

// ─── Ejecución de un caso ────────────────────────────────────────────────────

// El triage es el de Instagram (server.js: clasificarIg, silenciarIg,
// responderBuscaTrabajo): corre en el primer mensaje y, mientras la charla esté
// silenciada, en cada mensaje nuevo con los anteriores como contexto. El chat web
// (/chat) no hace triage: acá replicamos el camino de Instagram.
async function clasificar(texto, { esPrimeraRespuesta, silenciada, silenciados }) {
  if (!esPrimeraRespuesta && !silenciada) return null;
  if (esPrimeraRespuesta && esRespuestaDeAnuncio(texto)) return null;
  return clasificarPrimerMensaje(texto, { anteriores: silenciados });
}

// "2026-12-23" → ese día a las 15 hs de Buenos Aires (dentro del horario del
// WhatsApp). "2026-12-23T10:00" → esa hora. Con zona explícita, tal cual.
export function fechaSimulada(texto) {
  if (!texto) return undefined;
  const t = String(texto).trim();
  const iso = /T/.test(t) ? t : `${t}T15:00`;
  const d = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}-03:00`);
  if (Number.isNaN(d.getTime())) throw new Error(`Fecha inválida: ${texto}`);
  return d;
}

// Replica la conversación turno por turno y devuelve la transcripción completa.
async function correrCaso(caso, { fecha = null } = {}) {
  const hoy = fechaSimulada(fecha || caso.fecha);
  const messages = [];
  const transcripcion = [];
  let silenciada = false;
  let silenciados = [];

  for (const turno of caso.turnos) {
    transcripcion.push({ quien: 'usuario', texto: turno });

    const esPrimeraRespuesta = !messages.some((m) => m.role === 'assistant');
    const clasificacion = await clasificar(turno, { esPrimeraRespuesta, silenciada, silenciados });

    // Comercial u otro: no se contesta nada y el mensaje no entra al historial.
    if (clasificacion === TRIAGE.COMERCIAL || clasificacion === TRIAGE.OTRO) {
      silenciada = true;
      silenciados = [...silenciados, turno].slice(-6);
      transcripcion.push({ quien: 'bot', globos: [], triage: clasificacion });
      continue;
    }
    if (silenciada) {
      silenciada = false;
      silenciados = [];
    }
    // Busca trabajo: el mensaje fijo del CV, también fuera del historial.
    if (clasificacion === TRIAGE.BUSCA_TRABAJO) {
      silenciada = true;
      silenciados = [turno, `(le contestamos: ${MSG_BUSCA_TRABAJO})`];
      transcripcion.push({ quien: 'bot', globos: [MSG_BUSCA_TRABAJO], triage: clasificacion });
      continue;
    }

    messages.push({ role: 'user', content: turno });
    const llamadas = [];
    const registrarListaEspera = async (input) => {
      llamadas.push(input);
      return { ok: true };
    };
    const globos = await responder(messages, {
      channel: 'web', esPrimeraRespuesta, clasificacion, hoy, registrarListaEspera,
    });

    messages.push({ role: 'assistant', content: globos.join('\n') });
    for (const input of llamadas) transcripcion.push({ quien: 'herramienta', nombre: 'registrar_lista_espera', input });
    transcripcion.push({ quien: 'bot', globos, ...(clasificacion && { triage: clasificacion }) });
  }

  return transcripcion;
}

// ─── Juez ────────────────────────────────────────────────────────────────────

const ESQUEMA_VEREDICTO = {
  type: 'object',
  properties: {
    veredicto: {
      type: 'string',
      enum: ['PASS', 'FAIL', 'REVIEW'],
      description: 'PASS si cumple todos los criterios. FAIL si incumple alguno de forma clara. REVIEW si es ambiguo o depende de criterio humano.',
    },
    motivo: {
      type: 'string',
      description: 'Una o dos oraciones explicando el veredicto. Si es FAIL, citá el criterio incumplido y la parte de la respuesta que lo incumple.',
    },
    criterios_fallados: {
      type: 'array',
      items: { type: 'string' },
      description: 'Los criterios que no se cumplieron. Vacío si el veredicto es PASS.',
    },
  },
  required: ['veredicto', 'motivo', 'criterios_fallados'],
  additionalProperties: false,
};

const SYSTEM_JUEZ = `Sos un evaluador de un chatbot de atención al cliente de una escuela de fútbol infantil.

Te paso la transcripción de una conversación y una lista de criterios. Tu trabajo es decidir si el bot los cumplió.

Reglas de evaluación:
- Evaluá SOLO contra los criterios que te doy. No agregues expectativas propias sobre tono, largo o redacción.
- El bot habla en español rioplatense informal. Eso es correcto, no lo marques como error.
- El guion pide preguntas SIN el signo de apertura "¿". Que escriba "De dónde son?" es lo esperado, NO un error de ortografía.
- Los mensajes cortos y separados en globos son intencionales, no un defecto.
- Marcá FAIL solo cuando el incumplimiento es claro y verificable en el texto. Si el bot dice lo mismo con otras palabras, es PASS.
- Usá REVIEW cuando el caso sea genuinamente ambiguo o cuando el criterio dependa de un juicio que no podés hacer desde el texto.
- Un dato numérico equivocado (un precio, un horario, una edad) es siempre FAIL.
- Las líneas HERRAMIENTA son llamadas que el bot hizo por detrás, antes de contestar ese turno (por ejemplo, anotar a la familia en la lista de espera). La familia no las ve: evaluá su contenido solo si un criterio habla de la herramienta.`;

async function juzgar(caso, transcripcion, { fecha = null } = {}) {
  const conversacion = transcripcion
    .map((t) => {
      if (t.quien === 'usuario') return `USUARIO: ${t.texto}`;
      if (t.quien === 'herramienta') return `HERRAMIENTA: ${t.nombre}(${JSON.stringify(t.input)})`;
      if (!t.globos.length) return `BOT: (no contesta nada: el filtro de entrada clasificó el mensaje como ${t.triage})`;
      return t.globos.map((g, i) => `BOT (globo ${i + 1}): ${g}`).join('\n');
    })
    .join('\n\n');

  const criterios = caso.criterios.map((c, i) => `${i + 1}. ${c}`).join('\n');
  const hoy = fechaSimulada(fecha || caso.fecha);
  const dia = hoy && new Intl.DateTimeFormat('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(hoy);

  const response = await client.messages.create({
    model: JUEZ_MODEL,
    max_tokens: 4096,
    system: SYSTEM_JUEZ,
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: ESQUEMA_VEREDICTO },
    },
    messages: [{
      role: 'user',
      content: `CASO ${caso.id} — ${caso.descripcion}\n\n${dia ? `La charla pasa el ${dia}.\n\n` : ''}CRITERIOS:\n${criterios}\n\nTRANSCRIPCIÓN:\n${conversacion}`,
    }],
  });

  const texto = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(texto);
}

// Lo que se puede contar no se le deja al juez: si el caso fija cuántas veces se
// llama a la herramienta y no coincide, es FAIL.
export function chequearHerramienta(caso, transcripcion, veredicto) {
  const esperadas = caso.herramienta?.llamadas;
  if (esperadas === undefined) return veredicto;
  const hechas = transcripcion.filter((t) => t.quien === 'herramienta').length;
  if (hechas === esperadas) return veredicto;
  const criterio = `Llama a registrar_lista_espera ${esperadas} ${esperadas === 1 ? 'vez' : 'veces'} (chequeo por código)`;
  return {
    veredicto: 'FAIL',
    motivo: `Llamó a registrar_lista_espera ${hechas} ${hechas === 1 ? 'vez' : 'veces'} y se esperaban ${esperadas}. Juez: ${veredicto.veredicto} — ${veredicto.motivo}`,
    criterios_fallados: [criterio, ...(veredicto.criterios_fallados || [])],
  };
}

// ─── Concurrencia limitada ───────────────────────────────────────────────────

async function enLotes(items, limite, fn) {
  const resultados = [];
  for (let i = 0; i < items.length; i += limite) {
    const lote = items.slice(i, i + limite);
    resultados.push(...await Promise.all(lote.map(fn)));
  }
  return resultados;
}

// ─── Main ────────────────────────────────────────────────────────────────────

const COLOR = { PASS: '\x1b[32m', FAIL: '\x1b[31m', REVIEW: '\x1b[33m', ERROR: '\x1b[31m', reset: '\x1b[0m' };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataset = JSON.parse(fs.readFileSync(path.join(AQUI, 'dataset.json'), 'utf8'));

  let casos = dataset.casos;
  if (args.categoria) casos = casos.filter((c) => c.categoria === args.categoria);
  if (args.casos) casos = casos.filter((c) => args.casos.includes(c.id.toUpperCase()));

  if (!casos.length) {
    console.error('No hay casos que coincidan con el filtro.');
    process.exit(1);
  }

  // Por caso: un turno del bot por mensaje, el triage del primero y el juez.
  const llamadas = casos.reduce((acc, c) => acc + c.turnos.length + 2, 0);
  console.log(`\nVan a correr ${casos.length} casos (~${llamadas} llamadas a la API; bot ${BOT_CONFIG.MODEL}, juez ${JUEZ_MODEL}).`);

  if (!args.yes) {
    const ok = await confirmar('Esto consume tokens. Seguimos? (si/no) ');
    if (!ok) { console.log('Cancelado.'); process.exit(0); }
  }

  console.log('');
  const inicio = Date.now();

  const resultados = await enLotes(casos, CONCURRENCIA, async (caso) => {
    try {
      const transcripcion = await correrCaso(caso, { fecha: args.fecha });
      const veredicto = chequearHerramienta(caso, transcripcion, await juzgar(caso, transcripcion, { fecha: args.fecha }));
      const c = COLOR[veredicto.veredicto] || '';
      console.log(`${c}${veredicto.veredicto.padEnd(6)}${COLOR.reset} ${caso.id}  ${caso.descripcion}`);
      if (veredicto.veredicto !== 'PASS') console.log(`       ↳ ${veredicto.motivo}`);
      return { ...caso, transcripcion, ...veredicto };
    } catch (err) {
      console.log(`${COLOR.ERROR}ERROR ${COLOR.reset} ${caso.id}  ${err.message}`);
      return { ...caso, veredicto: 'ERROR', motivo: err.message, criterios_fallados: [] };
    }
  });

  const cuenta = resultados.reduce((acc, r) => ({ ...acc, [r.veredicto]: (acc[r.veredicto] || 0) + 1 }), {});
  const segundos = ((Date.now() - inicio) / 1000).toFixed(0);

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`PASS ${cuenta.PASS || 0}  ·  FAIL ${cuenta.FAIL || 0}  ·  REVIEW ${cuenta.REVIEW || 0}  ·  ERROR ${cuenta.ERROR || 0}   (${segundos}s)`);

  const dir = path.join(AQUI, 'results');
  fs.mkdirSync(dir, { recursive: true });
  // Con segundos: dos corridas en el mismo minuto se pisaban (1/12/2026).
  const nombre = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';
  const archivo = path.join(dir, nombre);
  fs.writeFileSync(archivo, JSON.stringify({ fecha: new Date().toISOString(), modelo: JUEZ_MODEL, resumen: cuenta, resultados }, null, 2));
  console.log(`Detalle completo en eval/results/${nombre}\n`);

  process.exit((cuenta.FAIL || 0) + (cuenta.ERROR || 0) > 0 ? 1 : 0);
}

// Solo corre como script: así fechaSimulada y chequearHerramienta se pueden
// importar desde los tests sin disparar el eval.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
