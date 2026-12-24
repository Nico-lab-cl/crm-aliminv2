import prisma from "./prisma";
import { reportarUsoIA } from "./usoIA";
import { tokenInstagram } from "./tokenInstagram";
import { oficinaDice, oficinaTrabaja } from "./oficina";
import { pedirUnaPersona } from "./ali";

/**
 * Respuesta automática de Instagram y Facebook.
 *
 * Cuando alguien comenta una publicación o escribe su primer DM, la IA solo
 * CLASIFICA qué está pidiendo (Lomas del Mar, Arena y Sol, info general,
 * visita, otro). El texto que se manda es siempre una plantilla fija de este
 * archivo: la IA no redacta nada, así no puede inventar precios ni plazos.
 *
 * - Comentario: respuesta pública corta + un mensaje privado (private reply)
 *   con el enlace al brochure. Meta permite un solo mensaje privado por
 *   comentario hasta que la persona conteste.
 * - Primer DM: la portada del brochure como imagen + el texto con el enlace.
 *
 * Después de eso calla: la conversación sigue con el asesor en la bandeja.
 * Se responde una vez por persona cada DIAS_ENTRE_RESPUESTAS, y nunca si un
 * asesor ya escribió.
 *
 * Los mensajes se guardan con senderType "ali" y sourceType "AUTO", y cuando
 * la persona abre el brochure aliminspa.cl avisa y queda una nota "EVENTO".
 *
 * Env: META_PAGE_ACCESS_TOKEN (ya existía), ANTHROPIC_API_KEY (sin ella se
 * clasifica por palabras clave) y RESPUESTA_AUTO_ACTIVA=false para apagarla.
 */

export const AUTO_SOURCE = "AUTO";
export const EVENTO_SOURCE = "EVENTO";
const ALI_SENDER = "ali";

const GRAPH = "https://graph.facebook.com/v21.0";
const SITIO = "https://aliminspa.cl";
const MODELO = process.env.RESPUESTA_AUTO_MODELO || "claude-haiku-5-5";
const DIAS_ENTRE_RESPUESTAS = 7;

export type Categoria = "lomas" | "arena" | "general" | "visita" | "otro" | "ignorar";
export type Via = "comentario" | "dm";

export function respuestaAutoActiva() {
  return Boolean(process.env.META_PAGE_ACCESS_TOKEN) && process.env.RESPUESTA_AUTO_ACTIVA !== "false";
}

/* ── Ids que mandó este proceso ──────────────────────────────────────
 * Meta devuelve como webhook lo que manda la página (ecos de DM y la
 * respuesta pública al comentario). Lo que mandó la respuesta automática ya
 * está guardado como "ali", así que esos avisos se ignoran. Se recuerdan acá
 * porque el webhook puede llegar antes de que termine de guardarse. */
const enviados = new Set<string>();
export function recordar(id?: string | null) {
  if (!id) return;
  enviados.add(id);
  setTimeout(() => enviados.delete(id), 10 * 60 * 1000).unref?.();
}
export function loEnvioLaRespuestaAuto(id?: string | null) {
  return Boolean(id && enviados.has(id));
}

/* ── Clasificación ─────────────────────────────────────────────────── */

const INSTRUCCIONES = `Clasificas mensajes que la gente deja en Instagram y Facebook de Alimin, una inmobiliaria chilena que vende terrenos urbanizados en El Tabo (Litoral Central). Hay dos proyectos en venta: "Lomas del Mar" (terrenos de 200 y 390 m²) y "Arena y Sol" (terrenos de 200 m²). Recibes el texto de la publicación (si lo hay) y el mensaje de la persona.

Categorías:
- lomas: pregunta o muestra interés por Lomas del Mar (o la publicación es de Lomas del Mar y pide info/precio/cuotas).
- arena: lo mismo, pero de Arena y Sol.
- general: pide info, precio, cuotas, ubicación, financiamiento, "+info", "me interesa", sin que se sepa el proyecto.
- La palabra "terreno" sola o como pedido ("TERRENO", "terreno por favor", "quiero un terreno") SIEMPRE es un pedido de información, porque los videos dicen "Comenta TERRENO y te enviamos los precios": usa arena o lomas si la publicación nombra solo ese proyecto; si no, general.
- visita: quiere ir a ver los terrenos, agendar o pregunta cuándo se puede visitar.
- otro: reclamo, postventa, ya es cliente, pregunta que no es de compra, insulto, o algo que necesita a una persona.
- ignorar: no pide nada: emojis, felicitaciones, "qué lindo", etiqueta a otra persona sin preguntar, spam.

Si duda entre un proyecto y general, usa general. Responde solo con la herramienta.`;

