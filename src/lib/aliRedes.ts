import prisma from "./prisma";
import { BARBARA_ID, MARCELA_ID, ORLANDO_ID, getNextAdvisorId, getAsesorVisitasYPuntaje } from "./assignment";
import { asesorDeProximaVisita, duenoConVisita, proximaVisita } from "./asesorVisita";
import { createNotification } from "./notifications";
import { ALI_SENDER, DUENO_MIENTRAS_ALI, FUENTES_IA, HANDOFF_SOURCE, NOTA_PERSONA, avisarDerivacion, esFallaDeAli, pedirUnaPersona } from "./ali";
import { ASESORES_ANUNCIABLES, enviarAlGrupo } from "./avisosWhatsappLeads";
import { memoriaDelLead } from "./memoriaLead";
import { agenteParaLead } from "./agenteIA";
import { conRezagadosAlFinal } from "./rezagados";
import { oficinaDice } from "./oficina";
import { carpetaDeGuia, documentoParaCliente } from "./carpetasDrive";
import { aliWhatsappActiva, enviarArchivoWhatsapp, enviarBotonWhatsapp, enviarTextoWhatsapp, marcarLeidoWhatsapp, numeroDePsid, waIdDePsid } from "./whatsapp";
import { MAX_MENSAJES_TIKTOK, VENTANA_TIKTOK_MS, aliTiktokActiva, enviarTextoTiktok, escribiendoTiktok } from "./tiktok";
import { burbujaConBotonAsesor, enlaceWhatsappAsesor, type BotonWhatsapp } from "./whatsappAsesor";
import { aliPausada, asegurarTablaPausas, pausarSiCorresponde, usaPausaHastaReactivar } from "./pausaAli";
import {
  AUTO_SOURCE,
  EVENTO_SOURCE,
  anotar,
  enviarPlantilla,
  esCuentaDePrueba,
  graph,
  guardar,
  recordar,
  respuestaAutoActiva,
  responderAutomatico,
  responderEnPublico,
  unirConChat,
  type Entrada,
} from "./respuestaAutomatica";

/* ── Enlaces como botón (Patricio y Nicolás, 29-11-2026) ─────────────────
 * Un enlace suelto en el chat se ve sospechoso: en Instagram y Facebook cada
 * enlace que escribe Ali sale como botón bajo su texto. Misma lógica que
 * src/lib/ali/enlaces.ts del sitio (chat web y /probar-ali). */
const NOMBRE_ASESOR_WA: Record<string, string> = { marcela: "Marcela", orlando: "Orlando", barbara: "Bárbara" };

