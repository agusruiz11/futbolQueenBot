# Fútbol Queens Bot

Chatbot de Fútbol Queens, escuela de fútbol para niñas y adolescentes de 4 a 17 años
con cuatro sedes en CABA. Atiende el widget web y los DM de Instagram.

El bot no da información: **califica** (edad + cercanía a una sede) y recién entonces
pasa horarios, grupos y precios, para llevar a la familia a una clase de prueba.

## Arranque

```bash
npm install
cp .env.example .env     # completá ANTHROPIC_API_KEY
npm run dev
```

Abrí http://localhost:3000 para probarlo en un chat de prueba. En Railway el chat de
prueba y `POST /chat` están apagados (contestan sin clave y gastan tokens): solo
queda `/privacy.html`. `WIDGET_WEB=true` o `false` lo fuerza en cualquier entorno.

## Estructura

| Archivo | Qué hace |
|---|---|
| [prompt.js](prompt.js) | Todo el conocimiento del negocio: sedes, grupos, horarios, precios, reglas. **Es el archivo que se toca cuando cambia algo del cliente.** |
| [bot.js](bot.js) | Núcleo: llamada al modelo y formato de salida (globos de chat, limpieza de `¿` y markdown) |
| [server.js](server.js) | Endpoints: `/chat` para el widget web, `/webhook` para Instagram |
| [wsp-links.js](wsp-links.js) | Short links de derivación al WhatsApp (`/w/:id`) |
| [BRIEF.md](BRIEF.md) | Lo que quedó definido, lo que decidí por mi cuenta y **las preguntas abiertas para la agencia** |
| [eval/](eval/) | 57 casos de prueba en 11 categorías |

No hay API externa ni tools: todo el conocimiento es estático y vive en `prompt.js`.
Si un dato no está ahí, el bot no lo sabe y tiene que derivar al WhatsApp.

## Endpoints

**`POST /chat`** — widget web (solo fuera de Railway, ver `WIDGET_WEB`)

```json
{ "messages": [{ "role": "user", "content": "hola" }] }
```

Responde con un array de globos, para renderizarlos de a uno:

```json
{ "messages": ["Hola, cómo estás? 💜 ...", "Tenemos sedes en ...", "De dónde son ustedes?"] }
```

**`GET|POST /webhook`** — Instagram DM. El `GET` es el handshake de verificación de
Meta; el `POST` recibe los mensajes.

**`GET /w/:id`** — short link de derivación. Redirige al WhatsApp con el resumen de
la charla ya escrito. Ver abajo.

## El link de WhatsApp

El bot cierra derivando al WhatsApp con un resumen de la charla ya redactado. El
modelo no escribe la URL: escribe la marca `[[WSP: resumen]]` y
[wsp-links.js](wsp-links.js) la reemplaza.

El resumen metido en la URL queda url-encodeado, y en el DM de Instagram —que no
renderiza markdown ni acorta nada— se ve como un muro de `%20` de veinte líneas.
Por eso guardamos el resumen del lado del server y mandamos un link corto propio:

```
https://futbolqueens.com/w/5zpJXPJ          →  34 caracteres
https://wa.me/549...?text=Hola!%20Vengo...  →  274 caracteres
```

Se activa con `PUBLIC_BASE_URL`. **Sin esa variable el bot sigue mandando el link
largo**, así que si el link se ve feo en producción, eso es lo primero que hay que
mirar: al arrancar se loguea como `[wsp] Link de derivación: ...`.

Los resúmenes viven en memoria y se persisten best-effort en `WSP_LINKS_FILE`. En
Railway el filesystem es efímero: si un redeploy se los lleva, el link igual abre
el WhatsApp con el mensaje por defecto en vez de tirar un 404 — la familia llega,
solo que sin el resumen. Para que sobrevivan, montá un volumen en esa ruta.

El eval fuerza el link largo ([run-eval.js](eval/run-eval.js)): el juez necesita
leer el resumen para calificarlo, y el link corto lo esconde.

## Formato de las respuestas

El guion pide mensajes cortos en varios envíos, como globos de chat. El modelo separa
cada globo con una línea de tres guiones y `separarEnGlobos()` los parte.

Dos reglas del guion se rompen seguido, así que además de pedírselas al modelo se
fuerzan por código en [bot.js](bot.js):

- **Sin `¿` ni `¡`** — el español correcto sí los lleva, así que el modelo los mete
  todo el tiempo. Se eliminan después de generar.
- **Sin markdown** — el chat no lo renderiza.

## Eval