const HERRAMIENTA = {
  name: "clasificar",
  description: "Devuelve la categoría del mensaje.",
  input_schema: {
    type: "object",
    properties: {
      categoria: { type: "string", enum: ["lomas", "arena", "general", "visita", "otro", "ignorar"] },
    },
    required: ["categoria"],
  },
};

const sinTildes = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** El proyecto de la publicación, si nombra uno solo. */
function proyectoDePublicacion(publicacion?: string | null): Categoria {
  const p = sinTildes(publicacion || "");
  if (/lomas del mar/.test(p) && !/arena y sol/.test(p)) return "lomas";
  if (/arena y sol/.test(p) && !/lomas del mar/.test(p)) return "arena";
  return "general";
}

/*
 * El video "verano a verano" termina con "Comenta TERRENO y te enviamos los
 * precios" (Nicolás, 24-12-2026). Ese comentario se responde siempre, sin
 * preguntarle a la IA: solo vale si el mensaje es la palabra con saludos o
 * cortesías alrededor. Cualquier otra cosa ("no quiero terreno", "mi terreno",
 * etiquetar a alguien) la sigue decidiendo el clasificador.
 */
const RELLENO = /^(hola|holi|buen|buenos?|buenas|dias?|tardes?|noches?|por|favor|porfa|porfis|porfavor|gracias|muchas|saludos|quiero|quisiera|un|el|los|unos)$/;
export function soloPideTerreno(texto: string): boolean {
  const palabras = sinTildes(texto).replace(/@alimin[\w.]*/g, " ").replace(/[^a-z@ñ\s]/g, " ").split(/\s+/).filter(Boolean);
  const resto = palabras.filter((x) => !RELLENO.test(x));
  return resto.length > 0 && resto.every((x) => /^ter+en+os?$/.test(x));
}

/** Respaldo sin IA (sin API key o si la API falla). */
export function clasificarPorPalabras(texto: string, publicacion?: string | null): Categoria {
  const t = sinTildes(texto);
  if (/reclamo|estafa|devoluc|mi lote|mi terreno|ya compre|escritura|postventa/.test(t)) return "otro";
  if (/visit|ir a ver|conocer|agend|recorr/.test(t)) return "visita";
  if (/lomas/.test(t)) return "lomas";
  if (/arena/.test(t)) return "arena";
  if (/info|precio|valor|cuanto|cuota|credit|financ|pie|ubicac|donde|interes|disponib|\?/.test(t)) return proyectoDePublicacion(publicacion);
  // "quiero un terreno" es un pedido; "no quiero terreno", "vendo terreno" o "qué lindo terreno", no.
  if (soloPideTerreno(texto) || (/\b(quiero|quisiera|busco|necesito|comprar)\b.*\bterrenos?\b/.test(t) && !/\b(no|vendo)\b/.test(t))) return proyectoDePublicacion(publicacion);
  return "ignorar";
}

