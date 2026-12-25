import prisma from "./prisma";
import { ALI_SENDER, DUENO_MIENTRAS_ALI } from "./ali";
import { anotar } from "./respuestaAutomatica";
import { enviarAlGrupo } from "./avisosWhatsappLeads";
import { avisarAlGrupo, detectarContacto, pasarAlAsesor, procesarContacto } from "./aliRedes";
import { memoriaDelLead } from "./memoriaLead";
import { agenteParaLead } from "./agenteIA";
import { createNotification } from "./notifications";
import { asegurarTablaPausas, pausaDe, pausarAli } from "./pausaAli";
import { correoHtml, correoTexto, type Adjunto } from "./firmaCorreo";

/**
 * Ali responde los correos que llegan a bienesraices@aliminspa.cl (Nicolás,
 * 29-11-2026). Análisis previo: aliminspa-main/analisis-correos-bienesraices-2026-11-29.md.
 *
 * Cada minuto lee la bandeja con la API de Gmail (cuenta conectada
 * una vez desde /api/correo/conectar), y por cada correo nuevo:
 *   1. Ruido (avisos, boletines, respuestas automáticas, invitaciones de
 *      Calendar, rebotes): se etiqueta "Ali/Ignorado" y no se toca.
 *   2. "No me manden más correos": se da de baja y no se responde.
 *   Antes de Ali van los frenos (25-12-2026): texto repetido o demasiadas
 *   respuestas → Ali en pausa con esa dirección; empresas con las que el
 *   equipo ya conversa → "Ali/Revisar"; las respuestas fijas no se repiten.
 *   3. Lo demás va a Ali (el mismo motor del sitio, canal "correo"):
 *      - postventa o reclamo: respuesta cordial fija ("lo derivé a
 *        postventa") y aviso al grupo de WhatsApp "MKT | Alimin";
 *      - comercial (corredores, proveedores, alianzas): un solo mensaje fijo,
 *        aviso al grupo MKT y la dirección queda marcada: no se le vuelve a
 *        responder (ver COMERCIAL);
 *      - fuera de tema (spam, CV): sin respuesta,
 *        etiqueta "Ali/Revisar";
 *      - un cliente: Ali responde en el mismo hilo, con la firma de Ali, y
 *        el lead queda en el CRM (si deja su teléfono, pasa a un asesor).
 *
 * ALI_CORREO_MODO: "borrador" (por defecto: Ali deja la respuesta como
 * borrador en el hilo y una persona la envía), "envio" (responde sola) o
 * "apagada". La conversación queda en el CRM con platform "correo".
 */

export const CORREO_PLATFORM = "correo";
export const BUZON = "bienesraices@aliminspa.cl";
const TOKEN_PLATFORM = "gmail_bienesraices";
export const NOMBRE_REMITENTE = "Ali · Equipo Alimin";
/** Grupo "MKT | Alimin" (el mismo de presupuestoMeta.ts). */
const GRUPO_MKT = "120363386493353789@g.us";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
/** Si una persona del equipo respondió el hilo hace menos de esto, Ali no se mete. */
const PERSONA_ATENDIENDO_MS = 24 * 60 * 60 * 1000;
const POR_PASADA = 15;
const MAX_INTENTOS = 3;
/**
 * Freno anti-bucle: con este número de respuestas de Ali a una misma dirección
 * (en 24 h o en 7 días) Ali queda en pausa con ella hasta que alguien la
 * reactive desde el CRM web. Antes el tope de 24 h se renovaba solo cada día.
 */
const MAX_RESPUESTAS_DIA = 6;
const MAX_RESPUESTAS_SEMANA = 15;
const FRENO = "Freno automático";
/**
 * Correo comercial (Nicolás, 25-12-2026): un solo mensaje fijo y nunca más. La
 * dirección queda en pausa con esta marca, sin vencimiento, y sus correos ya no
 * pasan por la IA. Si es de una empresa, vale para todo su dominio. Se saca con
 * "Reactivar" en el CRM web.
 */
const COMERCIAL = "Correo comercial";
/** El equipo se entera de que volvió a escribir, como máximo una vez al día. */
const AVISOS_COMERCIAL_DIA = 1;
/** Avisos al grupo MKT por la misma dirección en 24 h (un robot no puede llenar el grupo). */
const MAX_AVISOS_DIA = 3;
/** Las respuestas fijas ("lo derivé a…") no se repiten a la misma dirección en este plazo. */
const DIA_MS = 24 * 60 * 60 * 1000;
const NO_REPETIR_POSTVENTA_MS = 7 * DIA_MS;

export type ModoAliCorreo = "apagada" | "borrador" | "envio";

export function modoAliCorreo(): ModoAliCorreo {
  const v = (process.env.ALI_CORREO_MODO || "borrador").trim().toLowerCase();
  return v === "envio" || v === "apagada" ? v : "borrador";
}

/* ── Conexión con Gmail (OAuth, una sola vez) ──────────────────────────── */

function clienteOAuth() {
  const id = process.env.GMAIL_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
  const secreto = process.env.GMAIL_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  const base = (process.env.NEXTAUTH_URL || "").replace(/\/+$/, "");
  if (!id || !secreto || !base) return null;
  return { id, secreto, redirect: `${base}/api/correo/conectar/callback` };
}

/** Pantalla de Google donde se autoriza la cuenta bienesraices@. */
export function urlDeConexion(state: string): string | null {
  const c = clienteOAuth();
  if (!c) return null;
  const q = new URLSearchParams({
    client_id: c.id,
    redirect_uri: c.redirect,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    login_hint: BUZON,
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

/** Cambia el código de Google por el token y lo guarda. Solo acepta la cuenta bienesraices@. */
export async function guardarConexion(code: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const c = clienteOAuth();
  if (!c) return { ok: false, error: "Faltan GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET o NEXTAUTH_URL." };
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: c.id, client_secret: c.secreto, redirect_uri: c.redirect, grant_type: "authorization_code" }),
  });
  const d = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; error_description?: string };
  if (!res.ok || !d.access_token) return { ok: false, error: d.error_description || `Google respondió ${res.status}` };
  if (!d.refresh_token) return { ok: false, error: "Google no entregó el permiso permanente. Vuelve a conectar." };
  const perfil = (await fetch(`${API}/profile`, { headers: { authorization: `Bearer ${d.access_token}` } }).then((r) => r.json())) as {
    emailAddress?: string;
  };
  if ((perfil.emailAddress || "").toLowerCase() !== BUZON) {
    return { ok: false, error: `Se conectó ${perfil.emailAddress || "otra cuenta"}; tiene que ser ${BUZON}.` };
  }
  const datos = { accessToken: JSON.stringify({ conectadoEl: new Date().toISOString() }), refreshToken: d.refresh_token };
  await prisma.integrationToken.upsert({ where: { platform: TOKEN_PLATFORM }, create: { platform: TOKEN_PLATFORM, ...datos }, update: datos });
  cache = null;
  return { ok: true };
}

export async function estadoConexion() {
  const fila = await prisma.integrationToken.findUnique({ where: { platform: TOKEN_PLATFORM } });
  if (!fila?.refreshToken) return { conectado: false as const, modo: modoAliCorreo() };
  let conectadoEl: string | null = null;
  try {
    conectadoEl = JSON.parse(fila.accessToken).conectadoEl ?? null;
  } catch {}
  return { conectado: true as const, conectadoEl, modo: modoAliCorreo() };
}

let cache: { token: string; vence: number } | null = null;

