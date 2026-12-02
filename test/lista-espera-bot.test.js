// El bucle de tool use de runBot contra un mock de la API de Anthropic: la
// herramienta se ejecuta una vez y su resultado vuelve al modelo; sin planilla
// configurada el modelo no la recibe; la fecha se puede simular (eval).
//   npm test
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let cola = [];       // respuestas que devuelve el mock, en orden
let pedidos = [];    // cuerpos que recibió
const mock = http.createServer((req, res) => {
  let cuerpo = '';
  req.on('data', (c) => { cuerpo += c; });
  req.on('end', () => {
    pedidos.push(JSON.parse(cuerpo));
    const r = cola.shift() ?? { content: [{ type: 'text', text: 'fin' }], stop_reason: 'end_turn' };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      id: 'msg_test', type: 'message', role: 'assistant', model: 'test', stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 }, ...r,
    }));
  });
});
await new Promise((r) => mock.listen(0, r));
after(() => mock.close());

process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.ANTHROPIC_API_KEY = 'test';
process.env.ANTHROPIC_BASE_URL = `http://localhost:${mock.address().port}`;
process.env.BOT_FALLBACKS = 'false';
delete process.env.PUBLIC_BASE_URL;
delete process.env.MAX_GLOBOS;

const { runBot, responder, NOTA_SIN_LISTA, NOTA_PRIMERA_RESPUESTA } = await import('../bot.js');
const { fechaSimulada, chequearHerramienta } = await import('../eval/run-eval.js');

beforeEach(() => { cola = []; pedidos = []; });

const DATOS = { jugadora: 'Martina', edad: '9', sede: 'Caballito', adulto: 'Laura', whatsapp: '11 5555 1234', pidio_prueba: false };
const llamarHerramienta = (id = 'toolu_1') => ({
  content: [{ type: 'tool_use', id, name: 'registrar_lista_espera', input: DATOS }],
  stop_reason: 'tool_use',
});
const MENSAJES = [{ role: 'user', content: 'anotala: Martina, 9, Caballito. Soy Laura, 11 5555 1234' }];

test('llama a la herramienta una vez, le devuelve el resultado al modelo y contesta con el texto final', async () => {
  cola = [llamarHerramienta(), {
    content: [{ type: 'text', text: 'Listo Laura, Martina quedó anotada en la lista de espera. Así les avisamos apenas retomamos.' }],
    stop_reason: 'end_turn',
  }];
  const llamadas = [];
  const globos = await runBot(MENSAJES, {
    registrarListaEspera: async (input) => { llamadas.push(input); return { ok: true }; },
  });

  assert.deepEqual(llamadas, [DATOS]);
  assert.deepEqual(globos, ['Listo Laura, Martina quedó anotada en la lista de espera. Así les avisamos apenas retomamos.']);
  assert.equal(pedidos.length, 2);
  assert.deepEqual(pedidos[0].tools.map((t) => t.name), ['registrar_lista_espera']);

  const [, asistente, resultado] = pedidos[1].messages;
  assert.equal(asistente.role, 'assistant');
  assert.equal(asistente.content[0].type, 'tool_use');
  assert.deepEqual(resultado, {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"ok":true}' }],
  });
  assert.equal(MENSAJES.length, 1, 'no toca el historial que le pasaron');
});