export async function clasificar(
  texto: string,
  publicacion?: string | null,
  ctx?: { canal: string; conversationId: string }
): Promise<Categoria> {
  if (soloPideTerreno(texto)) return proyectoDePublicacion(publicacion);
  const clave = process.env.ANTHROPIC_API_KEY;
  if (!clave) return clasificarPorPalabras(texto, publicacion);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": clave, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: MODELO,
        max_tokens: 100,
        system: INSTRUCCIONES,
        tools: [HERRAMIENTA],
        tool_choice: { type: "tool", name: "clasificar" },
        messages: [
          {
            role: "user",
            content: `Publicación: ${(publicacion || "(sin texto)").slice(0, 600)}\n\nMensaje de la persona: ${texto.slice(0, 1000)}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(10000),
    });
    const d = await r.json();
    reportarUsoIA({
      agente: "atraccion",
      canal: ctx?.canal || "meta",
      conversacionId: ctx?.conversationId,
      modelo: d?.model || MODELO,
      usage: d?.usage,
    });
    const uso = d?.content?.find((c: any) => c.type === "tool_use");
    const cat = uso?.input?.categoria as Categoria | undefined;
    if (cat && ["lomas", "arena", "general", "visita", "otro", "ignorar"].includes(cat)) return cat;
    console.error("[auto] Respuesta rara de la IA:", JSON.stringify(d).slice(0, 300));
  } catch (error) {
    console.error("[auto] La IA no respondió, uso palabras clave:", error);
  }
  return clasificarPorPalabras(texto, publicacion);
}

/* ── Plantillas ────────────────────────────────────────────────────── */

export const PUBLICAS = [
  "¡Hola! Te mandamos la info por mensaje privado 📩",
  "¡Gracias por comentar! Revisa tus mensajes, ahí te dejamos todo 😊",
  "¡Hola! Te escribimos por interno con toda la información 📩",
];

/* Enlace corto: aliminspa.cl/b/<destino><red><vía><categoría><8 primeros del id>,
 * p. ej. aliminspa.cl/b/liclf8f75795. El sitio (src/app/b/[codigo]) lo expande
 * a la página con los utm completos y r=<id>, así que la medición no cambia y
 * el mensaje no lleva una URL de tres líneas. */
const DESTINO: Record<string, string> = {
  "/brochure/lomas-del-mar": "l",
  "/brochure/arena-y-sol": "a",
  "/agendar-visita": "v",
};
const CATEGORIA_CORTA: Record<Categoria, string> = {
  lomas: "l", arena: "a", general: "g", visita: "v", otro: "o", ignorar: "x",
};

function enlace(ruta: string, plataforma: string, via: Via, categoria: Categoria, conversationId: string) {
  const codigo =
    DESTINO[ruta] +
    (plataforma === "instagram" ? "i" : "f") +
    (via === "comentario" ? "c" : "d") +
    CATEGORIA_CORTA[categoria] +
    conversationId.replace(/-/g, "").slice(0, 8);
  // Con https: Instagram no siempre convierte en enlace un dominio pelado.
  return `${SITIO}/b/${codigo}`;
}

function saludo(nombre?: string | null) {
  const n = (nombre || "").trim().split(/\s+/)[0];
  // En Instagram solo viene el usuario (@algo): no se usa como nombre.
  return n && !/[_.\d@]/.test(n) && n.length <= 20 ? `¡Hola ${n}! 👋` : "¡Hola! 👋";
}

export interface Plantilla {
  texto: string;
  /** Portada del brochure para mandar como imagen antes del texto (solo DM). */
  imagen: string | null;
  publica: string;
  /** Botones de respuesta (solo con Ali, que es quien los responde). Al tocarlos llega su título como mensaje. */
  botones?: string[];
  /** Enlaces que van como botón, no como URL en el texto (Patricio, 29-11-2026). */
  enlaces?: { titulo: string; url: string }[];
}

/**
 * Con Ali, quien comenta recibe primero una pregunta con un botón "Sí,
 * envíamela", sin enlaces (Patricio y Nicolás, 29-11-2026: el "pincha aquí"
 * con un link se veía extraño y la gente desconfía de los links). Si toca el
 * botón (o contesta que sí), Ali le manda la información y el brochure en PDF.
 * Tocar el botón cuenta como respuesta, así que abre la ventana de 24 h que
 * Meta exige para seguir escribiéndole. Se apagan con RESPUESTA_AUTO_BOTONES=false
 * (queda la misma pregunta, sin botón).
 */
const BOTON_SI = "Sí, envíamela";
const botonesActivos = () => process.env.RESPUESTA_AUTO_BOTONES !== "false";
const PREGUNTA_INFO = "¿Quieres que te enviemos la información con precios y formas de pago?";

export function plantilla(
  categoria: Categoria,
  ctx: { nombre?: string | null; plataforma: string; via: Via; conversationId: string; conAli?: boolean }
): Plantilla | null {
  const l = (ruta: string) => enlace(ruta, ctx.plataforma, ctx.via, categoria, ctx.conversationId);
  const hola = saludo(ctx.nombre);
  const publica = PUBLICAS[Math.floor(Math.random() * PUBLICAS.length)];

  if (ctx.conAli) {
    const botones = botonesActivos() ? [BOTON_SI] : undefined;
    switch (categoria) {
      case "lomas":
        return { texto: `${hola} Gracias por tu interés en Lomas del Mar 🌲\n${PREGUNTA_INFO}`, imagen: null, publica, botones };
      case "arena":
        return { texto: `${hola} Gracias por tu interés en Arena y Sol ☀️\n${PREGUNTA_INFO}`, imagen: null, publica, botones };
      case "general":
        return { texto: `${hola} Gracias por tu interés en nuestros terrenos en El Tabo 🌊\n${PREGUNTA_INFO}`, imagen: null, publica, botones };
      case "visita":
        return {
          texto: `${hola} ¡Claro que puedes venir a conocer los terrenos! 📅\nElige el día de tu visita en el botón de abajo, o escríbenos por aquí y te ayudamos a agendarla 😊`,
          imagen: null,
          publica,
          enlaces: [{ titulo: "Agendar visita", url: l("/agendar-visita") }],
        };
      default:
        return null;
    }
  }

  // Sin Ali (la conversación la sigue un asesor). Los enlaces van SIEMPRE como
  // botón, nunca pegados en el texto (Nicolás, 12-12-2026: Ismael Donoso
  // recibió "Pincha aquí… aliminspa.cl/b/…" en Messenger; en redes no se
  // mandan links, todo por botones).
  const cierre = "¿Tienes alguna duda? Escríbenos por aquí mismo y un asesor te responde 😊";
  switch (categoria) {
    case "lomas":
      return {
        texto: `${hola} Qué bueno que te interesó Lomas del Mar 🌲\nSon terrenos de 200 y 390 m² en El Tabo, cerca de la playa.\n\nToca el botón para ver toda la información 👇\n\n${cierre}`,
        imagen: `${SITIO}/brochures/lomas-del-mar/portada.jpg`,
        publica,
        enlaces: [{ titulo: "Ver información", url: l("/brochure/lomas-del-mar") }],
      };
    case "arena":
      return {
        texto: `${hola} Qué bueno que te interesó Arena y Sol ☀️\nSon terrenos de 200 m² en El Tabo, cerca de la playa.\n\nToca el botón para ver toda la información 👇\n\n${cierre}`,
        imagen: `${SITIO}/brochures/arena-y-sol/portada.jpg`,
        publica,
        enlaces: [{ titulo: "Ver información", url: l("/brochure/arena-y-sol") }],
      };
    case "general":
      return {
        texto: `${hola} Gracias por escribirnos.\nTenemos terrenos en El Tabo, cerca de la playa, en dos proyectos:\n🌲 Lomas del Mar (200 y 390 m²)\n☀️ Arena y Sol (200 m²)\n\nToca el botón del que quieras ver la información 👇\n\n${cierre}`,
        imagen: null,
        publica,
        enlaces: [
          { titulo: "Lomas del Mar", url: l("/brochure/lomas-del-mar") },
          { titulo: "Arena y Sol", url: l("/brochure/arena-y-sol") },
        ],
      };
    case "visita":
      return {
        texto: `${hola} ¡Claro que puedes venir a conocer los terrenos! 📅\nElige el día de tu visita en el botón de abajo. Si quieres ver la información antes, también está en los botones.\n\nUn asesor te escribe por aquí para coordinar 😊`,
        imagen: null,
        publica,
        enlaces: [
          { titulo: "Agendar visita", url: l("/agendar-visita") },
          { titulo: "Lomas del Mar", url: l("/brochure/lomas-del-mar") },
          { titulo: "Arena y Sol", url: l("/brochure/arena-y-sol") },
        ],
      };
    default:
      return null;
  }
}

const NOMBRE_CATEGORIA: Record<Categoria, string> = {
  lomas: "Lomas del Mar",
  arena: "Arena y Sol",
  general: "info general",
  visita: "visita",
  otro: "otro (sin plantilla)",
  ignorar: "sin pregunta",
};

/* ── Envío por Graph API ───────────────────────────────────────────── */

export async function graph(path: string, body: unknown, base = GRAPH, token = process.env.META_PAGE_ACCESS_TOKEN as string) {
  const r = await fetch(`${base}${path}?access_token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) {
    throw new Error(`Meta ${d?.error?.code}/${d?.error?.error_subcode}: ${d?.error?.message || r.status}`);
  }
  return d;
}

/**
 * Manda la plantilla con sus botones. Meta no dice qué acepta la respuesta
 * privada a un comentario, así que se prueba en orden y se baja al siguiente si
 * la rechaza:
 * - con enlaces: plantilla de botones (el enlace no se ve, es un botón);
 * - con respuestas: botones de respuesta rápida (al tocarlo llega como texto,
 *   no hace falta otra suscripción del webhook) y si no, plantilla con botón de
 *   postback (llega como messaging_postbacks, ver webhooks/meta);
 * - al final, solo texto (con los enlaces escritos, si había).
 * `forma` dice con qué salió de verdad, para la nota del asesor.
 */
export async function enviarPlantilla(
  destino: Record<string, unknown>,
  p: Pick<Plantilla, "texto" | "botones" | "enlaces">
): Promise<{ res: any; forma: "botones" | "respuestas" | "texto" }> {
  const respuestas = p.botones || [];
  const enlaces = p.enlaces || [];
  const plantillaBotones = () =>
    graph("/me/messages", {
      ...destino,
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "button",
            text: p.texto.slice(0, 640),
            buttons: [
              ...enlaces.map((e) => ({ type: "web_url", url: e.url, title: e.titulo.slice(0, 20) })),
              ...respuestas.map((title, i) => ({ type: "postback", title: title.slice(0, 20), payload: `AUTO_BOTON_${i + 1}` })),
            ].slice(0, 3),
          },
        },
      },
    });
  if (enlaces.length) {
    try {
      return { res: await plantillaBotones(), forma: "botones" };
    } catch (error) {
      console.error("[auto] Meta rechazó la plantilla con botones, va en texto:", error);
    }
  } else if (respuestas.length) {
    // Primero el botón dentro del mensaje (Nicolás, 01-12-2026: la respuesta
    // rápida "se ve horrible", queda como un chip y después como una burbuja
    // del cliente). El clic llega como messaging_postbacks (suscrito en
    // Instagram y en la página). Si Meta no acepta la plantilla en la
    // respuesta privada al comentario, se usa la respuesta rápida.
    try {
      return { res: await plantillaBotones(), forma: "botones" };
    } catch (error) {
      console.error("[auto] Meta rechazó el botón, pruebo con respuesta rápida:", error);
    }
    try {
      const res = await graph("/me/messages", {
        ...destino,
        message: {
          text: p.texto,
          quick_replies: respuestas.map((title, i) => ({ content_type: "text", title: title.slice(0, 20), payload: `AUTO_BOTON_${i + 1}` })),
        },
      });
      return { res, forma: "respuestas" };
    } catch (error) {
      console.error("[auto] Meta rechazó la respuesta rápida, va solo el texto:", error);
    }
  }
  // Sin el botón, el mensaje va igual pero sin el enlace: en redes no se pegan links
  // en el texto (Nicolás, 12-12-2026). "Toca el botón" se cambia para que no quede colgando.
  const texto = enlaces.length ? p.texto.replace(/Toca el botón[^\n]*\n?/g, "").replace(/\n{3,}/g, "\n\n").trim() : p.texto;
  return { res: await graph("/me/messages", { ...destino, message: { text: texto } }), forma: "texto" };
}