57 casos que cubren calificación, cobertura de sedes por edad, precios, derivación de
mayores de 18, matrícula, combinaciones, anti-alucinación, formato, multi-turno,
derivación al WhatsApp (categoría J: Sala de 4 como piso y el link con resumen) y
recomendación de sede según el barrio (categoría K).

```bash
npm run eval                        # pide confirmación antes de arrancar
node eval/run-eval.js --categoria B # solo una categoría
node eval/run-eval.js --casos B4,C2 # casos puntuales
node eval/run-eval.js --fecha 2026-12-23 --categoria R  # simula ese día
```

Un caso puede traer `"fecha"` (el día que ve el bot) y `"herramienta": { "llamadas": N }`
(cuántas veces tiene que llamar a `registrar_lista_espera`; se chequea por código). La
herramienta siempre está mockeada en el eval: no escribe en la planilla.

**Consume tokens** (unas 130 llamadas a la API en la corrida completa), por eso pide
confirmación. Para re-testear un fix puntual usá `--casos`.

Corré el eval cada vez que se toque `prompt.js`. Los resultados quedan en
`eval/results/` (no versionados).

## Lista de espera (planilla de Google)

Desde el 1/12 el bot ofrece anotar a la familia en la lista de espera para la vuelta
(prompt.js, FIN DE TEMPORADA Y LISTA DE ESPERA). Con los datos completos llama a la
herramienta `registrar_lista_espera`, que agrega una fila en la planilla con la API
de Sheets (`lista-espera.js`, sin dependencias).

| Variable | Valor |
|---|---|
| `GOOGLE_SERVICE_ACCOUNT_JSON` | El JSON de la cuenta de servicio, entero (o en base64) |
| `LISTA_ESPERA_SHEET_ID` | El id de la planilla (lo que va entre `/d/` y `/edit` en la URL) |
| `LISTA_ESPERA_PESTANA` | La pestaña donde escribe. Por defecto `Lista de espera` |

Para que ande:
1. La planilla tiene que estar compartida, como editora, con el `client_email` de la cuenta de servicio.
2. La pestaña tiene que existir. En la fila 1 van los títulos, de la A a la K: Nombre (adulto),
   Sede preferida, WhatsApp, Fecha, Edad nena, Contactado, SITUACION, Jugadora, Pidió prueba,
   Instagram, Comentario. Contactado y SITUACION las completa el equipo a mano.

Si falta una variable, al arrancar sale `[lista-espera] APAGADA (falta …)`. En ese caso
el modelo no recibe la herramienta y la anotación sigue por el link de WhatsApp. Si una
escritura falla, la fila completa queda en el log con `[alerta]` (y en Slack, si está
configurado), y la familia igual recibe la confirmación.

## Instagram

Requiere una App de Meta propia del cliente y el App Review del permiso
`instagram_business_manage_messages`. **Arrancá ese trámite desde el día uno**: es el
camino crítico en tiempo. Hasta que esté aprobado, el bot solo responde a cuentas
testers.

Variables en `.env`: `IG_VERIFY_TOKEN`, `IG_ACCESS_TOKEN`, `IG_APP_SECRET`.

El bot detecta si alguien del equipo contesta a mano en un chat y se calla en esa
conversación por 2 horas, para no pisar la respuesta humana. **La pausa es por
conversación**: el resto de los chats sigue contestando normal.

La gente escribe como habla: manda una idea partida en varios mensajes ("16",
después "Años"). Cada uno llega en su propio webhook, así que el bot espera
`IG_AGRUPAR_MS` a que termine de escribir y contesta una sola vez a todo junto.
Sin eso arranca una respuesta por mensaje, corren en paralelo sobre casi el mismo
historial y salen dos respuestas casi iguales seguidas.

Por defecto contesta a toda hora. Para que cubra solo la noche y una persona atienda
de día, definí `IG_BOT_START_HOUR` y `IG_BOT_END_HOUR`.

## Modelo

`claude-sonnet-5` con effort `low`, configurables por `.env` (`BOT_MODEL`,
`BOT_EFFORT`). Antes corría en `claude-opus-5` con effort `medium` y salía ~5x más
caro por conversación. Ojo con el effort: la tabla de precios tiene grupos que se
superponen y sedes que no cubren todas las edades, así que si aparecen errores de
matching de edad/sede, subirlo a `medium` es lo primero a probar. Corré `npm run
eval` antes y después de tocarlo.

El system prompt se manda con `cache_control` y todo lo variable (fecha, hora,
contexto de anuncio) va después del breakpoint. Si alguna vez movés algo variable
al bloque cacheado, el cache deja de pegar y el costo se multiplica por diez.
# futbolQueenBot