export function tituloDeEnlace(url: string): string {
  const u = url.toLowerCase();
  // Botón de WhatsApp del asesor (whatsappAsesor.ts): aliminspa.cl/wa/marcela?…
  const wa = u.match(/\/wa\/(marcela|orlando|barbara)\b/);
  if (wa) return `WhatsApp con ${NOMBRE_ASESOR_WA[wa[1]]}`;
  if (/google\.[a-z.]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps/.test(u)) return "Ver en Google Maps";
  if (/\/agendar-visita/.test(u)) return "Agendar visita";
  if (/\/pagar\//.test(u)) return "Pagar reserva";
  if (/\/reservar/.test(u)) return "Reservar terreno";
  if (/\/verano\//.test(u)) return "Ver la promoción";
  if (/libertad-y-alegria/.test(u)) return "Ver el proyecto";
  if (/\/brochure|\/b\//.test(u)) return "Ver la guía";
  if (/\/documentos\//.test(u)) return "Abrir documento";
  if (/drive\.google\.com\/drive\/folders/.test(u)) return "Ver fotos y videos";
  return "Abrir enlace";
}

export function separarEnlaces(texto: string): { texto: string; enlaces: { titulo: string; url: string }[] } {
  const enlaces: { titulo: string; url: string }[] = [];
  const limpio = texto
    .replace(/https?:\/\/[^\s<>"]+/g, (crudo) => {
      const url = crudo.replace(/[.,;:!?)\]]+$/, "");
      if (!enlaces.some((e) => e.url === url) && enlaces.length < 3) enlaces.push({ titulo: tituloDeEnlace(url), url });
      return crudo.slice(url.length);
    })
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const mapas = enlaces.filter((e) => e.titulo === "Ver en Google Maps");
  if (mapas.length > 1) {
    for (const e of mapas) {
      if (/lomas|-33.46/i.test(e.url)) e.titulo = "Mapa Lomas del Mar";
      else if (/arena|-33.43/i.test(e.url)) e.titulo = "Mapa Arena y Sol";
      else if (/libertad|-33.45/i.test(e.url)) e.titulo = "Mapa Libertad";
    }
  }
  return { texto: limpio, enlaces };
}

/**
 * Manda una burbuja de Ali por WhatsApp: los enlaces van como botón, nunca como
 * texto (Nicolás, 15-12-2026). WhatsApp acepta un botón por mensaje: el primer
 * enlace va con el texto y, si hubiera más, cada uno en su propio mensaje. Si
 * WhatsApp rechaza el botón, cae al texto con el enlace para no perder la respuesta.
 */
async function enviarBurbujaWhatsapp(waId: string, texto: string, desde: string | null): Promise<string | null> {
  const { texto: limpio, enlaces } = separarEnlaces(texto);
  if (!enlaces.length || !limpio) return enviarTextoWhatsapp(waId, texto, desde);
  try {
    const id = await enviarBotonWhatsapp(waId, limpio, enlaces[0], desde);
    for (const e of enlaces.slice(1)) await enviarBotonWhatsapp(waId, e.titulo, e, desde);
    return id;
  } catch (err) {
    console.error("[aliRedes] WhatsApp no aceptó el botón, va como texto:", err);
    return enviarTextoWhatsapp(waId, texto, desde);
  }
}

/** Manda una burbuja de Ali por Messenger/Instagram: si trae enlaces, como botón. */
export async function enviarBurbujaMeta(psid: string, texto: string, tipo: "RESPONSE" | "UPDATE" = "RESPONSE") {
  const { texto: limpio, enlaces } = separarEnlaces(texto);
  if (enlaces.length && limpio) {
    const { res } = await enviarPlantilla({ recipient: { id: psid }, messaging_type: tipo }, { texto: limpio, enlaces });
    return res;
  }
  return graph("/me/messages", { recipient: { id: psid }, messaging_type: tipo, message: { text: texto.slice(0, 1900) } });
}

/**
 * Ali conversando en Instagram y Facebook (decisión de Nicolás, 11-11-2026).
 *
 * El cerebro de Ali vive en el sitio (aliminspa.cl/api/ali/redes): ficha,
 * precios, herramientas y agenda. Acá vive lo que le toca al CRM: decidir si
 * Ali responde, armar la conversación, mandar lo que Ali escribe por la Graph
 * API, guardarlo, y crear o completar el lead con los datos que la persona da.
 *
 * Encendido con ALI_REDES_ACTIVA:
 *   - sin definir o "false": sigue la plantilla de respuestaAutomatica.ts.
 *   - "prueba": Ali solo con las cuentas de RESPUESTA_AUTO_PRUEBA; el resto, plantilla.
 *   - "true": Ali con todos.
 * RESPUESTA_AUTO_ACTIVA=false sigue apagando todo, plantilla y Ali.
 *
 * Cuándo responde Ali: el último mensaje es del cliente, dentro de las 24 h
 * que permite Meta, y no hay un asesor atendiendo. Si un asesor escribió en la
 * conversación, Ali solo retoma cuando el cliente lleva 2 h esperando sin
 * respuesta (retomarPendientes, cada 10 minutos).
 */

const ESPERA_RAFAGA_MS = 4000;
const PAUSA_ENTRE_BURBUJAS_MS = 1500;
const VENTANA_META_MS = 24 * 60 * 60 * 1000;
const ESPERA_ASESOR_MS = 2 * 60 * 60 * 1000;
const DIAS_ENTRE_COMENTARIOS = 7;
const TIMEOUT_SITIO_MS = 60_000;
/**
 * Reintentos (revisión Elephant Goldfish, 15-11-2026): si Ali no logra
 * responder un mensaje (el sitio falla, se reinicia el CRM, error de Meta o
 * respuesta vacía), queda una nota de falla y recuperarSinRespuesta lo vuelve
 * a intentar. Después de MAX_INTENTOS se le pasa a una persona con aviso.
 */
const MAX_INTENTOS = 2;
const FALLA = "Ali no pudo responder este mensaje";

// DUENO_MIENTRAS_ALI y FUENTES_IA viven en lib/ali.ts porque la bandeja del
// CRM también los usa (filtroBandeja); se reexportan para no romper imports.
export { DUENO_MIENTRAS_ALI };
/** Lead score (public.lead_score, lo calcula el CRM web) desde el que el lead pasa a un asesor. */
export const PUNTAJE_PARA_ASESOR = 28;

export type ModoAliRedes = "apagada" | "prueba" | "todos";

export function modoAliRedes(): ModoAliRedes {
  const v = (process.env.ALI_REDES_ACTIVA || "").trim().toLowerCase();
  if (v === "true" || v === "todos") return "todos";
  if (v === "prueba") return "prueba";
  return "apagada";
}

/** Canales donde conversa Ali fuera del sitio. WhatsApp desde el 15-11-2026 (lib/whatsapp.ts), TikTok desde el 08-12-2026 (lib/tiktok.ts). */
export type Plataforma = "instagram" | "facebook" | "whatsapp" | "tiktok";

/** Un mensaje o comentario del cliente que llegó por el webhook de Meta. */
export interface AvisoMeta extends Omit<Entrada, "plataforma"> {
  plataforma: Plataforma;
  /** Es el primer mensaje de una conversación nueva. */
  nueva: boolean;
  /** Tenía texto escrito (no solo un adjunto). La plantilla vieja solo responde texto. */
  conTexto: boolean;
}

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RED: Record<Plataforma | "correo", string> = { instagram: "Instagram", facebook: "Facebook", whatsapp: "WhatsApp", tiktok: "TikTok", correo: "Correo" };
/** Hasta cuándo se le puede responder: 24 h en Meta, 48 h en TikTok. */
const ventanaDe = (p: string) => (p === "tiktok" ? VENTANA_TIKTOK_MS : VENTANA_META_MS);
/** IG y FB: los canales con modo "prueba" (ALI_REDES_ACTIVA) y seguimientos por Meta. */
const esMeta = (p: string) => p === "instagram" || p === "facebook";

/* ── Entrada desde el webhook ─────────────────────────────────────────── */

/**
 * Decide quién responde un mensaje de IG/FB: Ali o la plantilla de siempre.
 * Nunca lanza: corre después de devolverle el 200 a Meta.
 */
export async function atenderMeta(a: AvisoMeta) {
  try {
    const modo = modoAliRedes();
    const usaAli =
      respuestaAutoActiva() &&
      Boolean(process.env.IA_SECRET) &&
      (modo === "todos" || (modo === "prueba" && (await esCuentaDePrueba(a.conversationId))));

    if (!usaAli) {
      // Lo de siempre: plantilla al comentario o al primer DM con texto.
      if (a.conTexto && (a.via === "comentario" || a.nueva)) await responderAutomatico(a as Entrada);
      return;
    }

    // Comentario: el brochure con "pincha aquí" por privado y los precios reales
    // en público. Quien comenta no inició una conversación: por eso va el
    // enlace. Si después escribe, conversa con Ali (Nicolás, 12-11-2026).
    if (a.via === "comentario") {
      const publica = await preciosPublicos(`${a.publicacion || ""} ${a.texto}`);
      await responderAutomatico(a as Entrada, { conAli: true, textoPublico: publica });
      return;
    }
    // Inbox: la persona vino a conversar. Ali saluda, pregunta el nombre y da
    // la información ella misma, sin enlaces.
    programar(a);
  } catch (error) {
    console.error("[ali-redes] Error atendiendo el aviso de Meta:", error);
  }
}

/* ── Primer contacto ──────────────────────────────────────────────────── */

/*
 * Comentarios delicados (reclamo, "estafa", insulto, postventa: categoría
 * "otro"): responderAutomatico no manda nada y deja una nota para una persona.
 * Nicolás pidió armar ese protocolo más adelante (11-11-2026); cuando exista,
 * se implementa ahí.
 */

/** Precios reales para la respuesta pública, desde el sitio (misma lista que las tarjetas). */
async function preciosPublicos(texto: string): Promise<string | null> {
  try {
    const base = (process.env.ALI_SITIO_URL || "https://aliminspa.cl").replace(/\/+$/, "");
    const res = await fetch(`${base}/api/ali/precios?texto=${encodeURIComponent(texto.slice(0, 1500))}`, {
      headers: { "x-ia-secret": process.env.IA_SECRET as string },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`el sitio respondió ${res.status}`);
    const d = (await res.json()) as { publica?: string };
    return typeof d.publica === "string" && d.publica.trim() ? d.publica.trim().slice(0, 1500) : null;
  } catch (error) {
    // Sin precios sale la frase de siempre ("te escribimos por interno").
    console.error("[ali-redes] No se pudieron traer los precios para la respuesta pública:", error);
    return null;
  }
}

/* ── Turnos por conversación ──────────────────────────────────────────── */

interface Turno {
  temporizador: ReturnType<typeof setTimeout> | null;
  corriendo: boolean;
  pendiente: boolean;
  aviso: AvisoMeta;
}

const turnos = new Map<string, Turno>();

/**
 * Hasta qué mensaje del cliente respondió Ali en cada chat (rezagados.ts). Lo
 * que llegó después sigue pendiente aunque el último mensaje sea de Ali. Vive
 * en memoria: solo importa durante los segundos en que manda su respuesta.
 */
const respondidoHasta = new Map<string, Date>();
/** Intentos fallidos de responder algo rezagado: recuperarSinRespuesta no los ve, porque después hay mensajes de Ali. */
const fallasRezagados = new Map<string, number>();
const REINTENTO_REZAGADO_MS = 60 * 1000;

function anotarRespondido(conversationId: string, hasta: Date) {
  const limite = Date.now() - VENTANA_META_MS;
  respondidoHasta.forEach((fecha, id) => {
    if (fecha.getTime() < limite) respondidoHasta.delete(id);
  });
  respondidoHasta.set(conversationId, hasta);
  fallasRezagados.delete(conversationId);
}

/** Espera unos segundos por si la persona manda varios mensajes seguidos. */
function programar(a: AvisoMeta) {
  let t = turnos.get(a.conversationId);
  if (!t) {
    t = { temporizador: null, corriendo: false, pendiente: false, aviso: a };
    turnos.set(a.conversationId, t);
  } else if (a.via === "comentario" || t.aviso.via !== "comentario") {
    // Un comentario manda: su primera respuesta tiene que ir como mensaje privado al comentario.
    t.aviso = a;
  }
  if (t.corriendo) {
    t.pendiente = true;
    return;
  }
  if (t.temporizador) clearTimeout(t.temporizador);
  const turno = t;
  turno.temporizador = setTimeout(() => correr(turno), ESPERA_RAFAGA_MS);
}

async function correr(t: Turno) {
  t.temporizador = null;
  t.corriendo = true;
  t.pendiente = false;
  const id = t.aviso.conversationId;
  let resultado: ResultadoTurno | undefined;
  try {
    resultado = await responder(t.aviso);
  } catch (error) {
    resultado = "falla";
    console.error(`[ali-redes] Error respondiendo ${t.aviso.conversationId}:`, error);
    await anotarFalla(t.aviso.conversationId, "error al enviar o al preparar la respuesta").catch(() => {});
  } finally {
    t.corriendo = false;
    if (t.pendiente) {
      t.pendiente = false;
      // Lo que llegó mientras respondía ya es conversación por DM.
      t.aviso = { ...t.aviso, via: "dm", commentId: undefined };
      t.temporizador = setTimeout(() => correr(t), ESPERA_RAFAGA_MS);
    } else if (resultado === "falla" && fallasRezagados.has(id)) {
      const fallas = (fallasRezagados.get(id) || 0) + 1;
      if (fallas < MAX_INTENTOS) {
        fallasRezagados.set(id, fallas);
        t.temporizador = setTimeout(() => correr(t), REINTENTO_REZAGADO_MS);
      } else {
        fallasRezagados.delete(id);
        turnos.delete(id);
        await prisma.conversation
          .findUnique({ where: { id }, select: { leadId: true } })
          .then((c) => pasarAPersona(id, c?.leadId || null))
          .catch((error) => console.error(`[ali-redes] No se pudo pasar ${id} a una persona:`, error));
      }
    } else {
      turnos.delete(id);
    }
  }
}

/* ── Respuesta ────────────────────────────────────────────────────────── */

interface RespuestaSitio {
  burbujas: string[];
  /** Ali no respondió a propósito: la persona solo volvió a agradecer o reaccionar (Marcela, 20-11-2026). */
  silencio?: boolean;
  contacto: { nombre: string | null; telefono: string | null; email: string | null; interes: string | null } | null;
  derivacion: { motivo: string; resumen: string } | null;
  /** resumen: lo que Ali le deja al asesor que acompaña la visita (sin teléfono ni correo). */
  visita: { proyecto: string; fecha: string; hora: string; resumen?: string | null } | null;
  /** La visita que la persona le pidió cancelar a Ali (el lead se actualiza en syncLeads.ts). */
  visitaCancelada?: { proyecto: string; fecha: string; hora: string; motivo: string | null } | null;
  /** Texto para responder en público bajo el comentario (sin precios). */
  publica: string | null;
  /** Planos, brochures y ebooks que Ali eligió mandar después de sus mensajes. */
  documentos: DocumentoAli[];
  /** Burbuja donde Ali ofrece un asesor: lleva el botón de WhatsApp del asesor (whatsappAsesor.ts). */
  ofertaAsesor: number | null;
}

type DocumentoAli = { nombre: string; tipo: "pdf" | "imagen"; url: string };

/** Solo archivos del propio sitio (/documentos/…): el CRM nunca manda una URL de afuera. */
function documentosValidos(lista: unknown, base: string): DocumentoAli[] {
  if (!Array.isArray(lista)) return [];
  const sitios = [base, "https://aliminspa.cl"].map((s) => `${s.replace(/\/+$/, "")}/documentos/`);
  return lista
    .filter(
      (d): d is DocumentoAli =>
        Boolean(d) &&
        typeof d.nombre === "string" &&
        (d.tipo === "pdf" || d.tipo === "imagen") &&
        typeof d.url === "string" &&
        sitios.some((s) => d.url.startsWith(s))
    )
    .slice(0, 3)
    .map((d) => ({ nombre: d.nombre.slice(0, 80), tipo: d.tipo, url: d.url }));
}

/**
 * Manda los documentos uno por uno después de los mensajes y los guarda como
 * "📎 <nombre>" (las imágenes con su URL, para verlas en la bandeja). Un
 * archivo que falla no corta los demás ni la respuesta.
 */
async function enviarDocumentos(
  conversationId: string,
  documentos: DocumentoAli[],
  enviar: (d: DocumentoAli) => Promise<string | null>
) {
  for (const d of documentos) {
    try {
      await dormir(PAUSA_ENTRE_BURBUJAS_MS);
      const id = await enviar(d);
      await (prisma as any).message.create({
        data: {
          conversationId,
          text: `📎 ${d.nombre}${d.tipo === "pdf" ? " (PDF)" : ""}`,
          senderType: ALI_SENDER,
          sourceType: "DIRECT",
          sourceId: id || null,
          mediaUrl: d.tipo === "imagen" ? d.url : null,
        },
      });
    } catch (error) {
      console.error(`[ali-redes] No se pudo mandar ${d.nombre}:`, error);
      await anotarFalla(conversationId, `no se pudo mandar ${d.nombre}`);
    }
  }
}

type MensajeBase = { text: string; senderType: string; sourceType: string; mediaUrl: string | null; createdAt: Date; postContent?: string | null };

/** Título del anuncio guardado en un mensaje directo (clic a Messenger / Instagram / WhatsApp). */
function anuncioDe(postContent?: string | null): string | null {
  if (!postContent) return null;
  try {
    return JSON.parse(postContent).text || null;
  } catch {
    return null;
  }
}

/**
 * Eco de una plantilla con botón que mandó Ali, guardado como "asesor" antes
 * del arreglo del 21-12-2026 en el webhook. No es una persona: no calla a Ali.
 */
function esEcoDePlantilla(m: { senderType: string; text: string }) {
  return m.senderType === "advisor" && m.text === "[Publicación compartida]";
}

type MensajeIA = { de: "cliente" | "ali" | "asesor"; texto: string; imagenUrl?: string | null };

/** Leads con el primer correo ya programado (uno por lead aunque Ali responda varias veces). */
const primerCorreoProgramado = new Set<string>();

/**
 * Solo la conversación actual: desde el último silencio de más de 24 h. Lo
 * anterior (un comentario de hace días ya respondido con el brochure) hacía
 * que Ali contestara preguntas viejas (prueba del 12-11-2026).
 */
function inicioDeSesion(conversacion: MensajeBase[]) {
  for (let i = conversacion.length - 1; i > 0; i--) {
    if (conversacion[i].createdAt.getTime() - conversacion[i - 1].createdAt.getTime() > VENTANA_META_MS) return i;
  }
  return 0;
}

/** Mensajes del CRM → conversación para Ali (sin notas internas ni respuestas públicas). */
/**
 * Nombre con que la persona se presentó en este chat cuando el lead que ya
 * estaba en el CRM tiene otro (Patricio y Nicolás, 14-12-2026: Jaime quedó
 * vinculado a un lead "James" por su correo y Ali le dijo James). Sale de la
 * nota que deja procesarContacto; si no hay nota, vale el de la ficha.
 */
const normalizarNombre = (n: string) => n.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const PREFIJO_NOMBRE_CHAT = "👤 En este chat se presentó como ";
function nombreParaAli(recientes: { text: string; sourceType: string | null }[], nombreFicha: string | null) {
  const nota = [...recientes].reverse().find((m) => m.sourceType === EVENTO_SOURCE && m.text.startsWith(PREFIJO_NOMBRE_CHAT));
  const delChat = nota?.text.slice(PREFIJO_NOMBRE_CHAT.length).split(";")[0].trim();
  return delChat || nombreFicha;
}

function mensajesParaAli(conversacion: MensajeBase[]): MensajeIA[] {
  return conversacion.slice(-40).flatMap((m): MensajeIA[] => {
    if (m.senderType === "meta") {
      const esImagen = /^\[imagen\]$/i.test(m.text);
      const texto = m.sourceType === "COMMENT" ? `(Comentó en la publicación) ${m.text}` : m.text;
      return [{ de: "cliente", texto, imagenUrl: esImagen && m.mediaUrl ? m.mediaUrl : null }];
    }
    if (m.senderType === ALI_SENDER) {
      if (m.text.startsWith("(Respuesta pública")) return [];
      const texto = m.text.replace(/^\[Portada del brochure\]\s*/, "");
      // El brochure del primer contacto va marcado: Ali no lo cuenta como que ya se presentó.
      // Sin el "[Botón: …]" que se guarda para el asesor: a Ali le basta el texto.
      const sinBotones = texto.replace(/\n\[Botón: [^\]]*\][^\n]*/g, "");
      return [{ de: "ali", texto: m.sourceType === AUTO_SOURCE ? `[Mensaje automático] ${sinBotones}` : texto }];
    }
    if (m.senderType === "advisor") return [{ de: "asesor", texto: m.text }];
    return [];
  });
}

/**
 * La sesión actual de un chat de IG/FB lista para Ali: la usan los
 * seguimientos y el primer correo (correoSaliente.ts), que no responden a un
 * mensaje recién llegado.
 */
export async function sesionDelChat(conversationId: string) {
  const conv = await prisma.conversation.findUnique({ where: { id: conversationId }, include: { lead: true } });
  if (!conv) return null;
  const recientes: MensajeBase[] = (
    await prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: "desc" },
      take: 60,
      select: { text: true, senderType: true, sourceType: true, mediaUrl: true, createdAt: true, postContent: true },
    })
  ).reverse();
  const conversacion = recientes.filter((m) => m.sourceType !== EVENTO_SOURCE && !esEcoDePlantilla(m));
  const inicio = inicioDeSesion(conversacion);
  const sesion = conversacion.slice(inicio);
  const anuncio = [...sesion].reverse().find((m) => m.senderType === "meta" && m.sourceType === "DIRECT" && anuncioDe(m.postContent))?.postContent ?? null;
  const memoria = await memoriaDelLead(conv.id, conversacion.slice(0, inicio)).catch(() => null);
  return { conv, recientes, conversacion, sesion, mensajes: mensajesParaAli(sesion), publicacion: anuncioDe(anuncio), memoria };
}