/** Lo que se guarda en la conversación: el texto y, aparte, los botones que llevaba. */
function textoGuardado(p: Pick<Plantilla, "texto" | "botones" | "enlaces">) {
  const extra = [...(p.enlaces || []).map((e) => `[Botón: ${e.titulo}] ${e.url}`), ...(p.botones || []).map((b) => `[Botón: ${b}]`)];
  return [p.texto, ...extra].join("\n");
}

/* ── Orquestación ──────────────────────────────────────────────────── */

/** ¿Ya se le respondió hace poco o ya lo atiende un asesor? */
/** PSID de cuentas de prueba (RESPUESTA_AUTO_PRUEBA, separados por coma):
 * se les responde siempre, sin el límite de una respuesta cada 7 días. */
export async function esCuentaDePrueba(conversationId: string) {
  const lista = (process.env.RESPUESTA_AUTO_PRUEBA || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!lista.length) return false;
  // Vale el PSID o el comienzo del id de la conversación (el que se ve en la
  // URL del CRM, /inbox/<id>), que es más fácil de encontrar.
  if (lista.some((x) => conversationId.startsWith(x.toLowerCase()))) return true;
  const c = await (prisma as any).conversation.findUnique({ where: { id: conversationId }, select: { psid: true } });
  return Boolean(c && lista.includes(c.psid));
}