async function tokenDeAcceso(): Promise<string | null> {
  if (cache && cache.vence > Date.now() + 60_000) return cache.token;
  const c = clienteOAuth();
  const fila = await prisma.integrationToken.findUnique({ where: { platform: TOKEN_PLATFORM } });
  if (!c || !fila?.refreshToken) return null;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secreto, refresh_token: fila.refreshToken, grant_type: "refresh_token" }),
  });
  const d = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !d.access_token) throw new Error(`No se pudo renovar el acceso a Gmail: ${d.error || res.status}`);
  cache = { token: d.access_token, vence: Date.now() + (d.expires_in ?? 3000) * 1000 };
  return cache.token;
}

export async function gmail<T = any>(ruta: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = await tokenDeAcceso();
  if (!token) throw new Error("Gmail no está conectado.");
  const res = await fetch(`${API}/${ruta}`, {
    method: init.method || "GET",
    headers: { authorization: `Bearer ${token}`, ...(init.body ? { "content-type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Gmail ${init.method || "GET"} ${ruta.split("?")[0]} respondió ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (res.status === 204 ? null : await res.json()) as T;
}

/* ── Etiquetas ─────────────────────────────────────────────────────────── */

const ETIQUETAS = {
  visto: "Ali/Visto",
  respondido: "Ali/Respondido",
  borrador: "Ali/Borrador",
  postventa: "Ali/Postventa",
  revisar: "Ali/Revisar",
  baja: "Ali/Baja",
  ignorado: "Ali/Ignorado",
  pausada: "Ali/Pausada",
  equipo: "Ali/Equipo",
  comercial: "Ali/Comercial",
  /** Correos que Ali escribe primero a quien le dio su correo en IG/FB (correoSaliente.ts). */
  redes: "Ali/Desde redes",
} as const;
export type Etiqueta = keyof typeof ETIQUETAS;
export { ETIQUETAS };
let idsEtiquetas: Record<string, string> | null = null;

async function idDeEtiqueta(clave: Etiqueta): Promise<string> {
  if (!idsEtiquetas) {
    const r = await gmail<{ labels: { id: string; name: string }[] }>("labels");
    idsEtiquetas = Object.fromEntries((r.labels || []).map((l) => [l.name, l.id]));
  }
  const nombre = ETIQUETAS[clave];
  if (!idsEtiquetas[nombre]) {
    const nueva = await gmail<{ id: string }>("labels", {
      method: "POST",
      body: { name: nombre, labelListVisibility: "labelShow", messageListVisibility: "show" },
    });
    idsEtiquetas[nombre] = nueva.id;
  }
  return idsEtiquetas[nombre];
}

export async function etiquetar(messageId: string, ...claves: Etiqueta[]) {
  const unicas = Array.from(new Set<Etiqueta>(claves.concat("visto")));
  const addLabelIds = await Promise.all(unicas.map(idDeEtiqueta));
  await gmail(`messages/${messageId}/modify`, { method: "POST", body: { addLabelIds } });
}

/* ── Leer un correo ────────────────────────────────────────────────────── */

interface Parte {
  mimeType?: string;
  body?: { data?: string };
  parts?: Parte[];
  headers?: { name: string; value: string }[];
}
interface MensajeGmail {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate: string;
  payload: Parte;
}

export interface Correo {
  id: string;
  threadId: string;
  nombre: string | null;
  email: string;
  asunto: string;
  messageId: string | null;
  references: string | null;
  fecha: Date;
  /** Lo que escribió la persona, sin el correo citado. */
  texto: string;
  /** Comienzo del correo que cita (muchas veces, un masivo nuestro). */
  citado: string;
  etiquetas: string[];
  headers: Record<string, string>;
}

export const decodificar = (data = "") => Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

export function htmlATexto(html: string) {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<blockquote[\s\S]*$/i, "\n[CITA]\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[͏​-‍­]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function cuerpo(p: Parte): string {
  const buscar = (x: Parte, tipo: string): string | null => {
    if (x.mimeType === tipo && x.body?.data) return decodificar(x.body.data);
    for (const h of x.parts || []) {
      const r = buscar(h, tipo);
      if (r) return r;
    }
    return null;
  };
  const plano = buscar(p, "text/plain");
  if (plano) return plano.replace(/\r/g, "");
  const html = buscar(p, "text/html");
  return html ? htmlATexto(html) : "";
}

/** Corta donde empieza el correo citado ("El lun, 3 nov … escribió:", "> …", "De: …"). */
export function separarCita(texto: string): { propio: string; citado: string } {
  const lineas = texto.split("\n");
  const i = lineas.findIndex((l, k) => {
    const t = l.trim();
    const anterior = (lineas[k - 1] || "").trim();
    return (
      /^\[CITA\]$/.test(t) ||
      /^>/.test(t) ||
      /^(El|On) .{4,160}(escribió|escribi[oó]|wrote)\s*:?\s*$/i.test(t) ||
      // "El lun, 9 nov 2026 11:02, Alimin\nBienes Raíces <…> escribió:"
      (/^(El|On) .{4,120}$/.test(anterior) && /(escribió|escribi[oó]|wrote)\s*:\s*$/i.test(t)) ||
      /^-{2,}\s*(Original Message|Mensaje original|Forwarded)/i.test(t) ||
      /^(De|From)\s*:\s*.+(@|<)/i.test(t) ||
      /^(Enviado desde mi|Sent from my|Obtener Outlook|Get Outlook|Yahoo Mail:)/i.test(t)
    );
  });
  // "El … escribió:" a veces viene partido en dos líneas.
  let corte = i;
  if (corte > 0 && /^(El|On) /.test(lineas[corte - 1].trim()) && !/^(El|On) /.test(lineas[corte].trim()) && /escribi|wrote/i.test(lineas[corte])) corte--;
  const propio = (corte >= 0 ? lineas.slice(0, corte) : lineas).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const citado = (corte >= 0 ? lineas.slice(corte) : [])
    .join(" ")
    .replace(/^>+\s?/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return { propio, citado };
}

export function leerRemitente(valor: string): { nombre: string | null; email: string } {
  const m = valor.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  const email = (m ? m[2] : valor).trim().toLowerCase();
  const nombre = (m ? m[1] : "").trim() || null;
  return { nombre: nombre && !nombre.includes("@") ? nombre.slice(0, 80) : null, email };
}

/** Cabecera con acentos codificados ("=?UTF-8?B?…?=") → texto. Si ya viene en texto, igual. */
export function decodificarCabecera(valor: string) {
  return valor
    .replace(/(\?=)\s+(=\?)/g, "$1$2")
    .replace(/=\?[^?]+\?([bq])\?([^?]*)\?=/gi, (_, tipo: string, dato: string) =>
      tipo.toLowerCase() === "b"
        ? Buffer.from(dato, "base64").toString("utf8")
        : Buffer.from(dato.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (__, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8")
    );
}

/**
 * ¿El correo salió a nombre de Ali? Respuestas, recordatorios y avisos de
 * visita llevan "Ali · Equipo Alimin"; lo que el equipo escribe a mano sale
 * como "Alimin Inmobiliaria", y desde el CRM web, con el nombre de la persona.
 */
export function loMandoAli(from: string) {
  return decodificarCabecera(from).toLowerCase().includes(NOMBRE_REMITENTE.toLowerCase());
}

async function leerCorreo(id: string): Promise<Correo> {
  const m = await gmail<MensajeGmail>(`messages/${id}?format=full`);
  const headers: Record<string, string> = {};
  for (const h of m.payload.headers || []) headers[h.name.toLowerCase()] = h.value;
  const { nombre, email } = leerRemitente(headers.from || "");
  const { propio, citado } = separarCita(cuerpo(m.payload));
  return {
    id: m.id,
    threadId: m.threadId,
    nombre,
    email,
    asunto: (headers.subject || "").trim(),
    messageId: headers["message-id"] || null,
    references: headers.references || null,
    fecha: new Date(Number(m.internalDate)),
    texto: propio.slice(0, 4000),
    citado: citado.slice(0, 400),
    etiquetas: m.labelIds || [],
    headers,
  };
}

/* ── Clasificación sin IA ──────────────────────────────────────────────── */

/** Asuntos y textos de sistemas que contestan solos sin declararlo en las cabeceras (Banchile Pagos, 23-12-2026). */
const ASUNTO_AUTOMATICO =
  /^(acus[eo] (de )?recibo|confirmaci[oó]n de (recepci[oó]n|recibo)|(hemos )?recib(imos|ido) (tu|su) (mensaje|correo|solicitud|consulta)|\[?ticket\b.{0,12}\d+)/i;
const TEXTO_AUTOMATICO =
  /\beste (es un )?(correo|mensaje|e-?mail)( electr[oó]nico)? (es |fue |ha sido )?(generado |enviado |una respuesta )?(de (forma|manera) )?autom[aá]tic|\bno (responda|respondas|responder|conteste|contestar)( a)? est[ea] (correo|mensaje|e-?mail|casilla|direcci[oó]n)|\b(do not|don't) reply to this|\bthis is an automat/i;

/** Por qué un correo no es de una persona (o no hay que tocarlo). null si hay que atenderlo. */
export function motivoDeRuido(c: Pick<Correo, "email" | "asunto" | "texto" | "etiquetas" | "headers">): string | null {
  const h = c.headers;
  if (c.email.endsWith("@aliminspa.cl")) return "es nuestro";
  if (/(^|[._-])(no-?reply|noreply|do-?not-?reply|mailer-daemon|postmaster|bounce[s]?|notifications?|notificaciones|complaints|alerts?)([._+-]|@)/i.test(c.email)) {
    return "remitente automático";
  }
  if (h["auto-submitted"] && !/^no$/i.test(h["auto-submitted"].trim())) return "respuesta automática";
  // Remitente vacío o "multipart/report": rebotes, acuses de lectura y contestadores.
  if (/^\s*<\s*>\s*$/.test(h["return-path"] || "") || /^multipart\/report/i.test(h["content-type"] || "")) return "respuesta automática";
  if (h["x-autoreply"] || h["x-autorespond"] || h["x-autoresponder"] || /^(bulk|list|junk)$/i.test((h.precedence || "").trim())) return "envío masivo o automático";
  if (h["list-unsubscribe"] || h["list-id"]) return "boletín";
  if (c.etiquetas.some((e) => ["SPAM", "TRASH", "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_UPDATES", "CATEGORY_FORUMS"].includes(e))) {
    return "promoción, red social o aviso";
  }
  if (/^(aceptada|rechazada|aceptado|rechazado|invitaci[oó]n|invitation|accepted|declined|updated invitation|tentative)\b/i.test(c.asunto)) return "Calendar";
  if (/^(respuesta autom[aá]tica|automatic reply|auto(matic)?[ -]?reply|fuera de la oficina|out of office|delivery status notification|undeliverable|no se ha podido entregar)/i.test(c.asunto)) {
    return "respuesta automática";
  }
  if (ASUNTO_AUTOMATICO.test(c.asunto) || TEXTO_AUTOMATICO.test(c.texto)) return "respuesta automática";
  // Un 👍 de Gmail llega como un correo más ("👍 Ana reaccionó a través de Gmail"): no se contesta.
  if (c.texto.length < 250 && /(reaccion[oó] a trav[eé]s de|reacted via) gmail/i.test(c.texto)) return "reacción de Gmail";
  if (!c.texto.trim()) return "sin texto propio";
  return null;
}

const BAJA =
  /(no|ya no) (me )?(env[ií]en|env[ií]e|manden|mande|sigan (enviando|mandando))|no quiero (recibir )?m[aá]s|no (quiero|deseo) (seguir )?recibi|d[ae]r?(me)? de baja|desuscrib|unsubscribe|s[aá]quen(me)? de|eliminen mi (correo|mail)|dejen de (enviar|mandar|escribir)|ese sue[nñ]o ya fue/i;

/** Pide que no le escriban más (y no trae una pregunta ni un teléfono). */
export function pideBaja(texto: string) {
  const t = texto.trim();
  return t.length < 500 && BAJA.test(t) && !t.includes("?") && !detectarContacto([t]).telefono;
}

/** Correos de personas: si el dominio no es uno de estos, escribe una empresa o institución. */
const CORREO_PERSONAL = /@((gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|icloud|me|mac|proton|protonmail|aol|gmx|vtr)\.[a-z.]+)$/i;
export const esCorreoPersonal = (email: string) => CORREO_PERSONAL.test(email);

/** Responde a un recordatorio o aviso de visita (asuntos de recordatorioVisita.ts y visitaAsesor.ts). */
export const respondeAvisoDeVisita = (asunto: string) => /^((re|rv|fwd?)\s*:\s*)*(tu visita a |te esperamos hoy)/i.test(asunto.trim());

/** Para comparar dos correos de un robot: sin números (folio, fecha) ni signos. */
export const huella = (t: string) => t.toLowerCase().replace(/[^a-záéíóúüñ]+/g, " ").trim().slice(0, 600);

/** El mismo texto largo que ya mandó antes. Uno corto ("Confirmo", "Sí") lo repite cualquiera. */
export function esTextoRepetido(texto: string, anteriores: string[]) {
  const h = huella(texto);
  return h.length > 60 && anteriores.some((a) => huella(a) === h);
}

/* ── Mandar el correo (o dejarlo de borrador) ─────────────────────────── */

export const palabra = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);
export const base64Url = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const lineas76 = (b64: string) => b64.match(/.{1,76}/g)?.join("\r\n") ?? "";

export function armarMime(p: { para: string; asunto: string; inReplyTo: string | null; references: string | null; html: string; texto: string }) {
  const limite = `alimin_${Date.now().toString(36)}`;
  const asunto = /^re:/i.test(p.asunto) ? p.asunto : `Re: ${p.asunto || "Su consulta"}`;
  const referencias = [p.references, p.inReplyTo].filter(Boolean).join(" ").trim();
  return [
    `From: ${palabra(NOMBRE_REMITENTE)} <${BUZON}>`,
    `To: ${p.para}`,
    `Subject: ${palabra(asunto)}`,
    ...(p.inReplyTo ? [`In-Reply-To: ${p.inReplyTo}`] : []),
    ...(referencias ? [`References: ${referencias}`] : []),
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${limite}"`,
    "",
    `--${limite}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    lineas76(Buffer.from(p.texto, "utf8").toString("base64")),
    `--${limite}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    lineas76(Buffer.from(p.html, "utf8").toString("base64")),
    `--${limite}--`,
    "",
  ].join("\r\n");
}

/** Responde en el mismo hilo (o deja el borrador). Devuelve el id de Gmail. */
async function responderHilo(c: Correo, texto: string, documentos: Adjunto[], modo: ModoAliCorreo): Promise<string> {
  const para = c.nombre ? `${palabra(c.nombre.replace(/[<>"]/g, ""))} <${c.email}>` : c.email;
  const raw = base64Url(
    armarMime({ para, asunto: c.asunto, inReplyTo: c.messageId, references: c.references, html: correoHtml(texto, documentos), texto: correoTexto(texto, documentos) })
  );
  if (modo === "envio") {
    const r = await gmail<{ id: string }>("messages/send", { method: "POST", body: { raw, threadId: c.threadId } });
    return r.id;
  }
  const r = await gmail<{ id: string }>("drafts", { method: "POST", body: { message: { raw, threadId: c.threadId } } });
  return r.id;
}

/* ── Postventa ─────────────────────────────────────────────────────────── */

function saludo(nombre: string | null) {
  const hora = Number(new Date().toLocaleString("en-US", { timeZone: "America/Santiago", hour: "numeric", hour12: false })) % 24;
  const s = hora < 12 ? "Buen día" : hora < 20 ? "Buenas tardes" : "Buenas noches";
  const pila = (nombre || "").split(/\s+/)[0];
  return pila ? `${s}, ${pila.charAt(0).toUpperCase()}${pila.slice(1).toLowerCase()}:` : `${s}:`;
}

/** Trozos de las respuestas fijas: con ellos se sabe si ya se mandaron (yaMandoFija). */
const FRASE_POSTVENTA = "nuestra área de postventa";
const FRASE_COMERCIAL = "Ya avisamos a nuestro equipo comercial, que revisará su propuesta";
/** El mensaje que se mandaba hasta el 25-12-2026: quien lo recibió también queda marcado. */
const FRASE_COMERCIAL_ANTERIOR = "Ya la compartí con nuestro equipo comercial, que la revisará";

/** Respuesta fija y cordial: no promete plazos ni soluciones (eso lo ve postventa). */
export function respuestaPostventa(nombre: string | null) {
  return [
    saludo(nombre),
    "Le escribe Ali, del equipo de Alimin. Muchas gracias por escribirnos y por contarnos su caso.",
    `Ya derivé su mensaje a ${FRASE_POSTVENTA}, que lo revisará y se pondrá en contacto con usted.`,
    "Quedo atento a cualquier consulta.",
  ].join("\n\n");
}

/** Aviso al grupo "MKT | Alimin". Sin correo ni teléfono del cliente: el detalle está en Gmail. */
/**
 * Respuesta fija a quien quiere hacer negocios con Alimin: no promete nada ni
 * invita a seguir escribiendo (texto aprobado por Nicolás, 25-12-2026).
 */
export function respuestaComercial(nombre: string | null) {
  return [
    saludo(nombre),
    "Le escribe Ali, del equipo de Alimin. Gracias por escribirnos.",
    `${FRASE_COMERCIAL}. Si hay interés, se pondrán en contacto con usted por este medio.`,
    "Saludos cordiales.",
  ].join("\n\n");
}

/** Mensaje al grupo "MKT | Alimin" (o ALI_CORREO_GRUPO). Nunca lanza. */
async function avisarMkt(texto: string) {
  const url = process.env.EVOLUTION_API_URL?.replace(/\/+$/, "");
  const apiKey = process.env.EVOLUTION_API_KEY;
  if (!url || !apiKey) return;
  await enviarAlGrupo(texto, {
    url,
    apiKey,
    instancia: process.env.EVOLUTION_INSTANCE || "nico",
    grupo: process.env.ALI_CORREO_GRUPO || GRUPO_MKT,
    desde: new Date(),
  }).catch((e) => console.error("[ali-correo] No salió el aviso al grupo MKT:", e));
}

/** ¿La misma persona escribió otro correo después de este? (para responder solo el más nuevo) */
async function hayCorreoMasNuevo(c: Correo): Promise<boolean> {
  const q = `from:${c.email} -in:sent -in:drafts after:${Math.floor(c.fecha.getTime() / 1000)}`;
  const r = await gmail<{ messages?: { id: string }[] }>(`messages?maxResults=5&q=${encodeURIComponent(q)}`);
  const otros = (r.messages || []).filter((m) => m.id !== c.id);
  if (!otros.length) return false;
  // after: es por segundo; se confirma con la fecha real de cada uno. Lo que
  // Ali va a ignorar (respuesta automática, 👍 de Gmail) no cuenta como "correo
  // más nuevo": si contara, la consulta de antes quedaría sin respuesta.
  for (const m of otros) {
    const x = await leerCorreo(m.id);
    if (x.fecha.getTime() > c.fecha.getTime() && !motivoDeRuido(x)) return true;
  }
  return false;
}

/**
 * Escribió alguien con quien Ali está en pausa (le respondió una persona desde
 * el CRM web): aviso al grupo MKT y push a su asesor, si tiene uno.
 */
async function avisarCorreoEnPausa(c: Correo, leadId: string | null, pausadaPor: string | null) {
  await avisarMkt(
    [
      "📨 *Correo de un contacto con Ali en pausa · bienesraices@*",
      "",
      `*De:* ${c.nombre || "(sin nombre)"}`,
      `*Asunto:* ${c.asunto || "(sin asunto)"}`,
      `*Escribió:* ${c.texto.replace(/\s+/g, " ").slice(0, 300)}`,
      "",
      `Ali no le responde porque está en pausa con este contacto${pausadaPor ? ` (la pausó ${pausadaPor})` : ""}.`,
      "📂 Respóndele desde el CRM web: Correo bienesraices → Ali → *Ali en pausa*.",
    ].join("\n")
  );
  if (!leadId) return;
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { assignedToId: true } });
  if (lead?.assignedToId && lead.assignedToId !== DUENO_MIENTRAS_ALI) {
    await avisarAsesorDelLead(leadId, "volvió a escribir a bienesraices@ y Ali está en pausa: respóndele tú");
  }
}

/**
 * Ali no logró responder y el correo queda en "Ali/Revisar". Antes solo quedaba
 * la etiqueta: el 20-12-2026 alguien preguntó 10 cosas para comprar en Lomas
 * del Mar y pasó 5 días sin respuesta.
 */
async function avisarSinRespuesta(c: Correo) {
  await avisarMkt(
    [
      "⚠️ *Ali no pudo responder un correo · bienesraices@*",
      "",
      `*De:* ${c.nombre || "(sin nombre)"}`,
      `*Asunto:* ${c.asunto || "(sin asunto)"}`,
      `*Escribió:* ${c.texto.replace(/\s+/g, " ").slice(0, 300)}`,
      "",
      "📂 Respóndele desde el CRM web: Correo bienesraices → Ali → *Para revisar*.",
    ].join("\n")
  );
}

/** Aviso al grupo "MKT | Alimin" de un correo comercial (nunca al grupo de leads). */
async function avisarComercial(c: Correo, resumen: string | null, modo: ModoAliCorreo, yaRespondido = false) {
  const url = process.env.EVOLUTION_API_URL?.replace(/\/+$/, "");
  const apiKey = process.env.EVOLUTION_API_KEY;
  if (!url || !apiKey) return;
  const texto = [
    "💼 *Correo comercial · bienesraices@*",
    "",
    `*De:* ${c.nombre || "(sin nombre)"}`,
    `*Asunto:* ${c.asunto || "(sin asunto)"}`,
    `*Qué propone:* ${(resumen || c.texto).replace(/\s+/g, " ").slice(0, 400)}`,
    "",
    yaRespondido
      ? "✋ Volvió a escribir (esta persona o alguien de su empresa). Ali ya mandó el mensaje comercial y no responde más: si hay interés, contéstenle ustedes. Este aviso sale una vez al día."
      : modo === "envio"
      ? "🤖 Ali le respondió que el equipo comercial revisará su propuesta y no le escribirá más. No se asignó a ningún asesor."
      : "🤖 Ali dejó un borrador en Gmail (falta enviarlo). No se asignó a ningún asesor.",
    `📂 En el CRM web: Correo bienesraices → Ali → *Comercial*.`,
  ].join("\n");
  await enviarAlGrupo(texto, {
    url,
    apiKey,
    instancia: process.env.EVOLUTION_INSTANCE || "nico",
    grupo: process.env.ALI_CORREO_GRUPO || GRUPO_MKT,
    desde: new Date(),
  }).catch((e) => console.error("[ali-correo] No salió el aviso comercial al grupo MKT:", e));
}

async function avisarPostventa(c: Correo, resumen: string | null, modo: ModoAliCorreo, yaRespondido = false) {
  const url = process.env.EVOLUTION_API_URL?.replace(/\/+$/, "");
  const apiKey = process.env.EVOLUTION_API_KEY;
  if (!url || !apiKey) return;
  const texto = [
    "📨 *Correo para postventa · bienesraices@*",
    "",
    `*Cliente:* ${c.nombre || "(sin nombre)"}`,
    `*Asunto:* ${c.asunto || "(sin asunto)"}`,
    `*Qué pide:* ${(resumen || c.texto).replace(/\s+/g, " ").slice(0, 350)}`,
    "",
    yaRespondido
      ? "✋ Volvió a escribir. Ali ya le había dicho que su caso pasó a postventa y no se lo repite: falta que postventa le responda."
      : modo === "envio"
      ? "🤖 Ali ya le respondió que su caso pasa a postventa."
      : "🤖 Ali dejó en Gmail un borrador que dice que su caso pasa a postventa (falta enviarlo).",
    `📂 Está en Gmail de ${BUZON} con la etiqueta *Ali/Postventa*.`,
  ].join("\n");
  await enviarAlGrupo(texto, {
    url,
    apiKey,
    instancia: process.env.EVOLUTION_INSTANCE || "nico",
    grupo: process.env.ALI_CORREO_GRUPO || GRUPO_MKT,
    desde: new Date(),
  }).catch((e) => console.error("[ali-correo] No salió el aviso de postventa al grupo MKT:", e));
}

/* ── Ali (sitio) ───────────────────────────────────────────────────────── */

interface RespuestaAli {
  burbujas: string[];
  contacto: { nombre: string | null; telefono: string | null; email: string | null; interes: string | null } | null;
  derivacion: { motivo: string; resumen: string } | null;
  visita: { proyecto: string; fecha: string; hora: string; resumen?: string | null } | null;
  documentos: { nombre: string; url: string; tipo?: string }[];
  intencion: { tipo: string; resumen?: string } | null;
}

async function pedirAli(cuerpo: unknown): Promise<RespuestaAli> {
  const base = (process.env.ALI_SITIO_URL || "https://aliminspa.cl").replace(/\/+$/, "");
  const res = await fetch(`${base}/api/ali/redes`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ia-secret": process.env.IA_SECRET as string },
    body: JSON.stringify(cuerpo),
    // Un correo con muchas preguntas tarda más que un chat (Cloudflare corta a los 100 s).
    signal: AbortSignal.timeout(95_000),
  });
  if (!res.ok) throw new Error(`El sitio respondió ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const d = (await res.json()) as Partial<RespuestaAli>;
  const enSitio = (u: string) => (/^https?:\/\//.test(u) ? u : `${base}${u.startsWith("/") ? "" : "/"}${u}`);
  return {
    burbujas: Array.isArray(d.burbujas) ? d.burbujas.filter((b) => typeof b === "string" && b.trim()) : [],
    contacto: d.contacto ?? null,
    derivacion: d.derivacion ?? null,
    visita: d.visita ?? null,
    documentos: Array.isArray(d.documentos)
      ? d.documentos.filter((x) => x && typeof x.url === "string" && typeof x.nombre === "string").map((x) => ({ ...x, url: enSitio(x.url) }))
      : [],
    intencion: d.intencion && typeof d.intencion.tipo === "string" ? d.intencion : null,
  };
}

/* ── CRM ───────────────────────────────────────────────────────────────── */

async function conversacionDe(c: Correo) {
  const psid = `correo:${c.email}`;
  const conv = await prisma.conversation.upsert({
    where: { psid },
    create: { psid, platform: CORREO_PLATFORM, metaName: c.nombre },
    update: c.nombre ? { metaName: c.nombre } : {},
  });
  if (!conv.leadId) {
    const lead = await prisma.lead.findUnique({ where: { email: c.email }, select: { id: true } });
    if (lead) return prisma.conversation.update({ where: { id: conv.id }, data: { leadId: lead.id } });
  }
  return conv;
}

async function guardarDelCliente(conversationId: string, c: Correo) {
  await prisma.message.create({
    data: { conversationId, text: c.texto.slice(0, 4000), senderType: "meta", sourceType: "DIRECT", sourceId: c.id, postContent: c.asunto || null },
  });
  await prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
}

async function guardarDeAli(conversationId: string, texto: string, gmailId: string, modo: ModoAliCorreo) {
  if (modo === "envio") {
    await prisma.message.create({ data: { conversationId, text: texto, senderType: ALI_SENDER, sourceType: "DIRECT", sourceId: gmailId } });
  } else {
    await anotar(conversationId, `📝 Ali dejó este borrador en Gmail (falta enviarlo):\n${texto}`.slice(0, 4000));
  }
}

async function darDeBaja(email: string) {
  try {
    await prisma.$executeRaw`UPDATE "Lead" SET "emailEnabled" = false WHERE lower(email) = ${email}`;
  } catch (error) {
    console.error(`[ali-correo] No se pudo dar de baja ${email} (¿existe la columna emailEnabled?):`, error);
  }
}

/** ¿Alguien del equipo (no Ali) respondió este hilo después del correo, o poco antes? */
async function estadoDelHilo(c: Correo): Promise<"respondido" | "persona" | "libre"> {
  const hilo = await gmail<{ messages: MensajeGmail[] }>(`threads/${c.threadId}?format=metadata&metadataHeaders=From`);
  const nuestros = (hilo.messages || []).filter((m) => {
    const de = (m.payload.headers || []).find((h) => h.name.toLowerCase() === "from")?.value || "";
    return de.toLowerCase().includes(BUZON) && !(m.labelIds || []).includes("DRAFT");
  });
  const fecha = (m: MensajeGmail) => Number(m.internalDate);
  if (nuestros.some((m) => fecha(m) > c.fecha.getTime())) return "respondido";
  const ultimo = nuestros.sort((a, b) => fecha(b) - fecha(a))[0];
  // Una persona respondió hace poco (contando desde ahora): Ali no se mete. Si
  // ya pasó más de un día y el cliente quedó sin respuesta, lo toma Ali.
  if (!ultimo || Date.now() - fecha(ultimo) > PERSONA_ATENDIENDO_MS) return "libre";
  // Lo último nuestro salió a nombre de Ali: sigue Ali. Los recordatorios y
  // avisos de visita no se guardan en el CRM como mensaje, y por eso se tomaban
  // por escritos por una persona: del 3 al 25-12-2026 nadie que contestó un
  // aviso de visita recibió respuesta (Patricia: "Imposible, hay que reagendar").
  const de = (ultimo.payload.headers || []).find((h) => h.name.toLowerCase() === "from")?.value || "";
  if (loMandoAli(de)) return "libre";
  const deAli = await prisma.message.findFirst({ where: { sourceId: ultimo.id, senderType: ALI_SENDER }, select: { id: true } });
  return deAli ? "libre" : "persona";
}

/* ── Frenos: que Ali no quede conversando con un robot ─────────────────── */

const hace = (ms: number) => new Date(Date.now() - ms);

/** ¿Ali ya le mandó esta respuesta fija a la misma dirección dentro del plazo? */
async function yaMandoFija(conversationId: string, frase: string, plazoMs: number) {
  const m = await prisma.message.findFirst({
    where: { conversationId, senderType: ALI_SENDER, sourceType: "DIRECT", text: { contains: frase }, createdAt: { gt: hace(plazoMs) } },
    select: { id: true },
  });
  return Boolean(m);
}

/** Anota en la ficha y dice si todavía corresponde avisar al grupo (MAX_AVISOS_DIA por dirección). */
async function anotarYVerSiAvisa(conversationId: string, nota: string, maximo = MAX_AVISOS_DIA): Promise<boolean> {
  const marca = "📣 ";
  const hoy = await prisma.message.count({
    where: { conversationId, sourceType: "EVENTO", text: { startsWith: marca }, createdAt: { gt: hace(DIA_MS) } },
  });
  const avisa = hoy < maximo;
  await anotar(conversationId, `${avisa ? marca : ""}${nota}${avisa ? " Aviso enviado al grupo MKT | Alimin." : " (Sin aviso al grupo: ya van varios hoy.)"}`);
  return avisa;
}

/** Deja la dirección marcada como comercial: Ali no le vuelve a responder. */
const marcarComercial = (conversationId: string) => pausarAli(conversationId, COMERCIAL, "correo comercial: ya recibió el mensaje fijo o es de esa misma empresa");

/**
 * ¿Otra persona de la misma empresa ya está marcada como comercial? No aplica a
 * correos personales (Gmail, Hotmail…), a quien ya es lead (puede querer
 * comprar) ni a quien el equipo le reactivó Ali.
 */
async function empresaComercial(conv: { id: string; leadId: string | null }, email: string): Promise<boolean> {
  if (conv.leadId || esCorreoPersonal(email)) return false;
  await asegurarTablaPausas();
  const dominio = email.split("@")[1] || "";
  const filas = await prisma.$queryRaw<{ n: number }[]>`
    SELECT 1 AS n FROM public.ali_pausas p JOIN "Conversation" c ON c.id = p.conversation_id
     WHERE p.pausada_por = ${COMERCIAL} AND c.platform = ${CORREO_PLATFORM}
       AND split_part(c.psid, '@', 2) = ${dominio} LIMIT 1`;
  if (!filas.length) return false;
  const reactivada = await prisma.message.findFirst({
    where: { conversationId: conv.id, sourceType: "EVENTO", text: { startsWith: "▶️" } },
    select: { id: true },
  });
  return !reactivada;
}

let comercialesPreviosListos = false;

/**
 * Marca a quienes ya recibieron el mensaje comercial antes de que existiera la
 * marca (VGP, Rappi, Banchile…). Corre una vez al arrancar; respeta a quien el
 * equipo haya reactivado.
 */
async function marcarComercialesPrevios() {
  if (comercialesPreviosListos) return;
  const convs = await prisma.conversation.findMany({
    where: {
      platform: CORREO_PLATFORM,
      messages: {
        some: { senderType: ALI_SENDER, OR: [{ text: { contains: FRASE_COMERCIAL } }, { text: { contains: FRASE_COMERCIAL_ANTERIOR } }] },
        none: { sourceType: "EVENTO", text: { startsWith: "▶️" } },
      },
    },
    select: { id: true },
  });
  let n = 0;
  for (const c of convs) if (await marcarComercial(c.id)) n++;
  comercialesPreviosListos = true;
  if (n) console.log(`[ali-correo] ${n} contactos comerciales anteriores quedaron marcados: Ali no les responde más.`);
}

/** Motivo para frenar (texto repetido o demasiadas respuestas), o null si se puede responder. */
async function motivoDeFreno(conversationId: string, c: Correo): Promise<string | null> {
  // Si alguien reactivó a Ali, se cuenta desde ahí.
  const reactivada = await prisma.message.findFirst({
    where: { conversationId, sourceType: "EVENTO", text: { startsWith: "▶️" } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const respuestas = (ms: number) => {
    const desde = hace(ms);
    return prisma.message.count({
      where: {
        conversationId,
        senderType: ALI_SENDER,
        sourceType: "DIRECT",
        createdAt: { gt: reactivada && reactivada.createdAt > desde ? reactivada.createdAt : desde },
      },
    });
  };
  const dia = await respuestas(DIA_MS);
  if (dia >= MAX_RESPUESTAS_DIA) return `Ali ya le respondió ${dia} correos en 24 horas`;
  const semana = await respuestas(7 * DIA_MS);
  if (semana >= MAX_RESPUESTAS_SEMANA) return `Ali ya le respondió ${semana} correos en 7 días`;
  if (semana > 0) {
    const suyos = await prisma.message.findMany({
      where: {
        conversationId,
        senderType: "meta",
        sourceId: { not: c.id },
        createdAt: { gt: reactivada && reactivada.createdAt > hace(7 * DIA_MS) ? reactivada.createdAt : hace(7 * DIA_MS) },
      },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { text: true },
    });
    if (esTextoRepetido(c.texto, suyos.map((m) => m.text))) return "llegó otra vez el mismo texto que Ali ya respondió";
  }
  return null;
}

/**
 * Una empresa con la que el equipo ya se está escribiendo a mano (el banco, un
 * proveedor): lo suyo es para esa persona, no para Ali. Banchile Pagos,
 * 23-12-2026: Nicolás les pidió una certificación y Ali les contestó "gracias
 * por su propuesta". Los correos personales no entran: ahí puede haber un cliente.
 */
async function conversaConElEquipo(email: string): Promise<boolean> {
  if (esCorreoPersonal(email)) return false;
  const r = await gmail<{ messages?: { id: string }[] }>(`messages?maxResults=10&q=${encodeURIComponent(`in:sent to:${email} newer_than:30d`)}`);
  for (const m of r.messages || []) {
    const x = await gmail<MensajeGmail>(`messages/${m.id}?format=metadata&metadataHeaders=From`);
    const de = (x.payload.headers || []).find((h) => h.name.toLowerCase() === "from")?.value || "";
    if (!loMandoAli(de)) return true;
  }
  return false;
}

/* ── Atender un correo ─────────────────────────────────────────────────── */

const TIPOS_POSTVENTA = ["postventa", "reclamo"];

export async function atenderCorreo(id: string, modo = modoAliCorreo()): Promise<string> {
  const c = await leerCorreo(id);

  const ruido = motivoDeRuido(c);
  if (ruido) {
    await etiquetar(c.id, "ignorado");
    return `ignorado (${ruido})`;
  }
  // Ya guardado en una pasada anterior: si Ali alcanzó a hacer algo después, listo;
  // si esa pasada falló a medio camino, se sigue sin guardarlo de nuevo. Las
  // notas internas también llevan a Ali como autora y no cuentan: con "Ali no
  // pudo escribir la respuesta" el correo se daba por atendido (25-12-2026).
  // El borrador sí: queda como nota "📝".
  const previo = await prisma.message.findFirst({ where: { sourceId: c.id, senderType: "meta" }, select: { conversationId: true, createdAt: true } });
  if (previo) {
    const hecho = await prisma.message.findFirst({
      where: {
        conversationId: previo.conversationId,
        senderType: ALI_SENDER,
        createdAt: { gt: previo.createdAt },
        OR: [{ sourceType: { not: "EVENTO" } }, { text: { startsWith: "📝" } }],
      },
      select: { id: true },
    });
    if (hecho) {
      await etiquetar(c.id);
      return "ya estaba atendido en el CRM";
    }
  }
  const hilo = await estadoDelHilo(c);
  if (hilo !== "libre") {
    await etiquetar(c.id);
    return hilo === "respondido" ? "ya respondido por el equipo" : "lo atiende una persona";
  }

  const conv = await conversacionDe(c);
  if (!previo) await guardarDelCliente(conv.id, c);

  // La misma persona escribió otra vez después (otro hilo o el mismo): este
  // queda guardado en el CRM, para que Ali lo lea, y se responde solo el más
  // nuevo. Antes MarEst recibió dos respuestas seguidas a dos correos viejos (30-11-2026).
  if (await hayCorreoMasNuevo(c)) {
    await etiquetar(c.id);
    return "guardado: hay un correo más nuevo de la misma persona";
  }

  // Alguien respondió desde el CRM web y dejó a Ali en pausa con este contacto
  // (Nicolás, 29-11-2026): Ali no contesta hasta que la reactiven.
  const pausa = await pausaDe(conv.id);

  // Comercial que vuelve a escribir (o alguien de su empresa): silencio. No
  // pasa por la IA, así que un segundo correo no puede leerse como una compra.
  if (pausa?.pausadaPor === COMERCIAL || (!pausa && (await empresaComercial(conv, c.email)))) {
    if (!pausa) await marcarComercial(conv.id);
    if (await anotarYVerSiAvisa(conv.id, "💼 Volvió a escribir un contacto comercial: Ali no responde.", AVISOS_COMERCIAL_DIA)) {
      await avisarComercial(c, null, modo, true);
    }
    if (conv.leadId && respondeAvisoDeVisita(c.asunto)) {
      await avisarAsesorDelLead(conv.leadId, `respondió al aviso de su visita: "${c.texto.replace(/\s+/g, " ").slice(0, 140)}"`);
    }
    await etiquetar(c.id, "comercial");
    return "comercial marcado: Ali no responde";
  }

  if (pausa) {
    // Nadie se enteraba (solo quedaba la etiqueta): aviso al grupo MKT y push al
    // asesor del lead. Si la pausó el freno, puede ser un robot: con tope de avisos.
    if (pausa.pausadaPor !== FRENO || (await anotarYVerSiAvisa(conv.id, "Volvió a escribir con Ali en pausa."))) {
      await avisarCorreoEnPausa(c, conv.leadId, pausa.pausadaPor);
    }
    await etiquetar(c.id, "pausada");
    return "Ali en pausa con este contacto";
  }

  if (pideBaja(c.texto)) {
    await darDeBaja(c.email);
    await anotar(conv.id, "🚫 Pidió por correo no recibir más correos: quedó dado de baja de los masivos.");
    await etiquetar(c.id, "baja");
    return "baja";
  }

  // Freno anti-bucle: del otro lado responde un robot, o alguien insiste sin
  // parar. Ali se detiene (no vuelve sola) y el equipo recibe un aviso.
  const freno = await motivoDeFreno(conv.id, c);
  if (freno) {
    await pausarAli(conv.id, FRENO, `${freno}: puede ser un correo automático`);
    if (await anotarYVerSiAvisa(conv.id, `Freno anti-bucle: ${freno}.`)) {
      await avisarMkt(
        [
          "🛑 *Ali se detuvo con un correo · bienesraices@*",
          "",
          `*De:* ${c.nombre || "(sin nombre)"}`,
          `*Asunto:* ${c.asunto || "(sin asunto)"}`,
          `*Por qué:* ${freno}. Puede ser un correo automático.`,
          "",
          "📂 Si es una persona, respóndele o reactiva a Ali desde el CRM web: Correo bienesraices → Ali → *Ali en pausa*.",
        ].join("\n")
      );
    }
    await etiquetar(c.id, "pausada");
    return `freno anti-bucle (${freno})`;
  }

  if (!conv.leadId && (await conversaConElEquipo(c.email))) {
    if (await anotarYVerSiAvisa(conv.id, "Escribe una empresa con la que el equipo ya conversa: Ali no responde.")) {
      await avisarMkt(
        [
          "📨 *Correo para el equipo · bienesraices@*",
          "",
          `*De:* ${c.nombre || "(sin nombre)"}`,
          `*Asunto:* ${c.asunto || "(sin asunto)"}`,
          "",
          "Es de una empresa a la que el equipo le escribió hace poco, así que Ali no le respondió.",
          "📂 En el CRM web: Correo bienesraices → Ali → *Para revisar*.",
        ].join("\n")
      );
    }
    await etiquetar(c.id, "revisar");
    return "lo conversa el equipo";
  }

  // Lo que conversamos antes por correo, para que Ali no repita.
  const anteriores = await prisma.message.findMany({
    where: { conversationId: conv.id, sourceType: { not: "EVENTO" } },
    orderBy: { createdAt: "desc" },
    take: 12,
    select: { text: true, senderType: true, sourceType: true, createdAt: true },
  });
  const quien: Record<string, "cliente" | "ali" | "asesor"> = { meta: "cliente", [ALI_SENDER]: "ali", advisor: "asesor" };
  const mensajes: { de: "cliente" | "ali" | "asesor"; texto: string }[] = anteriores
    .reverse()
    .filter((m) => quien[m.senderType])
    .map((m) => ({ de: quien[m.senderType], texto: m.text }));
  const lead = conv.leadId ? await prisma.lead.findUnique({ where: { id: conv.leadId } }) : null;
  const nombreLead = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ") || null;
  const memoriaCrm = await memoriaDelLead(conv.id, []).catch(() => null);
  const diasSinRespuesta = Math.floor((Date.now() - c.fecha.getTime()) / 86_400_000);
  const demora =
    diasSinRespuesta >= 1
      ? `Nota: este correo llegó hace ${diasSinRespuesta === 1 ? "1 día" : `${diasSinRespuesta} días`} y nadie le respondió. Empieza (después del saludo) pidiendo disculpas por la demora en una frase.`
      : null;

  const r = await pedirAli({
    canal: "correo",
    conversacionId: conv.id,
    via: "dm",
    publicacion: [c.asunto && `Asunto: ${c.asunto}`, c.citado && `Cita: ${c.citado}`].filter(Boolean).join(" · ") || null,
    cliente: { nombre: nombreLead || c.nombre, telefono: lead?.phone || null, email: c.email },
    mensajes,
    memoria: [demora, memoriaCrm].filter(Boolean).join("\n\n") || null,
    agente: await agenteParaLead(conv.leadId),
  });
  const tipo = r.intencion?.tipo || null;

  if (tipo && TIPOS_POSTVENTA.includes(tipo)) {
    if (await yaMandoFija(conv.id, FRASE_POSTVENTA, NO_REPETIR_POSTVENTA_MS)) {
      if (await anotarYVerSiAvisa(conv.id, `🧾 Volvió a escribir por ${tipo}: Ali no repite la respuesta fija.`)) {
        await avisarPostventa(c, r.intencion?.resumen || null, modo, true);
      }
      await etiquetar(c.id, "postventa");
      return "postventa (ya respondido antes)";
    }
    const texto = respuestaPostventa(nombreLead || c.nombre);
    const gmailId = await responderHilo(c, texto, [], modo);
    await guardarDeAli(conv.id, texto, gmailId, modo);
    await anotar(conv.id, `🧾 Correo de ${tipo} → postventa. Aviso enviado al grupo MKT | Alimin.`);
    await avisarPostventa(c, r.intencion?.resumen || null, modo);
    await etiquetar(c.id, "postventa", modo === "envio" ? "respondido" : "borrador");
    return `postventa (${modo})`;
  }

  // Quiere hacer negocios con Alimin (vendernos un terreno, corredor, alianza,
  // proveedor, gerencia): Ali responde cordial, el aviso va al grupo
  // "MKT | Alimin" y NO se crea lead ni se asigna asesor (Nicolás, 30-11-2026).
  if (tipo === "comercial") {
    const texto = respuestaComercial(nombreLead || c.nombre);
    const gmailId = await responderHilo(c, texto, [], modo);
    await guardarDeAli(conv.id, texto, gmailId, modo);
    await marcarComercial(conv.id);
    await anotar(conv.id, `💼 Correo comercial (no es un comprador): no pasa a un asesor. Aviso enviado al grupo MKT | Alimin. ${r.intencion?.resumen || ""}`.trim());
    await avisarComercial(c, r.intencion?.resumen || null, modo);
    await etiquetar(c.id, "comercial", modo === "envio" ? "respondido" : "borrador");
    return `comercial (${modo})`;
  }

  if (tipo === "fuera_de_tema") {
    await anotar(conv.id, `📋 Correo fuera de tema (spam, trabajo u otro): Ali no responde. ${r.intencion?.resumen || ""}`.trim());
    await etiquetar(c.id, "revisar");
    return "fuera de tema";
  }

  // Un cliente: el lead queda en el CRM con su correo (y su teléfono si lo dejó).
  await procesarContacto(conv.id, "correo", r.contacto, [c.texto, c.email]);
  const leadId = (await prisma.conversation.findUnique({ where: { id: conv.id }, select: { leadId: true } }))?.leadId || null;

  const texto = r.burbujas.join("\n\n").trim();
  if (!texto) {
    // Un correo con muchas preguntas a veces vuelve vacío: se reintenta en la próxima pasada.
    if ((intentos.get(c.id) || 0) < MAX_INTENTOS - 1) throw new Error("Ali devolvió la respuesta vacía");
    await anotar(conv.id, "⚠️ Ali no pudo escribir la respuesta a este correo: queda para una persona.");
    await avisarSinRespuesta(c);
    await etiquetar(c.id, "revisar");
    return "sin respuesta de Ali";
  }
  const gmailId = await responderHilo(c, texto, r.documentos, modo);
  await guardarDeAli(conv.id, texto, gmailId, modo);
  await etiquetar(c.id, modo === "envio" ? "respondido" : "borrador");

  if (leadId) {
    const telefono = detectarContacto([c.texto]).telefono || r.contacto?.telefono;
    if (r.visita) {
      const cuando = `${r.visita.proyecto} el ${r.visita.fecha} a las ${r.visita.hora}`;
      await anotar(conv.id, `📅 Ali agendó por correo una visita a ${cuando}.`);
      await pasarAlAsesor(leadId, `agendó una visita a ${cuando}`, r.visita.resumen || null, { visita: true });
    } else if (r.derivacion) {
      const pasado = await pasarAlAsesor(leadId, `pidió un asesor por correo: ${r.derivacion.motivo}`, r.derivacion.resumen);
      if (!pasado) await avisarAsesorDelLead(leadId, `pidió un asesor por correo: ${r.derivacion.motivo}`);
    } else if (telefono) {
      // Dejó su teléfono: lo contacta un asesor por WhatsApp (la fuga más grande del análisis del 29-11).
      const pasado = await pasarAlAsesor(leadId, "dejó su teléfono por correo para que lo contacten");
      if (!pasado) await avisarAsesorDelLead(leadId, "dejó su teléfono por correo para que lo contacten");
    } else if (respondeAvisoDeVisita(c.asunto)) {
      // Confirma, cancela o quiere cambiar la visita: que su asesor lo sepa antes de ir.
      await avisarAsesorDelLead(leadId, `respondió al aviso de su visita: "${c.texto.replace(/\s+/g, " ").slice(0, 140)}"`);
    }
  } else if (r.derivacion) {
    await avisarAlGrupo(`🙋 *Cliente pide un asesor · Correo*\n\n*Cliente:* ${c.nombre || "(sin nombre)"}\n*Por qué:* ${r.derivacion.motivo}`);
  }
  return `respondido (${modo})`;
}

/** El lead ya era de un asesor: push a ese asesor. */
async function avisarAsesorDelLead(leadId: string, motivo: string) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { assignedToId: true, firstName: true, lastName: true } });
  if (!lead?.assignedToId || lead.assignedToId === DUENO_MIENTRAS_ALI) return;
  await createNotification({
    userId: lead.assignedToId,
    title: "📨 Tu lead escribió a bienesraices@",
    body: `${[lead.firstName, lead.lastName].filter(Boolean).join(" ") || "Cliente"} · ${motivo}`.slice(0, 300),
    leadId,
    type: "INFO",
  }).catch((e) => console.error("[ali-correo] No salió el push al asesor:", e));
}

/* ── Pasada periódica ──────────────────────────────────────────────────── */

const intentos = new Map<string, number>();
let corriendo = false;

/**
 * Desde cuándo se atienden correos: ALI_CORREO_DESDE (AAAA-MM-DD, para
 * contestar atrasados) o, si no está, desde que se conectó la cuenta.
 */
async function desde(): Promise<Date | null> {
  const env = process.env.ALI_CORREO_DESDE;
  if (env && !Number.isNaN(Date.parse(env))) return new Date(env);
  const e = await estadoConexion();
  return e.conectado && e.conectadoEl ? new Date(e.conectadoEl) : null;
}

/* ── Alerta si se cae la conexión con Gmail ─────────────────────────────── */

/**
 * Si cambian la contraseña de bienesraices@ o quitan el permiso, Gmail deja
 * de responder y Ali se calla sin que nadie lo note. Tras FALLAS_PARA_ALERTA
 * pasadas seguidas con error (una por minuto) sale un aviso al grupo MKT, como
 * máximo una vez cada 6 h, y otro cuando vuelve.
 */
const FALLAS_PARA_ALERTA = 10;
const ALERTA_CADA_MS = 6 * 60 * 60 * 1000;
let fallasGmail = 0;
let alertaEnviada = 0;

async function registrarFallaGmail(error: unknown) {
  fallasGmail++;
  if (fallasGmail < FALLAS_PARA_ALERTA || Date.now() - alertaEnviada < ALERTA_CADA_MS) return;
  alertaEnviada = Date.now();
  const base = (process.env.NEXTAUTH_URL || "https://crm.aliminlomasdelmar.com").replace(/\/+$/, "");
  await avisarMkt(
    [
      `⚠️ *Ali no puede leer el correo ${BUZON}*`,
      "",
      `Lleva ${fallasGmail} minutos sin poder entrar a Gmail, así que no está respondiendo correos.`,
      `*Error:* ${String((error as Error)?.message || error).slice(0, 200)}`,
      "",
      `Si cambió la contraseña o se quitó el permiso, hay que volver a conectar la cuenta (con sesión de administrador): ${base}/api/correo/conectar`,
    ].join("\n")
  );
}

async function registrarGmailOk() {
  if (alertaEnviada) await avisarMkt(`✅ Ali volvió a leer el correo ${BUZON} y sigue respondiendo.`);
  fallasGmail = 0;
  alertaEnviada = 0;
}

/** Corre cada pocos minutos (instrumentation.ts). Devuelve cuántos correos atendió. */
export async function revisarCorreos(): Promise<number> {
  const modo = modoAliCorreo();
  if (modo === "apagada" || corriendo || !process.env.IA_SECRET) return 0;
  corriendo = true;
  try {
    const inicio = await desde();
    if (!inicio) return 0;
    const q = `in:inbox -label:ali-visto -from:me after:${Math.floor(inicio.getTime() / 1000)}`;
    let lista: { messages?: { id: string }[] };
    try {
      lista = await gmail<{ messages?: { id: string }[] }>(`messages?maxResults=${POR_PASADA}&q=${encodeURIComponent(q)}`);
    } catch (error) {
      await registrarFallaGmail(error);
      throw error;
    }
    await registrarGmailOk();
    await marcarComercialesPrevios().catch((e) => console.error("[ali-correo] No se pudo marcar a los comerciales anteriores:", e));
    const ids = (lista.messages || []).map((m) => m.id).reverse(); // del más antiguo al más nuevo
    let n = 0;
    for (const id of ids) {
      try {
        const r = await atenderCorreo(id, modo);
        console.log(`[ali-correo] ${id}: ${r}`);
        intentos.delete(id);
        n++;
      } catch (error) {
        const k = (intentos.get(id) || 0) + 1;
        intentos.set(id, k);
        console.error(`[ali-correo] Falló el correo ${id} (intento ${k}):`, error);
        if (k >= MAX_INTENTOS) {
          await etiquetar(id, "revisar").catch(() => {});
          await leerCorreo(id).then(avisarSinRespuesta).catch(() => {});
          intentos.delete(id);
        }
      }
    }
    return n;
  } finally {
    corriendo = false;
  }
}