test('el texto que el modelo escribe antes de llamar a la herramienta no se pierde', async () => {
  cola = [
    { content: [{ type: 'text', text: 'Dale, la anoto.' }, ...llamarHerramienta().content], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Listo, quedó anotada.' }], stop_reason: 'end_turn' },
  ];
  const globos = await runBot(MENSAJES, { registrarListaEspera: async () => ({ ok: true }) });
  assert.deepEqual(globos, ['Dale, la anoto.', 'Listo, quedó anotada.']);
});

test('si la herramienta tira, el modelo recibe el error y la charla sigue', async () => {
  cola = [llamarHerramienta(), { content: [{ type: 'text', text: 'Listo.' }], stop_reason: 'end_turn' }];
  const globos = await runBot(MENSAJES, { registrarListaEspera: async () => { throw new Error('boom'); } });
  assert.deepEqual(globos, ['Listo.']);
  assert.equal(pedidos[1].messages.at(-1).content[0].content, '{"error":"boom"}');
});

test('un modelo que llama en loop se corta a las 4 vueltas', async () => {
  cola = Array.from({ length: 10 }, (_, i) => llamarHerramienta(`toolu_${i}`));
  let veces = 0;
  const globos = await runBot(MENSAJES, { registrarListaEspera: async () => { veces++; return { ok: true }; } });
  assert.equal(pedidos.length, 4);
  assert.equal(veces, 4);
  assert.equal(globos.length, 1, 'sale el mensaje de respaldo');
});

test('sin planilla configurada: el modelo no recibe la herramienta y sí la nota para anotar por el link', async () => {
  cola = [{ content: [{ type: 'text', text: 'Hola' }], stop_reason: 'end_turn' }];
  await runBot(MENSAJES);
  assert.equal(pedidos[0].tools, undefined);
  assert.ok(pedidos[0].system[1].text.includes(NOTA_SIN_LISTA));
  assert.ok(!pedidos[0].system[0].text.includes(NOTA_SIN_LISTA), 'la nota no va en el bloque cacheado');
});

test('con planilla, la nota no va', async () => {
  await runBot(MENSAJES, { registrarListaEspera: async () => ({ ok: true }) });
  assert.ok(!pedidos[0].system[1].text.includes(NOTA_SIN_LISTA));
});

test('hoy simulado: el modelo ve esa fecha', async () => {
  await runBot(MENSAJES, { hoy: fechaSimulada('2026-12-23') });
  assert.match(pedidos[0].system[1].text, /^Hoy es 23 de diciembre de 2026 y son las 15 hs\./);
});

test('primera respuesta detrás de la presentación: el modelo sabe que tiene un globo menos', async () => {
  await responder([{ role: 'user', content: 'somos de Caballito, tiene 10, puede ir a probar esta semana?' }], { esPrimeraRespuesta: true });
  assert.ok(pedidos[0].system[1].text.includes(NOTA_PRIMERA_RESPUESTA));
  assert.match(NOTA_PRIMERA_RESPUESTA, /como máximo 2 globos/);
});

test('de la segunda respuesta en adelante, la nota no va', async () => {
  await responder([
    { role: 'user', content: 'hola' }, { role: 'assistant', content: 'De dónde son?' }, { role: 'user', content: 'Caballito' },
  ]);
  assert.ok(!pedidos[0].system[1].text.includes(NOTA_PRIMERA_RESPUESTA));
});

test('eval: fechaSimulada toma ART por defecto y rechaza basura', () => {
  assert.equal(fechaSimulada('2026-12-23').toISOString(), '2026-12-23T18:00:00.000Z');
  assert.equal(fechaSimulada('2026-12-23T10:00').toISOString(), '2026-12-23T13:00:00.000Z');
  assert.equal(fechaSimulada(undefined), undefined);
  assert.throws(() => fechaSimulada('23/12'), /Fecha inválida/);
});

test('eval: si el caso fija las llamadas y no coinciden, es FAIL aunque el juez diga PASS', () => {
  const pass = { veredicto: 'PASS', motivo: 'ok', criterios_fallados: [] };
  const conUna = [{ quien: 'usuario' }, { quien: 'herramienta' }, { quien: 'bot' }];
  assert.equal(chequearHerramienta({}, conUna, pass), pass);
  assert.equal(chequearHerramienta({ herramienta: { llamadas: 1 } }, conUna, pass), pass);
  const r = chequearHerramienta({ herramienta: { llamadas: 0 } }, conUna, pass);
  assert.equal(r.veredicto, 'FAIL');
  assert.match(r.motivo, /1 vez y se esperaban 0/);
});