async function yaAtendida(conversationId: string) {
  if (await esCuentaDePrueba(conversationId)) return false;
  const desde = new Date(Date.now() - DIAS_ENTRE_RESPUESTAS * 24 * 60 * 60 * 1000);
  const previo = await (prisma as any).message.findFirst({
    where: {
      conversationId,
      OR: [
        { senderType: "advisor", createdAt: { gte: desde } },
        { senderType: ALI_SENDER, sourceType: AUTO_SOURCE, createdAt: { gte: desde } },
      ],
    },
    select: { id: true },
  });
  return Boolean(previo);
}

export async function guardar(conversationId: string, text: string, sourceId?: string | null, sourceType = AUTO_SOURCE) {
  await (prisma as any).message.create({
    data: { conversationId, text, senderType: ALI_SENDER, sourceType, sourceId: sourceId || null },
  });
  await (prisma as any).conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
}

/** Nota interna para el asesor (no se le manda al cliente). */
export async function anotar(conversationId: string, text: string) {
  await guardar(conversationId, text, null, EVENTO_SOURCE);
}

export interface Entrada {
  conversationId: string;
  plataforma: "instagram" | "facebook";
  via: Via;
  texto: string;
  nombre?: string | null;
  /** Texto de la publicación, para entender a qué proyecto se refiere. */
  publicacion?: string | null;
  /** Solo comentarios. */
  commentId?: string;
}