/** "falla": Ali tenía que responder y no pudo (correr decide si reintenta). */
type ResultadoTurno = "falla";

async function responder(a: AvisoMeta): Promise<ResultadoTurno | undefined> {
  const conv = await prisma.conversation.findUnique({
    where: { id: a.conversationId },
    include: { lead: { include: { assignedTo: { select: { name: true } } } } },
  });
  if (!conv || !(["instagram", "facebook", "whatsapp", "tiktok"] as string[]).includes(conv.platform)) return;
  const plataforma = conv.platform as Plataforma;

  const recientes: MensajeBase[] = (
    await prisma.message.findMany({
      where: { conversationId: conv.id },
      orderBy: { createdAt: "desc" },
      take: 60,
      select: { text: true, senderType: true, sourceType: true, mediaUrl: true, createdAt: true, postContent: true },
    })
  ).reverse();
  let conversacion = recientes.filter((m) => m.sourceType !== EVENTO_SOURCE && !esEcoDePlantilla(m));
  // Lo último es de Ali, pero la persona alcanzó a escribir mientras ella
  // mandaba su respuesta: eso sigue sin contestar (rezagados.ts).
  const conPendientes =
    conversacion.length && conversacion[conversacion.length - 1].senderType === ALI_SENDER
      ? conRezagadosAlFinal(conversacion, respondidoHasta.get(conv.id))
      : null;
  if (conPendientes) {
    console.log(`[ali-redes] ${conv.id}: responde lo que llegó mientras Ali escribía.`);
    conversacion = conPendientes;
    if (!fallasRezagados.has(conv.id)) fallasRezagados.set(conv.id, 0);
  } else {
    fallasRezagados.delete(conv.id);
  }
  const ultimo = conversacion[conversacion.length - 1];
  if (!ultimo || ultimo.senderType !== "meta") return;

  const ahora = Date.now();
  if (ahora - ultimo.createdAt.getTime() > ventanaDe(plataforma)) return;

  // Pausada (lib/pausaAli.ts): no responde hasta que alguien la reactive desde
  // el CRM web. Se le avisa a la persona que atiende, como cuando hay asesor.
  if (await aliPausada(conv.id)) {
    console.log(`[ali-redes] ${conv.id}: Ali está en pausa en este chat; no responde.`);
    await avisarMensajeAlAsesor(conv, plataforma, ultimo);
    return;
  }
  // En los chats con "pausa hasta reactivar" la pausa reemplaza la regla de
  // las 2 h: escribir una persona o derivar ya pausan a Ali, así que si llegó
  // hasta acá es porque alguien la reactivó y le toca responder.
  const conPausa = usaPausaHastaReactivar(conv);

  // Asesor atendiendo: lo último que salió de nuestro lado es de un asesor y
  // lo escribió hace menos de 2 h. Ahí Ali espera (retoma si el cliente pasa
  // 2 h sin respuesta). Un mensaje de asesor más viejo, o uno al que Ali ya le
  // siguió, no la calla: Ali atiende sola (Nicolás, 12-11-2026).
  const ultimoNuestro = [...conversacion].reverse().find((m) => m.senderType === "advisor" || m.senderType === ALI_SENDER);
  const asesorActivo =
    ultimoNuestro?.senderType === "advisor" && ahora - ultimoNuestro.createdAt.getTime() < ESPERA_ASESOR_MS;
  if (!conPausa && asesorActivo && ahora - ultimo.createdAt.getTime() < ESPERA_ASESOR_MS) {
    console.log(`[ali-redes] ${conv.id}: lo atiende un asesor; Ali retoma solo si pasan 2 h sin respuesta.`);
    await avisarMensajeAlAsesor(conv, plataforma, ultimo);
    return;
  }
  // Recién derivó ("te paso con un asesor"): Ali se calla 2 h aunque el
  // cliente siga escribiendo ("ok, gracias"), para que no conteste encima del
  // asesor. Si en 2 h nadie le respondió, retoma (Nicolás, 16-11-2026).
  const recienDerivada =
    !conPausa &&
    ultimoNuestro?.senderType === ALI_SENDER &&
    ultimoNuestro.sourceType === HANDOFF_SOURCE &&
    ahora - ultimoNuestro.createdAt.getTime() < ESPERA_ASESOR_MS;
  if (recienDerivada) {
    console.log(`[ali-redes] ${conv.id}: Ali derivó hace menos de 2 h; espera al asesor.`);
    await avisarMensajeAlAsesor(conv, plataforma, ultimo);
    return;
  }

  // Un comentario se responde con mensaje privado una vez por persona cada 7
  // días (como la plantilla). Si ya conversan, el comentario no abre otro chat.
  let viaComentario = a.via === "comentario" && Boolean(a.commentId);
  if (viaComentario && !(await esCuentaDePrueba(conv.id))) {
    const desde = ahora - DIAS_ENTRE_COMENTARIOS * 24 * 60 * 60 * 1000;
    const yaHablaron = conversacion.some(
      (m) => (m.senderType === ALI_SENDER || m.senderType === "advisor") && m.createdAt.getTime() >= desde
    );
    if (yaHablaron) {
      console.log(`[ali-redes] ${conv.id}: comentario de alguien con quien ya se habló esta semana, no respondo.`);
      return;
    }
  }
  if (!viaComentario && ultimo.sourceType === "COMMENT") {
    // Sin el id del comentario no se le puede escribir por privado (retomar).
    return;
  }

  const inicioSesion = inicioDeSesion(conversacion);
  const mensajes = mensajesParaAli(conversacion.slice(inicioSesion));

  const lead = conv.lead;
  const nombreLead = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ") || null;
  // El anuncio llega solo con el primer mensaje: en los siguientes se toma del
  // mensaje directo de esta sesión que lo guardó (01-12-2026).
  const anuncioSesion = viaComentario
    ? null
    : [...conversacion.slice(inicioSesion)].reverse().find((m) => m.senderType === "meta" && m.sourceType === "DIRECT" && anuncioDe(m.postContent))?.postContent ?? null;
  const publicacion = a.publicacion || anuncioDe(anuncioSesion) || null;
  // Lo anterior al corte no se pierde: va como memoria (ficha del lead, sus
  // movimientos y lo que habló antes aquí y en otros canales).
  const memoria = await memoriaDelLead(conv.id, conversacion.slice(0, inicioSesion)).catch((error) => {
    console.error(`[ali-redes] No se pudo armar la memoria de ${conv.id}:`, error);
    return null;
  });
  // Ali o Cierre según la etapa del lead (agenteIA.ts).
  const agente = await agenteParaLead(conv.leadId);

  const inicio = new Date();
  let r: RespuestaSitio;
  try {
    r = await pedirAlSitio({
      canal: plataforma,
      conversacionId: conv.id,
      via: viaComentario ? "comentario" : "dm",
      publicacion,
      // En WhatsApp el teléfono es el número desde el que escribe.
      cliente: {
        nombre: nombreParaAli(recientes, nombreLead) || (plataforma === "whatsapp" ? conv.metaName : null) || null,
        telefono: lead?.phone || (plataforma === "whatsapp" ? `+${waIdDePsid(conv.psid)}` : null),
        email: lead?.email || null,
      },
      mensajes,
      memoria,
      agente,
    });
  } catch (error) {
    console.error(`[ali-redes] El sitio no respondió para ${conv.id}:`, error);
    await anotarFalla(conv.id, "el sitio no respondió");
    return "falla";
  }

  // Los datos se guardan aunque después falle el envío.
  await procesarContacto(conv.id, plataforma, r.contacto, mensajes.filter((m) => m.de === "cliente").map((m) => m.texto));

  if (!r.burbujas.length) {
    // Silencio a propósito: no es una falla ni hay que avisar a una persona.
    if (r.silencio && !r.derivacion) {
      console.log(`[ali-redes] ${conv.id}: sin respuesta a propósito (solo agradeció o reaccionó).`);
      anotarRespondido(conv.id, ultimo.createdAt);
      return;
    }
    await anotarFalla(conv.id, "la respuesta salió vacía");
    return "falla";
  }
  if (await asesorEscribioDesde(conv.id, inicio)) return;
  // La persona escribió de nuevo mientras Ali pensaba (por ejemplo, mandó su
  // teléfono y correo justo después de elegir la hora): esta respuesta ya no
  // sirve y volvería a pedirle lo que acaba de dar (Cristian y Miguel,
  // 13-12-2026). No se manda: el turno pendiente responde con todo junto.
  // "[Publicación compartida]" sola no cuenta: llega pegada a otros mensajes.
  const llegoOtro = await prisma.message.findFirst({
    where: { conversationId: conv.id, senderType: "meta", createdAt: { gt: ultimo.createdAt }, NOT: { text: "[Publicación compartida]" } },
    select: { id: true },
  });
  if (llegoOtro) {
    console.log(`[ali-redes] ${conv.id}: llegó otro mensaje mientras Ali respondía; responde el turno siguiente.`);
    programar(a);
    return;
  }
  // La pausaron mientras Ali pensaba la respuesta.
  if (await aliPausada(conv.id)) return;
  // Desde acá salen los mensajes: lo que escriba después queda para el turno siguiente.
  anotarRespondido(conv.id, ultimo.createdAt);

  let conversationId = conv.id;
  // Botón de WhatsApp del asesor (Nicolás, 14-12-2026): solo en los DM de
  // Instagram y Facebook (un comentario va en un solo mensaje sin botones).
  let botonAsesor: BotonWhatsapp | null = null;
  const conOferta = r.ofertaAsesor;
  if ((plataforma === "instagram" || plataforma === "facebook") && !viaComentario && conOferta !== null && r.burbujas[conOferta]) {
    botonAsesor = await enlaceWhatsappAsesor({
      conversationId: conv.id,
      canal: RED[plataforma],
      motivo: r.derivacion?.motivo || "Ali no tenía un dato y le ofreció un asesor",
    });
    if (botonAsesor) r.burbujas[conOferta] = burbujaConBotonAsesor(r.burbujas[conOferta], botonAsesor);
  }
  const fuente = (i: number, total: number) => (r.derivacion && i === total - 1 ? HANDOFF_SOURCE : "DIRECT");

  if (plataforma === "tiktok") {
    // TikTok: solo texto y hasta 10 mensajes en las 48 h desde el último de la
    // persona (lib/tiktok.ts). Los documentos van como enlace escrito en un
    // mensaje aparte; si no caben todos, lo que sobra va junto en el último.
    const desdeCliente = ultimo.createdAt.getTime();
    const enviados = conversacion.filter(
      (m) => (m.senderType === ALI_SENDER || m.senderType === "advisor") && m.createdAt.getTime() > desdeCliente
    ).length;
    const enlaces = r.documentos
      .map((d) => {
        const carpeta = carpetaDeGuia(d.url);
        if (carpeta) return `📖 Guía y fotos de ${carpeta.proyecto}: ${carpeta.url}`;
        const doc = documentoParaCliente(d);
        return `📎 ${doc.nombre}: ${doc.url}`;
      })
      .filter((t, i, a) => a.indexOf(t) === i)
      .join("\n");
    let mensajes = [...r.burbujas, ...(enlaces ? [enlaces] : [])];
    const caben = Math.max(0, MAX_MENSAJES_TIKTOK - enviados);
    if (!caben) {
      await anotarFalla(conv.id, "TikTok no deja mandar más mensajes hasta que la persona vuelva a escribir");
      return;
    }
    if (mensajes.length > caben) mensajes = [...mensajes.slice(0, caben - 1), mensajes.slice(caben - 1).join("\n\n")];
    await escribiendoTiktok(conv.psid);
    for (let i = 0; i < mensajes.length; i++) {
      if (i > 0) {
        await dormir(PAUSA_ENTRE_BURBUJAS_MS);
        if (await asesorEscribioDesde(conv.id, inicio)) return;
      }
      const id = await enviarTextoTiktok(conv.psid, mensajes[i]);
      await guardar(conversationId, mensajes[i], id, fuente(i, mensajes.length));
    }
  } else if (plataforma === "whatsapp") {
    const waId = waIdDePsid(conv.psid);
    const desde = numeroDePsid(conv.psid); // Responde desde el número al que escribió el cliente.
    for (let i = 0; i < r.burbujas.length; i++) {
      if (i > 0) {
        await dormir(PAUSA_ENTRE_BURBUJAS_MS);
        if (await asesorEscribioDesde(conv.id, inicio)) return;
      }
      const id = await enviarBurbujaWhatsapp(waId, r.burbujas[i], desde);
      await guardar(conversationId, r.burbujas[i], id, fuente(i, r.burbujas.length));
    }
    await enviarDocumentos(conversationId, r.documentos, (d) => enviarArchivoWhatsapp(waId, d, desde));
  } else if (viaComentario && a.commentId) {
    // Meta permite un solo mensaje privado por comentario hasta que la persona
    // conteste: las burbujas van juntas en uno.
    // Con un solo mensaje no caben adjuntos: los documentos van como enlace.
    const enlaces = r.documentos.map(documentoParaCliente).map((d) => `📎 ${d.nombre} ${d.url}`).join("\n");
    const texto = [r.burbujas.join("\n\n"), enlaces].filter(Boolean).join("\n\n");
    const privado = await graph("/me/messages", { recipient: { comment_id: a.commentId }, message: { text: texto } });
    recordar(privado.message_id);
    conversationId = await unirConChat(conv.id, privado.recipient_id);
    await guardar(conversationId, texto, privado.message_id, fuente(0, 1));
    // En público, solo "te escribimos por interno": sin precios (Marcela, 16-11-2026).
    await responderEnPublico(a.commentId, plataforma, conversationId, r.publica || undefined);
  } else {
    // Guías de los proyectos (Nicolás, 01-12-2026): un solo mensaje con un
    // botón a la carpeta de Drive de cada proyecto (guía y fotos), antes de la
    // pregunta final de Ali. Antes llegaba un mensaje por guía, al último, y
    // quedaban bajo el "¿Tienes alguna duda?" sin que se vieran.
    const carpetas = r.documentos.map((d) => carpetaDeGuia(d.url)).filter((c): c is NonNullable<typeof c> => Boolean(c));
    const otros = r.documentos.filter((d) => !carpetaDeGuia(d.url));
    const ultima = r.burbujas.length - 1;
    const preguntaAlFinal = carpetas.length > 0 && r.burbujas.length > 1 && /\?\s*\S*\s*$/.test(r.burbujas[ultima]);
    const enviarGuias = async () => {
      if (!carpetas.length) return;
      await dormir(PAUSA_ENTRE_BURBUJAS_MS);
      const una = carpetas.length === 1;
      const texto = una ? `📖 Guía y fotos de ${carpetas[0].proyecto}` : "📖 Guías y fotos de los proyectos";
      const { res: msg } = await enviarPlantilla(
        { recipient: { id: conv.psid }, messaging_type: "RESPONSE" },
        { texto, enlaces: una ? [{ titulo: "Ver guía y fotos", url: carpetas[0].url }] : carpetas.map((c) => ({ titulo: c.proyecto, url: c.url })) }
      );
      recordar(msg.message_id);
      await (prisma as any).message.create({
        data: {
          conversationId,
          text: `${texto}\n${carpetas.map((c) => `[Botón: ${c.proyecto}] ${c.url}`).join("\n")}`,
          senderType: ALI_SENDER,
          sourceType: "DIRECT",
          sourceId: msg.message_id || null,
        },
      });
    };
    for (let i = 0; i < r.burbujas.length; i++) {
      if (i > 0) {
        await dormir(PAUSA_ENTRE_BURBUJAS_MS);
        if (await asesorEscribioDesde(conv.id, inicio)) return;
      }
      if (i === ultima && preguntaAlFinal) await enviarGuias();
      const msg = await enviarBurbujaMeta(conv.psid, r.burbujas[i]);
      recordar(msg.message_id);
      await guardar(conversationId, r.burbujas[i], msg.message_id, fuente(i, r.burbujas.length));
    }
    if (!preguntaAlFinal) await enviarGuias();
    await enviarDocumentos(conversationId, otros, async (d) => {
      // Las guías (PDF) van como botón para verlas en línea y descargarlas
      // (Patricio, 30-11-2026: un archivo de 5 MB asusta y no se abre fácil).
      if (d.tipo === "pdf") {
        // La guía de un proyecto lleva a su carpeta de Drive, con la guía y
        // las fotos (carpetasDrive.ts, Nicolás 01-12-2026).
        const carpeta = carpetaDeGuia(d.url);
        const { res: msg } = await enviarPlantilla(
          { recipient: { id: conv.psid }, messaging_type: "RESPONSE" },
          carpeta
            ? { texto: `📖 Guía y fotos de ${carpeta.proyecto}`, enlaces: [{ titulo: "Ver guía y fotos", url: carpeta.url }] }
            : { texto: `📖 ${d.nombre.replace(/^Gu[ií]a /, "Guía de ")}`, enlaces: [{ titulo: /gu[ií]a/i.test(d.nombre) ? "Ver la guía" : "Ver el documento", url: d.url }] }
        );
        recordar(msg.message_id);
        return msg.message_id as string;
      }
      try {
        const msg = await graph("/me/messages", {
          recipient: { id: conv.psid },
          messaging_type: "RESPONSE",
          message: { attachment: { type: d.tipo === "imagen" ? "image" : "file", payload: { url: d.url, is_reusable: true } } },
        });
        recordar(msg.message_id);
        return msg.message_id as string;
      } catch (error) {
        // Si Meta no acepta la imagen como adjunto, va con un botón para abrirla.
        console.error(`[ali-redes] ${d.nombre} no salió como adjunto en ${plataforma}, va como botón:`, error);
        const { res: msg } = await enviarPlantilla(
          { recipient: { id: conv.psid }, messaging_type: "RESPONSE" },
          { texto: `📎 ${d.nombre}`, enlaces: [{ titulo: "Ver imagen", url: d.url }] }
        );
        recordar(msg.message_id);
        return msg.message_id as string;
      }
    });
  }

  const leadId =
    (await prisma.conversation.findUnique({ where: { id: conversationId }, select: { leadId: true } }))?.leadId || null;
  if (r.visita) {
    const cuando = `${r.visita.proyecto} el ${r.visita.fecha} a las ${r.visita.hora}`;
    const resumen = (r.visita.resumen || "").trim().slice(0, 900) || null;
    await anotar(conversationId, `📅 Ali agendó una visita a ${cuando}.${resumen ? `\n📝 Para el asesor: ${resumen}` : ""}`);
    if (leadId) {
      // El asesor recibe todo el contexto (Nicolás, 22-11-2026): el resumen
      // queda en la ficha del lead y le llega en el aviso; el chat completo lo
      // ve en la bandeja (filtroBandeja incluye los chats con visita de Ali).
      await notaDeVisitaEnFicha(leadId, plataforma, cuando, resumen);
      // La visita la guía un asesor: pasa de inmediato.
      const pasado = await pasarAlAsesor(leadId, `agendó una visita a ${cuando}`, resumen, { visita: true });
      // El lead ya era de un asesor (no lo creó Ali): se le avisa a él.
      if (!pasado) await avisarVisitaAlAsesor(leadId, plataforma, cuando, resumen);
    }
  }
  if (r.visitaCancelada && !r.visita) {
    // El lead y el aviso al asesor los pone syncLeads.ts al ver la reserva cancelada.
    const c = r.visitaCancelada;
    await anotar(conversationId, `❌ Ali canceló la visita a ${c.proyecto} del ${c.fecha} a las ${c.hora}.${c.motivo ? `\nMotivo: ${c.motivo}` : ""}`);
  }
  if (r.derivacion) {
    // En los chats con "pausa hasta reactivar", derivar deja a Ali en pausa.
    await pausarSiCorresponde(conversationId, "Ali", "derivó a un asesor");
    const pasado = leadId ? await pasarAlAsesor(leadId, `pidió un asesor: ${r.derivacion.motivo}`, r.derivacion.resumen) : false;
    // Sin lead de Ali (todavía no da sus datos, o ya era de un asesor): aviso
    // de siempre, salvo que el botón de WhatsApp ya le haya avisado al asesor.
    if (!pasado && !botonAsesor?.avisado) await derivar(conversationId, plataforma, r.derivacion);
  }
  // Dio su correo en Instagram o Facebook: Ali le escribe por correo con la
  // información (correoSaliente.ts, Nicolás 01-12-2026), 5 minutos después
  // por si lo corrige. Si el CRM se reinicia antes, lo manda la pasada de cada
  // 10 minutos. Import dinámico: correoSaliente usa aliCorreo, que a su vez
  // importa este archivo.
  if (leadId && plataforma !== "whatsapp" && !primerCorreoProgramado.has(leadId)) {
    primerCorreoProgramado.add(leadId);
    const t = setTimeout(() => {
      primerCorreoProgramado.delete(leadId);
      import("./correoSaliente")
        .then((m) => m.primerCorreoSiCorresponde(leadId, conversationId))
        .catch((error) => console.error(`[ali-redes] No se pudo revisar el primer correo de ${leadId}:`, error));
    }, 5 * 60 * 1000 + 15_000);
    t.unref?.();
  }
}