/**
 * Clasifica y responde. Nunca lanza: si algo falla queda en el log y la
 * conversación sigue en la bandeja como siempre.
 */
export interface OpcionesRespuesta {
  /** Ali sigue la conversación después (aliRedes.ts): cambia el cierre del mensaje. */
  conAli?: boolean;
  /** Texto para la respuesta pública bajo el comentario (con Ali: los precios reales). */
  textoPublico?: string | null;
}

export interface ResultadoRespuesta {
  categoria: Categoria | null;
  enviado: boolean;
}

export async function responderAutomatico(e: Entrada, opciones: OpcionesRespuesta = {}): Promise<ResultadoRespuesta> {
  const nada: ResultadoRespuesta = { categoria: null, enviado: false };
  // Cada salida deja su línea: sin ellas no se sabe por qué no respondió.
  if (!respuestaAutoActiva()) {
    console.log(
      `[auto] Apagada: META_PAGE_ACCESS_TOKEN ${process.env.META_PAGE_ACCESS_TOKEN ? "ok" : "FALTA"}, ` +
        `RESPUESTA_AUTO_ACTIVA=${JSON.stringify(process.env.RESPUESTA_AUTO_ACTIVA ?? null)}`,
    );
    return nada;
  }
  if (!e.texto.trim()) {
    console.log(`[auto] ${e.plataforma}/${e.via}: sin texto, no respondo.`);
    return nada;
  }
  console.log(`[auto] Recibido ${e.plataforma}/${e.via} en ${e.conversationId}`);
  // Para la Oficina IA: Ali - Interacción se ve trabajando (solo canal y acción).
  const red = e.plataforma === "instagram" ? "Instagram" : "Facebook";
  const que = e.via === "comentario" ? "un comentario" : "un mensaje";
  try {
    // Ya se le respondió en los últimos 7 días. Un DM no se repite; un
    // comentario nuevo sí se responde, sin repetir el brochure (más abajo).
    const repetido = await yaAtendida(e.conversationId);
    if (repetido && (e.via !== "comentario" || !e.commentId)) {
      console.log(`[auto] ${e.conversationId}: ya tuvo respuesta de asesor o automática en ${DIAS_ENTRE_RESPUESTAS} días, no respondo.`);
      return nada;
    }

    oficinaTrabaja("ali", `Leyendo ${que} de ${red}`);
    const categoria = await clasificar(e.texto, e.publicacion, { canal: e.plataforma, conversationId: e.conversationId });
    console.log(`[auto] ${e.plataforma}/${e.via} → ${categoria}: ${e.texto.slice(0, 80)}`);
    if (categoria === "ignorar") {
      oficinaDice("ali", `Leí ${que} de ${red}: no necesita respuesta`);
      return { categoria, enviado: false };
    }

    const p = plantilla(categoria, {
      nombre: e.nombre,
      plataforma: e.plataforma,
      via: e.via,
      conversationId: e.conversationId,
      conAli: opciones.conAli,
    });
    if (!p && e.via === "comentario") {
      // Comentarios delicados (desconfianza, "estafa", reclamo, insulto): no se
      // responden ni en público ni por privado, y NO se avisa a los asesores
      // (Nicolás, 16-11-2026: el aviso al grupo generaba desconfianza, los
      // asesores no sabían qué responder y no deben responder comentarios de
      // redes). Queda solo una nota en la conversación, que no entra a la bandeja.
      await anotar(e.conversationId, `Comentario delicado en ${red}: no se respondió ni se avisó a los asesores (decisión del 16-11-2026).`);
      oficinaDice("ali", `Leí ${que} de ${red}: lo dejo sin responder`);
      return { categoria, enviado: false };
    }
    if (!p) {
      // Antes era solo una nota que nadie veía: ahora entra a la bandeja y avisa
      // al asesor (revisión Elephant Goldfish, 15-11-2026).
      await pedirUnaPersona(
        e.conversationId,
        opciones.conAli
          ? "Mensaje delicado (reclamo, desconfianza, insulto o postventa). No se respondió: falta el protocolo de respuesta, lo revisa una persona."
          : `Respuesta automática: no se envió nada (${NOMBRE_CATEGORIA[categoria]}). Lo atiende un asesor.`,
        `${que === "un comentario" ? "Comentario" : "Mensaje"} en ${red} que tiene que ver una persona (${NOMBRE_CATEGORIA[categoria]})`
      );
      oficinaDice("ali", `Dejé ${que} de ${red} para una persona`);
      return { categoria, enviado: false };
    }

    if (repetido && e.commentId) return await responderComentarioRepetido(e, categoria, red);

    let conversationId = e.conversationId;
    // Con qué salió el mensaje: sirve para comparar cuántos responden con y sin botones.
    let forma: "botones" | "respuestas" | "texto" = "texto";

    if (e.via === "comentario" && e.commentId) {
      // 1. Mensaje privado. Meta devuelve el PSID/IGSID con que se abre el
      //    chat; en Facebook puede no ser el mismo id del comentario.
      const envio = await enviarPlantilla({ recipient: { comment_id: e.commentId } }, p);
      const privado = envio.res;
      forma = envio.forma;
      recordar(privado.message_id);
      conversationId = await unirConChat(e.conversationId, privado.recipient_id);
      await guardar(conversationId, textoGuardado(p), privado.message_id);

      // 2. Respuesta pública bajo el comentario.
      await responderEnPublico(e.commentId, e.plataforma, conversationId, opciones.textoPublico || p.publica);
    } else {
      // DM: la ventana de 24 h está abierta porque la persona acaba de escribir.
      const psid = await psidDe(conversationId);
      if (!psid) {
        oficinaDice("ali", `No pude responder ${que} de ${red}`);
        return { categoria, enviado: false };
      }
      if (p.imagen) {
        try {
          const img = await graph("/me/messages", {
            recipient: { id: psid },
            messaging_type: "RESPONSE",
            message: { attachment: { type: "image", payload: { url: p.imagen, is_reusable: true } } },
          });
          recordar(img.message_id);
        } catch (error) {
          console.error("[auto] No se pudo mandar la portada:", error);
        }
      }
      const envio = await enviarPlantilla({ recipient: { id: psid }, messaging_type: "RESPONSE" }, p);
      const msg = envio.res;
      forma = envio.forma;
      recordar(msg.message_id);
      await guardar(conversationId, p.imagen ? `[Portada del brochure]\n\n${textoGuardado(p)}` : textoGuardado(p), msg.message_id);
    }

    const conBotones =
      p.botones?.length || p.enlaces?.length
        ? forma === "botones"
          ? " (con botón)"
          : forma === "respuestas"
            ? " (con respuesta rápida)"
            : " (sin botones: Meta los rechazó)"
        : "";
    await anotar(conversationId, `Respuesta automática enviada: ${NOMBRE_CATEGORIA[categoria]}${conBotones}.`);
    oficinaDice("ali", `Respondí ${que} de ${red}`);
    return { categoria, enviado: true };
  } catch (error) {
    console.error("[auto] Error en la respuesta automática:", error);
    oficinaDice("ali", `No pude responder ${que} de ${red}`);
    return nada;
  }
}

/**
 * Respuesta pública bajo un comentario. En Instagram se prueba primero el token
 * de inicio de sesión de Instagram (IGAA…) y después el de la página; si
 * ninguno puede, el error de Meta queda como nota en la conversación para verlo
 * sin abrir los logs. Nunca lanza.
 */
/**
 * Alguien que ya recibió el mensaje automático (o habló con un asesor) en los
 * últimos 7 días vuelve a comentar (Luis Pardo, 18-11-2026: comentó en 4
 * publicaciones y la página no le contestó, porque no vio el privado). Ahora:
 * - En público, siempre: que revise sus mensajes. Ningún comentario queda sin respuesta a la vista.
 * - Por privado, un recordatorio corto sin repetir el brochure, como máximo
 *   una vez cada 24 h por persona (el que comenta 10 veces no recibe 10 mensajes).
 */
async function responderComentarioRepetido(e: Entrada, categoria: Categoria, red: string): Promise<ResultadoRespuesta> {
  const n = (e.nombre || "").trim().split(/\s+/)[0];
  const nombre = n && !/[_.\d@]/.test(n) && n.length <= 20 ? ` ${n}` : "";
  const hace24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const reciente = await (prisma as any).message.findFirst({
    where: { conversationId: e.conversationId, senderType: ALI_SENDER, sourceType: AUTO_SOURCE, createdAt: { gte: hace24h } },
    select: { id: true },
  });

  let conversationId = e.conversationId;
  if (!reciente) {
    const texto = `Hola${nombre} 👋 Te dejé la información por aquí, en este chat 👆\n\n¿Qué te gustaría saber? 😊`;
    const privado = await graph("/me/messages", { recipient: { comment_id: e.commentId }, message: { text: texto } });
    recordar(privado.message_id);
    conversationId = await unirConChat(e.conversationId, privado.recipient_id);
    await guardar(conversationId, texto, privado.message_id);
  }
  await responderEnPublico(
    e.commentId as string,
    e.plataforma,
    conversationId,
    `¡Hola${nombre}! Te escribimos por interno 📩 Revisa tus mensajes, ahí está toda la información.`
  );
  await anotar(
    conversationId,
    reciente
      ? "Volvió a comentar: solo respuesta pública (ya se le escribió por privado en las últimas 24 h)."
      : "Volvió a comentar: respuesta pública y recordatorio por privado (sin repetir el brochure)."
  );
  console.log(`[auto] ${e.conversationId}: comentario repetido (${categoria}), ${reciente ? "solo público" : "público + recordatorio privado"}.`);
  oficinaDice("ali", `Respondí un comentario repetido de ${red}`);
  return { categoria, enviado: true };
}