async function pedirAlSitio(cuerpo: unknown): Promise<RespuestaSitio> {
  const base = (process.env.ALI_SITIO_URL || "https://aliminspa.cl").replace(/\/+$/, "");
  const res = await fetch(`${base}/api/ali/redes`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ia-secret": process.env.IA_SECRET as string },
    body: JSON.stringify(cuerpo),
    signal: AbortSignal.timeout(TIMEOUT_SITIO_MS),
  });
  if (!res.ok) throw new Error(`El sitio respondió ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const d = (await res.json()) as Partial<RespuestaSitio>;
  return {
    burbujas: Array.isArray(d.burbujas) ? d.burbujas.filter((b) => typeof b === "string" && b.trim()) : [],
    silencio: d.silencio === true,
    contacto: d.contacto ?? null,
    derivacion: d.derivacion ?? null,
    visita: d.visita ?? null,
    visitaCancelada: d.visitaCancelada ?? null,
    publica: typeof d.publica === "string" && d.publica.trim() ? d.publica.trim().slice(0, 1500) : null,
    documentos: documentosValidos(d.documentos, base),
    ofertaAsesor: typeof d.ofertaAsesor === "number" && Number.isInteger(d.ofertaAsesor) ? d.ofertaAsesor : null,
  };
}

/** Hasta cuánto después del mensaje del cliente se avisa (los barridos de cada 10 min traen mensajes más viejos y no deben repetir el push). */
const AVISO_MENSAJE_RECIENTE_MS = 2 * 60 * 1000;

/**
 * El cliente escribió mientras lo atiende una persona (Ali derivó o un asesor
 * respondió hace poco): push al asesor del lead, como en el chat web. Sin
 * asesor (o si el lead sigue a cargo de Ali), a la rueda. Nunca lanza.
 */
async function avisarMensajeAlAsesor(
  conv: {
    id: string;
    leadId: string | null;
    metaName: string | null;
    lead: { firstName: string | null; lastName: string | null; assignedToId: string | null } | null;
  },
  plataforma: keyof typeof RED,
  ultimo: MensajeBase
) {
  try {
    if (Date.now() - ultimo.createdAt.getTime() > AVISO_MENSAJE_RECIENTE_MS) return;
    const dueno = conv.lead?.assignedToId;
    const destinatarios = dueno && dueno !== DUENO_MIENTRAS_ALI ? [dueno] : ASESORES_ANUNCIABLES;
    const nombre = [conv.lead?.firstName, conv.lead?.lastName].filter(Boolean).join(" ") || conv.metaName || "Un cliente";
    const texto = ultimo.text.length > 120 ? `${ultimo.text.slice(0, 117)}...` : ultimo.text;
    await Promise.allSettled(
      destinatarios.map((userId) =>
        createNotification({
          userId,
          title: `💬 ${nombre} escribió por ${RED[plataforma]}`,
          body: texto,
          // Mismo tipo que los demás avisos del chat: los APK descartan los tipos que no conocen.
          type: "NEW_LEAD",
          leadId: conv.leadId || undefined,
        })
      )
    );
  } catch (error) {
    console.error(`[ali-redes] No salió el push del mensaje de ${conv.id}:`, error);
  }
}

async function asesorEscribioDesde(conversationId: string, desde: Date) {
  const m = await prisma.message.findFirst({
    where: { conversationId, senderType: "advisor", createdAt: { gt: desde } },
    select: { id: true },
  });
  return Boolean(m);
}

/**
 * Nota de falla numerada desde el último mensaje del cliente ("intento 1",
 * "intento 2"). recuperarSinRespuesta cuenta estas notas para saber si
 * reintenta o se lo pasa a una persona.
 */
async function anotarFalla(conversationId: string, motivo: string) {
  const ultimoCliente = await prisma.message.findFirst({
    where: { conversationId, senderType: "meta" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const previas = await prisma.message.count({
    where: {
      conversationId,
      sourceType: EVENTO_SOURCE,
      text: { startsWith: FALLA },
      ...(ultimoCliente ? { createdAt: { gt: ultimoCliente.createdAt } } : {}),
    },
  });
  const intento = previas + 1;
  await anotar(
    conversationId,
    `${FALLA} (${motivo}), intento ${intento} de ${MAX_INTENTOS}. ${intento < MAX_INTENTOS ? "Se reintenta en unos minutos." : "Pasa a una persona."}`
  );
}

async function derivar(conversationId: string, plataforma: Plataforma, d: { motivo: string; resumen: string }) {
  const conv = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { lead: { include: { assignedTo: { select: { name: true } } } } },
  });
  if (!conv) return;
  const lead = conv.lead;
  const nombre = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ") || conv.metaName || "Un cliente";
  if (conv.leadId) {
    await prisma.lead.update({
      where: { id: conv.leadId },
      data: { lastActivity: `Ali pidió un asesor: ${d.motivo}`.slice(0, 190), lastNoteAt: new Date() },
    });
  }
  await avisarDerivacion({
    leadId: conv.leadId,
    nombre,
    motivo: String(d.motivo || "Pide hablar con un asesor").slice(0, 300),
    resumen: String(d.resumen || "").slice(0, 600),
    asignadoId: lead?.assignedToId || null,
    asignadoNombre: lead?.assignedTo?.name || null,
    canal: RED[plataforma],
  });
}

/* ── Contacto → lead ──────────────────────────────────────────────────── */

const CORREO = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i;
/** Errores de tipeo evidentes en el dominio: el respaldo automático no los guarda (Ali los corrige y pregunta). */
const CORREO_MAL_ESCRITO = /@(gmial|gmai|gamil|gnail|hotmial|hotmal|hormail|outlok|yaho)\.|\.(vom|con|cpm|xom|cim|comm|clm)$/i;
const CELULAR = /(?:\+?\s*56[\s.-]*)?9[\s.-]*\d{4}[\s.-]*\d{4}/;

/** Celular chileno a +569XXXXXXXX; otros números se dejan con su + si tienen 8 a 15 dígitos. */
export function normalizarTelefono(valor: string): string | null {
  const digitos = valor.replace(/\D/g, "");
  if (/^9\d{8}$/.test(digitos)) return `+56${digitos}`;
  if (/^569\d{8}$/.test(digitos)) return `+${digitos}`;
  if (valor.trim().startsWith("+") && digitos.length >= 8 && digitos.length <= 15) return `+${digitos}`;
  return null;
}

function normalizarCorreo(valor: string | null | undefined) {
  const v = (valor || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(v) && v.length <= 120 ? v : null;
}

/**
 * ¿El correo que tiene el lead lo puso Ali desde este chat? (nota "✍️ Ali
 * completó … correo", "✍️ Ali corrigió el correo" o "🆕 Ali creó el lead").
 */
async function aliGuardoElCorreo(conversationId: string) {
  const nota = await prisma.message.findFirst({
    where: {
      conversationId,
      sourceType: EVENTO_SOURCE,
      OR: [
        { text: { startsWith: "✍️ Ali completó en la ficha", contains: "correo" } },
        { text: { startsWith: "✍️ Ali corrigió el correo" } },
        { text: { startsWith: "🆕 Ali creó el lead" } },
      ],
    },
    select: { id: true },
  });
  return Boolean(nota);
}

/** Respaldo sin IA: teléfono o correo escritos por el cliente que Ali no guardó. */
export function detectarContacto(textos: string[]) {
  let telefono: string | null = null;
  let email: string | null = null;
  for (const t of [...textos].reverse()) {
    // "jani.lemus @gmail.com" (espacios alrededor de la @) también cuenta; el
    // dominio no se corrige: eso lo hace Ali, que pregunta si quedó bien.
    if (!email) {
      const encontrado = normalizarCorreo(t.replace(/\s*@\s*/g, "@").match(CORREO)?.[0]);
      // ".vom", ".con", "gmial"…: mal escrito a la vista; no se guarda así.
      email = encontrado && !CORREO_MAL_ESCRITO.test(encontrado) ? encontrado : null;
    }
    if (!telefono) {
      const m = t.match(CELULAR)?.[0];
      telefono = m ? normalizarTelefono(m) : null;
    }
  }
  return { telefono, email };
}

async function buscarPorTelefono(telefono: string) {
  const ultimos = telefono.replace(/\D/g, "").slice(-8);
  if (ultimos.length < 8) return null;
  const filas = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lead"
     WHERE right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 8) = ${ultimos}
     ORDER BY "createdAt" DESC LIMIT 1`;
  return filas[0] ? prisma.lead.findUnique({ where: { id: filas[0].id } }) : null;
}