export async function responderEnPublico(
  commentId: string,
  plataforma: "instagram" | "facebook",
  conversationId: string,
  texto = PUBLICAS[Math.floor(Math.random() * PUBLICAS.length)]
) {
  const tokenIg = plataforma === "instagram" ? await tokenInstagram() : null;
  const intentos: Array<() => Promise<any>> =
    plataforma === "instagram"
      ? [
          ...(tokenIg
            ? [() => graph(`/${commentId}/replies`, { message: texto }, "https://graph.instagram.com/v21.0", tokenIg)]
            : []),
          () => graph(`/${commentId}/replies`, { message: texto }),
        ]
      : [() => graph(`/${commentId}/comments`, { message: texto })];
  const errores: string[] = [];
  for (const intento of intentos) {
    try {
      const pub = await intento();
      recordar(pub.id);
      await guardar(conversationId, `(Respuesta pública al comentario) ${texto}`, pub.id);
      return true;
    } catch (error) {
      errores.push(error instanceof Error ? error.message : String(error));
    }
  }
  console.error("[auto] No se pudo responder en público:", errores.join(" | "));
  await anotar(conversationId, `No se pudo responder en público el comentario: ${errores.join(" | ")}`.slice(0, 500)).catch(() => {});
  return false;
}

export async function psidDe(conversationId: string): Promise<string | null> {
  const c = await (prisma as any).conversation.findUnique({ where: { id: conversationId }, select: { psid: true } });
  return c?.psid || null;
}

/**
 * Si el mensaje privado se abrió con un id distinto al del comentario, se
 * junta todo en una sola conversación para que el asesor vea el comentario y
 * el chat juntos y su respuesta vaya por DM.
 */
export async function unirConChat(conversationId: string, recipientId?: string | null): Promise<string> {
  if (!recipientId) return conversationId;
  const actual = await (prisma as any).conversation.findUnique({ where: { id: conversationId } });
  if (!actual || actual.psid === recipientId) return conversationId;

  const otra = await (prisma as any).conversation.findUnique({ where: { psid: recipientId } });
  if (!otra) {
    await (prisma as any).conversation.update({ where: { id: conversationId }, data: { psid: recipientId } });
    return conversationId;
  }
  // Ya había un chat con esa persona: el comentario se pasa a ese chat.
  await (prisma as any).message.updateMany({ where: { conversationId }, data: { conversationId: otra.id } });
  if (!otra.leadId && actual.leadId) {
    await (prisma as any).conversation.update({ where: { id: otra.id }, data: { leadId: actual.leadId } });
  }
  await (prisma as any).conversation.delete({ where: { id: conversationId } }).catch(() => {});
  return otra.id;
}

/** aliminspa.cl avisa que la persona abrió un brochure. */
export async function registrarBrochureAbierto(conversationId: string, brochure: string) {
  const nombre = brochure === "arena-y-sol" ? "Arena y Sol" : "Lomas del Mar";
  const texto = `📄 Abrió el brochure de ${nombre}.`;
  // Una nota por brochure cada 6 horas: recargar la página no suma.
  const reciente = await (prisma as any).message.findFirst({
    where: { conversationId, sourceType: EVENTO_SOURCE, text: texto, createdAt: { gte: new Date(Date.now() - 6 * 3600 * 1000) } },
    select: { id: true },
  });
  if (reciente) return false;
  await anotar(conversationId, texto);
  return true;
}