/**
 * Con el contacto que dio la persona: si ya es lead, se vincula y se completa
 * lo que falte (sigue con su asesor); si no, se crea el lead, entra a la rueda
 * y le llega el push al asesor. El aviso al grupo de WhatsApp sale solo por
 * avisosWhatsappLeads.ts, como con cualquier lead de anuncio.
 */
export async function procesarContacto(
  conversationId: string,
  plataforma: Plataforma | "correo",
  deAli: RespuestaSitio["contacto"],
  textosCliente: string[]
) {
  try {
    const detectado = detectarContacto(textosCliente);
    const telefono = (deAli?.telefono && normalizarTelefono(deAli.telefono)) || detectado.telefono;
    const email = normalizarCorreo(deAli?.email) || detectado.email;
    const nombre = (deAli?.nombre || "").trim().slice(0, 80) || null;
    const interes = (deAli?.interes || "").trim().slice(0, 300) || null;

    const conv = await prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conv) return;
    const red = RED[plataforma];

    let lead = conv.leadId ? await prisma.lead.findUnique({ where: { id: conv.leadId } }) : null;
    if (!lead && email) lead = await prisma.lead.findUnique({ where: { email } });
    if (!lead && telefono) lead = await buscarPorTelefono(telefono);

    const [nombrePila, ...resto] = (nombre || "").split(/\s+/).filter(Boolean);

    if (lead) {
      const datos: Record<string, string> = {};
      if (!lead.firstName && nombrePila) datos.firstName = nombrePila;
      if (!lead.lastName && resto.length) datos.lastName = resto.join(" ");
      if (!lead.phone && telefono) datos.phone = telefono;
      if (!lead.email && email && !(await prisma.lead.findUnique({ where: { email }, select: { id: true } }))) datos.email = email;
      // Corrección (Nicolás, 22-11-2026): Ali guarda al tiro un correo con un
      // error evidente ya corregido y pregunta si quedó bien; si la persona lo
      // corrige, Ali manda el nuevo. Solo se reemplaza un correo que Ali misma
      // dejó en la ficha desde este chat, y solo con el que manda Ali (nunca
      // con el respaldo automático, que podría traer el correo mal escrito).
      const correoDeAli = normalizarCorreo(deAli?.email);
      let corregido = false;
      if (
        lead.email &&
        correoDeAli &&
        correoDeAli !== lead.email &&
        (await aliGuardoElCorreo(conv.id)) &&
        !(await prisma.lead.findUnique({ where: { email: correoDeAli }, select: { id: true } }))
      ) {
        datos.email = correoDeAli;
        corregido = true;
      }
      const nuevos = Object.keys(datos).filter((k) => !(corregido && k === "email"));
      const vincular = conv.leadId !== lead.id;
      // La ficha ya tenía otro nombre (otra persona con el mismo correo o
      // teléfono, o un apodo): Ali sigue usando el que la persona dio aquí.
      const otroNombre =
        !!nombrePila && !!lead.firstName && normalizarNombre(lead.firstName) !== normalizarNombre(nombrePila);
      if (otroNombre) {
        const yaAnotado = await prisma.message.findFirst({
          where: { conversationId: conv.id, sourceType: EVENTO_SOURCE, text: { startsWith: `${PREFIJO_NOMBRE_CHAT}${nombre}` } },
          select: { id: true },
        });
        if (!yaAnotado)
          await anotar(conv.id, `${PREFIJO_NOMBRE_CHAT}${nombre}; en la ficha figura como ${[lead.firstName, lead.lastName].filter(Boolean).join(" ")}.`);
      }
      if (!nuevos.length && !vincular && !corregido) return;

      await prisma.lead.update({
        where: { id: lead.id },
        data: { ...datos, lastActivity: `Escribió por ${red} (atendido por Ali)`.slice(0, 190) },
      });
      if (vincular) {
        await prisma.conversation.update({ where: { id: conv.id }, data: { leadId: lead.id } });
        await anotar(conv.id, `🔗 Esta conversación quedó vinculada con un lead que ya estaba en el CRM.`);
      }
      if (nuevos.length) {
        const nombres: Record<string, string> = { firstName: "nombre", lastName: "apellido", phone: "teléfono", email: "correo" };
        await anotar(conv.id, `✍️ Ali completó en la ficha: ${nuevos.map((k) => nombres[k]).join(", ")}.`);
      }
      if (corregido) await anotar(conv.id, `✍️ Ali corrigió el correo en la ficha.`);
      return;
    }

    // Sin teléfono ni correo todavía no hay lead que crear.
    if (!telefono && !email) return;

    // Mientras lo atiende Ali, el lead es de Nicolás y no avisa a nadie
    // (12-11-2026). Pasa a la rueda con pasarAlAsesor(): 28 puntos de lead
    // score, visita agendada o derivación. followupStage 3 lo deja fuera de la
    // escalera de recordatorios de followups.ts.
    const source = `${red} - IA`;
    let creado;
    try {
      creado = await prisma.lead.create({
        data: {
          firstName: nombrePila || null,
          lastName: resto.join(" ") || null,
          phone: telefono,
          email,
          source,
          status: "NUEVO",
          preferredChannel: red,
          notes: interes ? `Ali (${red}): ${interes}` : null,
          lastActivity: `Lead creado por Ali en ${red}`,
          assignedToId: DUENO_MIENTRAS_ALI,
          followupStage: 3,
        },
      });
    } catch (error: any) {
      // Otro proceso creó el lead con ese correo en paralelo: se vincula ese.
      if (error?.code === "P2002" && email) {
        const otro = await prisma.lead.findUnique({ where: { email } });
        if (otro) await prisma.conversation.update({ where: { id: conv.id }, data: { leadId: otro.id } });
        return;
      }
      throw error;
    }
    await prisma.conversation.update({ where: { id: conv.id }, data: { leadId: creado.id } });
    await anotar(
      conv.id,
      `🆕 Ali creó el lead con los datos que dio el cliente. Queda a cargo de Nicolás mientras lo atiende Ali; pasa a un asesor al llegar a ${PUNTAJE_PARA_ASESOR} puntos, si agenda una visita o si pide una persona.`
    );
    // Sin aviso a ningún grupo al crearlo (Nicolás, 12-11-2026): el grupo de
    // leads solo se entera cuando el lead pasa a un asesor (pasarAlAsesor).
  } catch (error) {
    console.error(`[ali-redes] No se pudo guardar el contacto de ${conversationId}:`, error);
  }
}

/* ── Paso del lead de Ali a un asesor ─────────────────────────────────── */

/**
 * Pasa un lead que atiende Ali (de Nicolás, origen "… - IA") a un asesor de
 * la rueda, con push y aviso al grupo. Devuelve false si el lead no es de Ali
 * o si otro proceso ya lo pasó. El cambio de dueño es atómico (updateMany
 * condicionado), así que nunca se asigna dos veces.
 */
export async function pasarAlAsesor(
  leadId: string,
  motivo: string,
  resumen?: string | null,
  opciones: { visita?: boolean } = {}
): Promise<boolean> {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead || lead.assignedToId !== DUENO_MIENTRAS_ALI || !FUENTES_IA.includes(lead.source || "")) return false;

    // Visita agendada: el asesor que eligió la agenda del sitio para esa hora
    // (agenda por asesor, 18-12-2026: 45% Marcela, 45% Orlando, 10% Bárbara, y
    // Bárbara si los otros dos están ocupados). 28 puntos o pide una persona:
    // solo Marcela u Orlando (regla del 08-12-2026).
    const asesorId =
      (opciones.visita ? await asesorDeProximaVisita(lead.email, lead.phone) : null) ||
      (await getAsesorVisitasYPuntaje(lead.source));
    if (!asesorId) return false;
    const r = await prisma.lead.updateMany({
      where: { id: leadId, assignedToId: DUENO_MIENTRAS_ALI },
      data: { assignedToId: asesorId, lastActivity: `Ali lo pasó a un asesor: ${motivo}`.slice(0, 190), lastNoteAt: new Date() },
    });
    if (!r.count) return false;

    const asesor = await prisma.user.findUnique({ where: { id: asesorId }, select: { name: true } });
    const nombre = [lead.firstName, lead.lastName].filter(Boolean).join(" ") || "Cliente";
    const red = (lead.source || "").replace(/ - IA$/, "");
    const interes = (lead.notes || "").replace(/^Ali \([^)]*\):\s*/, "").slice(0, 200);

    const conversaciones = await prisma.conversation.findMany({ where: { leadId }, select: { id: true } });
    for (const c of conversaciones) {
      await anotar(c.id, `➡️ Ali pasó el lead a ${asesor?.name || "un asesor"}: ${motivo}.`).catch(() => {});
    }

    await createNotification({
      userId: asesorId,
      title: `🤖 Ali te pasa un lead de ${red}`,
      // Con resumen (derivación o visita) va lo que conversó con Ali; sin él, lo que busca.
      body: `${nombre} · ${motivo}${resumen ? ` · ${resumen}` : interes ? ` · ${interes}` : ""}`.slice(0, 300),
      leadId,
      type: "NEW_LEAD",
    }).catch((e) => console.error("[ali-redes] No salió el push del paso al asesor:", e));

    // En el grupo están todos los asesores: nunca teléfono ni correo. Una
    // falla técnica de Ali no se anuncia ahí (lo ven los gerentes), solo el push.
    if (!esFallaDeAli(motivo)) await avisarAlGrupo(
      [
        `🤖➡️👤 *Ali pasa un lead · ${red}*`,
        "",
        `*Cliente:* ${nombre}`,
        `*Por qué:* ${motivo}`,
        resumen ? `*Lo que conversó con Ali:* ${resumen.slice(0, 400)}` : interes ? `*Busca:* ${interes}` : null,
        `*Asignado a:* ${asesor?.name || "asesor de la rueda"}`,
      ]
        .filter((l) => l !== null)
        .join("\n")
    );
    console.log(`[ali-redes] Lead ${leadId} pasó a ${asesor?.name || asesorId}: ${motivo}`);
    oficinaDice("ali", `Pasé un lead de ${red} a un asesor`);
    return true;
  } catch (error) {
    console.error(`[ali-redes] No se pudo pasar el lead ${leadId} al asesor:`, error);
    return false;
  }
}

/**
 * Deja en la ficha del lead (lead_seguimientos) la visita que agendó Ali con
 * el resumen de la conversación, para que el asesor lo vea en la ficha del
 * CRM móvil y del CRM web. Va como NOTA con resultado propio: el calificador
 * IA reescribe sus notas con resultado "IA" y un seguimiento tipo VISITA se
 * leería como "llegó a la visita" (visitaRealizada.ts). Nunca lanza.
 */
async function notaDeVisitaEnFicha(leadId: string, plataforma: Plataforma, cuando: string, resumen: string | null) {
  try {
    const nota = `📅 Ali agendó por ${RED[plataforma]} una visita a ${cuando}.${resumen ? `\n${resumen}` : ""}`.slice(0, 1200);
    await prisma.$executeRaw`
      INSERT INTO lead_seguimientos (lead_id, usuario_id, tipo, resultado, nota)
      VALUES (${leadId}, NULL, 'NOTA', 'Visita agendada por Ali', ${nota})`;
  } catch (error) {
    console.error(`[ali-redes] No se pudo dejar la nota de visita en la ficha de ${leadId}:`, error);
  }
}

/**
 * La visita la agendó Ali, pero el lead ya era de un asesor (no lo creó
 * Ali, así que pasarAlAsesor no lo mueve): push a ese asesor con el resumen.
 * Si está ocupado a esa hora, el lead pasa antes a quien hace la visita y el
 * push le llega solo a esa persona (Nicolás, 23-12-2026).
 * Si el lead no tiene asesor, la sincronización de visitas lo asigna por la
 * rueda y avisa. Nunca lanza.
 */
async function avisarVisitaAlAsesor(leadId: string, plataforma: Plataforma, cuando: string, resumen: string | null) {
  try {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      select: { firstName: true, lastName: true, assignedToId: true, status: true, email: true, phone: true },
    });
    if (!lead?.assignedToId || lead.assignedToId === DUENO_MIENTRAS_ALI) return;
    const dueno = lead.assignedToId;
    const reserva = await proximaVisita(lead.email, lead.phone);
    // Si la agenda no responde, lanza y no sale este push: la sincronización de
    // visitas mueve el lead y avisa a quien corresponde.
    const destino = reserva ? await duenoConVisita({ assignedToId: dueno, status: lead.status }, reserva.id, reserva.asesor) : dueno;
    if (destino !== dueno) {
      const r = await prisma.lead.updateMany({ where: { id: leadId, assignedToId: dueno }, data: { assignedToId: destino } });
      if (!r.count) return;
    }
    const nombre = [lead.firstName, lead.lastName].filter(Boolean).join(" ") || "Tu cliente";
    await createNotification({
      userId: destino,
      title: `🤖 Ali agendó una visita por ${RED[plataforma]}`,
      body: `${nombre} · ${cuando}${resumen ? ` · ${resumen}` : ""}`.slice(0, 300),
      leadId,
      type: "VISIT",
    });
  } catch (error) {
    console.error(`[ali-redes] No salió el aviso de visita del lead ${leadId}:`, error);
  }
}

/** Aviso al grupo de leads de los asesores. */
export async function avisarAlGrupo(texto: string) {
  const url = process.env.EVOLUTION_API_URL?.replace(/\/+$/, "");
  const apiKey = process.env.EVOLUTION_API_KEY;
  const grupo = process.env.LEADS_WHATSAPP_GROUP;
  if (!url || !apiKey || !grupo) return;
  await enviarAlGrupo(texto, { url, apiKey, instancia: process.env.EVOLUTION_INSTANCE || "nico", grupo, desde: new Date() }).catch(
    (e) => console.error("[ali-redes] No salió el aviso al grupo:", e)
  );
}

/**
 * Leads de Ali que ya juntaron el puntaje (o tienen visita agendada por otra
 * vía, por ejemplo desde el enlace de la agenda): pasan a un asesor.
 * Corre cada 10 minutos desde instrumentation.ts.
 */
export async function revisarPasesAlAsesor() {
  const filas = await prisma.$queryRaw<{ id: string; score: number | null; visita: boolean }[]>`
    SELECT l.id, s.score, (l."bookingId" IS NOT NULL) AS visita
      FROM "Lead" l
      LEFT JOIN public.lead_score s ON s.lead_id = l.id
     WHERE l."assignedToId" = ${DUENO_MIENTRAS_ALI}
       AND l.source = ANY(${FUENTES_IA})
       AND (s.score >= ${PUNTAJE_PARA_ASESOR} OR l."bookingId" IS NOT NULL)
     LIMIT 20`;
  let n = 0;
  for (const f of filas) {
    const motivo = f.visita ? "tiene una visita agendada" : `llegó a ${f.score} puntos de lead score`;
    if (await pasarAlAsesor(f.id, motivo)) n++;
  }
  return n;
}

/* ── Recuperar mensajes que Ali no alcanzó a responder ────────────────── */

/**
 * Conversaciones de IG/FB donde el último mensaje es del cliente (DM), lleva
 * más de 5 minutos sin respuesta y ningún asesor ha escrito (esas las ve
 * retomarPendientes). Si Ali ya falló MAX_INTENTOS veces, se la pasa a una
 * persona con aviso; si no, lo vuelve a intentar. Corre cada 10 minutos.
 */
export async function recuperarSinRespuesta() {
  const modo = modoAliRedes();
  const plataformas = plataformasConAli();
  if (!plataformas.length) return { reintentos: 0, aPersona: 0 };
  await asegurarTablaPausas();

  const filas = await prisma.$queryRaw<{ id: string; platform: string; lead_id: string | null; fallas: number }[]>`
    SELECT c.id, c.platform, c."leadId" AS lead_id,
           (SELECT count(*)::int FROM "Message" f
             WHERE f."conversationId" = c.id AND f."sourceType" = ${EVENTO_SOURCE}
               AND f.text LIKE ${FALLA + "%"} AND f."createdAt" > cl.fecha) AS fallas
      FROM "Conversation" c
      JOIN LATERAL (
        SELECT "createdAt" AS fecha, "sourceType" AS tipo FROM "Message"
         WHERE "conversationId" = c.id AND "senderType" = 'meta'
         ORDER BY "createdAt" DESC LIMIT 1
      ) cl ON true
     WHERE c.platform = ANY(${plataformas})
       AND cl.tipo = 'DIRECT'
       AND (cl.fecha AT TIME ZONE 'UTC') < now() - interval '5 minutes'
       AND (cl.fecha AT TIME ZONE 'UTC') > now() - interval '23 hours'
       AND NOT EXISTS (SELECT 1 FROM "Message" a WHERE a."conversationId" = c.id AND a."senderType" = 'advisor' AND a.text <> '[Publicación compartida]')
       AND NOT EXISTS (
         SELECT 1 FROM "Message" r
          WHERE r."conversationId" = c.id AND r."senderType" = 'ali'
            AND r."sourceType" <> ${EVENTO_SOURCE} AND r."createdAt" > cl.fecha
       )
       AND NOT EXISTS (
         SELECT 1 FROM "Message" n
          WHERE n."conversationId" = c.id AND n."sourceType" = ${EVENTO_SOURCE}
            AND n.text LIKE ${NOTA_PERSONA + "%"} AND n."createdAt" > cl.fecha
       )
       AND NOT EXISTS (SELECT 1 FROM public.ali_pausas p WHERE p.conversation_id = c.id)
     ORDER BY cl.fecha
     LIMIT 20`;

  let reintentos = 0;
  let aPersona = 0;
  for (const f of filas) {
    if (turnos.has(f.id)) continue;
    if (esMeta(f.platform) && modo === "prueba" && !(await esCuentaDePrueba(f.id))) continue;
    if (f.fallas >= MAX_INTENTOS) {
      aPersona++;
      await pasarAPersona(f.id, f.lead_id);
      continue;
    }
    reintentos++;
    programar({ conversationId: f.id, plataforma: f.platform as Plataforma, via: "dm", texto: "", nueva: false, conTexto: false });
  }
  return { reintentos, aPersona };
}

/** Después de los reintentos: si el lead es de Ali pasa a la rueda; siempre queda la nota ⚠️ en la bandeja. */
async function pasarAPersona(conversationId: string, leadId: string | null) {
  const motivo = `Ali no pudo responder después de ${MAX_INTENTOS} intentos`;
  await pausarSiCorresponde(conversationId, "Ali", "no pudo responder y pasó a una persona");
  const pasado = leadId ? await pasarAlAsesor(leadId, motivo) : false;
  // Solo push al asesor: el grupo de leads no recibe fallas técnicas (Nicolás, 22-11-2026).
  await pedirUnaPersona(conversationId, `${motivo}. El cliente está esperando: respóndele desde aquí.`, motivo, { avisar: !pasado, alGrupo: false });
}

/* ── Seguimiento dentro de la ventana de 24 h de Meta ─────────────────── */

/*
 * Nicolás, 01-12-2026: aprovechar la ventana de 24 h que da Meta desde el
 * último mensaje de la persona. Si deja de responder después de un mensaje de
 * Ali, Ali le escribe dos veces como máximo:
 *   1. a las 3 h de su último mensaje de Ali, retomando lo que preguntó;
 *   2. a las ~21 h del último mensaje de la persona, antes de que se cierre
 *      la ventana, pidiéndole el correo para seguir por ahí.
 * Solo conversaciones que lleva Ali (si escribió un asesor, no), solo DM (un
 * comentario no abre ventana para escribir más de una vez) y solo entre las
 * 9:00 y las 22:00 de Chile. Ali decide si corresponde: si la conversación
 * terminó, responde [SIN_RESPUESTA] y no sale nada. Cada mensaje nuevo de la
 * persona abre una ventana nueva, con sus propios dos seguimientos.
 * ALI_SEGUIMIENTO_ACTIVO=false lo apaga sin desplegar.
 */
const SEGUIMIENTO_1_MS = 3 * 60 * 60 * 1000;
const SEGUIMIENTO_2_MS = 20 * 60 * 60 * 1000;
/** Margen antes de que Meta cierre la ventana (24 h). */
const FIN_VENTANA_MS = 23.5 * 60 * 60 * 1000;
const ENTRE_SEGUIMIENTOS_MS = 2 * 60 * 60 * 1000;
const HORA_HABIL_DESDE = 9;
const HORA_HABIL_HASTA = 22;

function horaChile(d: Date) {
  return Number(d.toLocaleString("en-US", { timeZone: "America/Santiago", hour: "numeric", hour12: false })) % 24;
}
const esHoraHabil = (d: Date) => horaChile(d) >= HORA_HABIL_DESDE && horaChile(d) < HORA_HABIL_HASTA;

/** ¿Hay algún momento hábil entre dos fechas? (en pasos de 15 minutos) */
function hayHoraHabil(desde: number, hasta: number) {
  for (let t = desde; t <= hasta; t += 15 * 60 * 1000) if (esHoraHabil(new Date(t))) return true;
  return false;
}

let tablaSeguimientos = false;
async function asegurarTablaSeguimientos() {
  if (tablaSeguimientos) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS public.ali_seguimientos (
      conversation_id TEXT NOT NULL,
      cliente_at TEXT NOT NULL,
      numero INT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'pendiente',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (conversation_id, cliente_at, numero)
    )`);
  tablaSeguimientos = true;
}

/** Qué seguimiento le toca ahora a una conversación (o null). */
export function seguimientoQueToca(p: { ahora: number; clienteAt: number; aliAt: number; hechos: { numero: number; at: number }[] }): 1 | 2 | null {
  const { ahora, clienteAt, aliAt, hechos } = p;
  if (!esHoraHabil(new Date(ahora)) || ahora - clienteAt >= FIN_VENTANA_MS) return null;
  if (hechos.some((h) => h.numero === 2)) return null;
  const ultimo = Math.max(aliAt, ...hechos.map((h) => h.at));
  if (ahora - ultimo < ENTRE_SEGUIMIENTOS_MS) return null;
  // El segundo, a las ~21 h; si todo ese tramo cae de noche, la última hora hábil antes (21:00–22:00).
  const tramoDeNoche = !hayHoraHabil(clienteAt + SEGUIMIENTO_2_MS, clienteAt + FIN_VENTANA_MS);
  const tocaSegundo =
    ahora - clienteAt >= SEGUIMIENTO_2_MS ||
    (tramoDeNoche && horaChile(new Date(ahora)) === HORA_HABIL_HASTA - 1 && ahora - clienteAt >= 12 * 60 * 60 * 1000);
  if (tocaSegundo) return 2;
  if (!hechos.length && ahora - aliAt >= SEGUIMIENTO_1_MS) return 1;
  return null;
}

/** Corre cada 10 minutos (instrumentation.ts). Devuelve cuántos seguimientos mandó. */
export async function seguimientosRedes(): Promise<number> {
  if (process.env.ALI_SEGUIMIENTO_ACTIVO === "false") return 0;
  const modo = modoAliRedes();
  const plataformas = plataformasConAli().filter(esMeta);
  if (!plataformas.length || !esHoraHabil(new Date())) return 0;
  await asegurarTablaPausas();
  await asegurarTablaSeguimientos();

  // Último mensaje DM de la persona en las últimas 23,5 h, y después de él
  // habló Ali (mensaje normal, no derivación) y nadie más.
  const filas = await prisma.$queryRaw<{ id: string; platform: string; cliente_at: Date; ali_at: Date }[]>`
    SELECT c.id, c.platform, cl.fecha AS cliente_at, ul.fecha AS ali_at
      FROM "Conversation" c
      JOIN LATERAL (
        SELECT "createdAt" AS fecha, "sourceType" AS tipo FROM "Message"
         WHERE "conversationId" = c.id AND "senderType" = 'meta'
         ORDER BY "createdAt" DESC LIMIT 1
      ) cl ON true
      JOIN LATERAL (
        SELECT "createdAt" AS fecha, "senderType" AS quien, "sourceType" AS tipo FROM "Message"
         WHERE "conversationId" = c.id AND "sourceType" <> ${EVENTO_SOURCE}
         ORDER BY "createdAt" DESC LIMIT 1
      ) ul ON true
     WHERE c.platform = ANY(${plataformas})
       AND cl.tipo = 'DIRECT'
       AND (cl.fecha AT TIME ZONE 'UTC') > now() - interval '1410 minutes'
       AND ul.quien = 'ali' AND ul.tipo = 'DIRECT' AND ul.fecha > cl.fecha
       AND (ul.fecha AT TIME ZONE 'UTC') < now() - interval '2 hours'
       AND NOT EXISTS (
         SELECT 1 FROM "Message" a WHERE a."conversationId" = c.id AND a."senderType" = 'advisor' AND a.text <> '[Publicación compartida]'
            AND (a."createdAt" AT TIME ZONE 'UTC') > now() - interval '7 days'
       )
       AND NOT EXISTS (
         SELECT 1 FROM "Message" n
          WHERE n."conversationId" = c.id AND n."sourceType" = ${EVENTO_SOURCE}
            AND n.text LIKE ${NOTA_PERSONA + "%"} AND n."createdAt" > cl.fecha
       )
       AND NOT EXISTS (SELECT 1 FROM public.ali_pausas p WHERE p.conversation_id = c.id)
     ORDER BY cl.fecha
     LIMIT 30`;

  let n = 0;
  for (const f of filas) {
    if (turnos.has(f.id)) continue;
    if (modo === "prueba" && !(await esCuentaDePrueba(f.id))) continue;
    const clienteAt = f.cliente_at.toISOString();
    const hechos = await prisma.$queryRaw<{ numero: number; at: Date }[]>`
      SELECT numero, created_at AS at FROM public.ali_seguimientos
       WHERE conversation_id = ${f.id} AND cliente_at = ${clienteAt}`;
    const numero = seguimientoQueToca({
      ahora: Date.now(),
      clienteAt: f.cliente_at.getTime(),
      aliAt: f.ali_at.getTime(),
      hechos: hechos.map((h) => ({ numero: h.numero, at: new Date(h.at).getTime() })),
    });
    if (!numero) continue;
    // Se reclama antes de escribir: dos CRM corriendo a la vez no lo mandan dos veces.
    const reclamado = await prisma.$executeRaw`
      INSERT INTO public.ali_seguimientos (conversation_id, cliente_at, numero) VALUES (${f.id}, ${clienteAt}, ${numero})
      ON CONFLICT DO NOTHING`;
    if (!reclamado) continue;
    const horas = Math.round((Date.now() - f.cliente_at.getTime()) / 3_600_000);
    let estado = "error";
    try {
      estado = await hacerSeguimiento(f.id, numero, horas, f.cliente_at);
      if (estado === "enviado") n++;
    } catch (error) {
      console.error(`[ali-redes] Falló el seguimiento ${numero} de ${f.id}:`, error);
    }
    await prisma.$executeRaw`
      UPDATE public.ali_seguimientos SET estado = ${estado}
       WHERE conversation_id = ${f.id} AND cliente_at = ${clienteAt} AND numero = ${numero}`;
  }
  return n;
}

/** Escribe y manda un seguimiento. Devuelve "enviado", "silencio" o por qué no salió. */
async function hacerSeguimiento(conversationId: string, numero: 1 | 2, horas: number, clienteAt: Date): Promise<string> {
  const s = await sesionDelChat(conversationId);
  if (!s || !(["instagram", "facebook"] as string[]).includes(s.conv.platform)) return "sin conversación";
  const plataforma = s.conv.platform as "instagram" | "facebook";
  // Algo cambió desde la consulta (escribió la persona o un asesor): no va.
  const ultimo = s.conversacion[s.conversacion.length - 1];
  if (!ultimo || ultimo.senderType !== ALI_SENDER || s.conversacion.some((m) => m.senderType === "meta" && m.createdAt > clienteAt)) return "cambió";

  const lead = s.conv.lead;
  const nombre = nombreParaAli(s.recientes, [lead?.firstName, lead?.lastName].filter(Boolean).join(" ") || null);
  const correoEnviado = lead?.id ? await aliLeEscribioPorCorreo(lead.id) : false;
  const inicio = new Date();
  const r = await pedirAlSitio({
    canal: plataforma,
    tarea: `seguimiento_${numero}`,
    horasSinRespuesta: horas,
    conversacionId: s.conv.id,
    via: "dm",
    publicacion: s.publicacion,
    cliente: { nombre, telefono: lead?.phone || null, email: lead?.email || null },
    mensajes: s.mensajes,
    memoria: [correoEnviado ? "Ali ya le envió un correo con la información del proyecto (a su correo)." : null, s.memoria].filter(Boolean).join("\n\n") || null,
    agente: null,
  });
  if (r.silencio || !r.burbujas.length) {
    console.log(`[ali-redes] ${conversationId}: Ali decidió no hacer el seguimiento ${numero}.`);
    return "silencio";
  }
  if (await asesorEscribioDesde(conversationId, inicio)) return "cambió";
  if (await aliPausada(conversationId)) return "pausada";
  const nuevo = await prisma.message.findFirst({ where: { conversationId, senderType: "meta", createdAt: { gt: clienteAt } }, select: { id: true } });
  if (nuevo) return "cambió";

  // Si la persona escribe entre un mensaje y otro del seguimiento, no se pierde.
  anotarRespondido(conversationId, clienteAt);
  for (let i = 0; i < r.burbujas.length; i++) {
    if (i > 0) await dormir(PAUSA_ENTRE_BURBUJAS_MS);
    // Mensaje que no responde a uno recién llegado: "UPDATE" (permitido dentro de las 24 h).
    const msg = await enviarBurbujaMeta(s.conv.psid, r.burbujas[i], "UPDATE");
    recordar(msg.message_id);
    await guardar(conversationId, r.burbujas[i], msg.message_id, "DIRECT");
  }
  await anotar(
    conversationId,
    `🔁 Seguimiento ${numero} de Ali: la persona llevaba ${horas} h sin responder${numero === 2 ? " (último antes de que Meta cierre la ventana de 24 h)" : ""}.`
  );
  // Si en el segundo le pide el correo y la persona lo da, el lead y el
  // primer correo salen por el flujo normal cuando responda.
  return "enviado";
}

/** ¿Ali ya le escribió por correo a este lead? (correoSaliente.ts) */
async function aliLeEscribioPorCorreo(leadId: string) {
  try {
    const filas = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM public.ali_correos_salientes WHERE lead_id = ${leadId} AND message_id IS NOT NULL`;
    return (filas[0]?.n || 0) > 0;
  } catch {
    return false; // La tabla aún no existe.
  }
}

/* ── Retomar cuando el asesor no responde ─────────────────────────────── */

/**
 * Conversaciones de IG/FB donde un asesor ya escribió, el cliente volvió a
 * escribir y lleva más de 2 h (y menos de 24 h) sin respuesta: Ali retoma.
 */
export async function retomarPendientes() {
  const modo = modoAliRedes();
  const plataformas = plataformasConAli();
  if (!plataformas.length) return 0;
  await asegurarTablaPausas();

  const filas = await prisma.$queryRaw<{ id: string; platform: string; lead_id: string | null; fallas: number }[]>`
    SELECT c.id, c.platform, c."leadId" AS lead_id,
           (SELECT count(*)::int FROM "Message" f
             WHERE f."conversationId" = c.id AND f."sourceType" = ${EVENTO_SOURCE}
               AND f.text LIKE ${FALLA + "%"} AND f."createdAt" > cl.fecha) AS fallas
      FROM "Conversation" c
      JOIN LATERAL (
        SELECT "createdAt" AS fecha FROM "Message"
         WHERE "conversationId" = c.id AND "senderType" = 'meta' AND "sourceType" = 'DIRECT'
         ORDER BY "createdAt" DESC LIMIT 1
      ) cl ON true
     WHERE c.platform = ANY(${plataformas})
       AND (cl.fecha AT TIME ZONE 'UTC') < now() - interval '2 hours'
       AND (cl.fecha AT TIME ZONE 'UTC') > now() - interval '23 hours'
       AND EXISTS (SELECT 1 FROM "Message" a WHERE a."conversationId" = c.id AND a."senderType" = 'advisor')
       AND NOT EXISTS (
         SELECT 1 FROM "Message" r
          WHERE r."conversationId" = c.id AND r."senderType" IN ('advisor', 'ali')
            AND r."sourceType" <> ${EVENTO_SOURCE} AND r."createdAt" > cl.fecha
       )
       AND NOT EXISTS (
         SELECT 1 FROM "Message" n
          WHERE n."conversationId" = c.id AND n."sourceType" = ${EVENTO_SOURCE}
            AND n.text LIKE ${NOTA_PERSONA + "%"} AND n."createdAt" > cl.fecha
       )
       AND NOT EXISTS (SELECT 1 FROM public.ali_pausas p WHERE p.conversation_id = c.id)
     LIMIT 20`;

  let n = 0;
  for (const f of filas) {
    if (turnos.has(f.id)) continue;
    if (esMeta(f.platform) && modo === "prueba" && !(await esCuentaDePrueba(f.id))) continue;
    // Antes reintentaba cada 10 minutos sin tope (y se pagaba cada vuelta).
    if (f.fallas >= MAX_INTENTOS) {
      await pasarAPersona(f.id, f.lead_id);
      continue;
    }
    n++;
    programar({
      conversationId: f.id,
      plataforma: f.platform as Plataforma,
      via: "dm",
      texto: "",
      nueva: false,
      conTexto: false,
    });
  }
  return n;
}

/** Canales donde Ali está encendida: IG/FB según ALI_REDES_ACTIVA, WhatsApp según ALI_WHATSAPP_ACTIVA. */
function plataformasConAli(): string[] {
  if (!process.env.IA_SECRET) return [];
  const lista: string[] = [];
  if (modoAliRedes() !== "apagada" && respuestaAutoActiva()) lista.push("instagram", "facebook");
  if (aliWhatsappActiva()) lista.push("whatsapp");
  if (aliTiktokActiva()) lista.push("tiktok");
  return lista;
}

/* ── TikTok ───────────────────────────────────────────────────────────── */

/**
 * Un mensaje privado de TikTok recién guardado (webhook /api/webhooks/tiktok):
 * Ali responde con la misma espera de ráfaga que en IG/FB. Nunca lanza.
 */
export async function atenderTiktok(conversationId: string, publicacion: string | null) {
  try {
    if (!aliTiktokActiva() || !process.env.IA_SECRET) return;
    programar({ conversationId, plataforma: "tiktok", via: "dm", texto: "", publicacion, nueva: false, conTexto: true });
  } catch (error) {
    console.error("[ali-tiktok] Error atendiendo el mensaje:", error);
  }
}

/* ── WhatsApp ─────────────────────────────────────────────────────────── */

/**
 * Un mensaje de WhatsApp recién guardado: Ali lo marca como leído, muestra
 * "escribiendo…" y responde con la misma espera de ráfaga que en IG/FB.
 * Nunca lanza: corre después del 200 a Meta.
 */
export async function atenderWhatsapp(
  conversationId: string,
  mensajeId: string,
  publicacion: string | null,
  desde?: string | null
) {
  try {
    if (!aliWhatsappActiva() || !process.env.IA_SECRET) return;
    await marcarLeidoWhatsapp(mensajeId, desde);
    programar({ conversationId, plataforma: "whatsapp", via: "dm", texto: "", publicacion, nueva: false, conTexto: true });
  } catch (error) {
    console.error("[ali-whatsapp] Error atendiendo el mensaje:", error);
  }
}

/**
 * Recién reactivada desde el CRM web (lib/pausaAli.ts): si lo último del chat
 * es un mensaje del cliente sin responder, Ali lo responde ahora y no espera al
 * barrido de cada 10 minutos. responder() vuelve a revisar todo (24 h, pausa,
 * último mensaje), así que llamarla de más no hace daño. Nunca lanza.
 */
export function atenderAlReactivar(conversationId: string, plataforma: string) {
  try {
    // Solo WhatsApp y TikTok: en IG/FB el modo "prueba" se revisa en otro lado y esto lo saltaría.
    if ((plataforma !== "whatsapp" && plataforma !== "tiktok") || !plataformasConAli().includes(plataforma)) return;
    programar({ conversationId, plataforma: plataforma as Plataforma, via: "dm", texto: "", nueva: false, conTexto: true });
  } catch (error) {
    console.error(`[ali-redes] No se pudo retomar ${conversationId} al reactivar:`, error);
  }
}

/**
 * WhatsApp trae el teléfono: la conversación se vincula al lead que ya tenga
 * ese número o se crea uno "WhatsApp - IA" a cargo de Nicolás mientras lo
 * atiende Ali (mismas reglas que IG/FB). Nunca lanza.
 */
export async function vincularLeadWhatsapp(conversationId: string, waId: string, nombre: string | null) {
  const telefono = normalizarTelefono(`+${waId.replace(/\D/g, "")}`);
  if (!telefono) return;
  await procesarContacto(conversationId, "whatsapp", { nombre, telefono, email: null, interes: null }, []);
}
