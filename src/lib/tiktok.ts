import crypto from "node:crypto";
import prisma from "@/lib/prisma";

/**
 * Mensajes privados de TikTok con la Business Messaging API (Nicolás,
 * 08-12-2026). Es la API de TikTok for Business (business-api.tiktok.com), no
 * la de Login Kit que usaba sync-tiktok: la app "CRM ALIMIN" (App ID en
 * TIKTOK_APP_ID o TIKTOK_CLIENT_KEY, Secret en TIKTOK_APP_SECRET o
 * TIKTOK_CLIENT_SECRET) necesita el permiso de Business
 * Messaging, que TikTok da después de su revisión de seguridad (solicitada el
 * 08-12-2026, solo LATAM).
 *
 * Flujo:
 *   1. Un admin entra a /api/auth/tiktok: TikTok pide autorizar la cuenta
 *      @inmobiliaria.alimin y vuelve a /api/auth/tiktok/callback, que guarda
 *      el token (vale 1 día) y el refresh token (1 año) con guardarTokens().
 *   2. Un admin llama una vez a POST /api/webhooks/tiktok/suscribir: TikTok
 *      empieza a mandar los mensajes a /api/webhooks/tiktok.
 *   3. Ali responde con enviarTextoTiktok() (lib/aliRedes.ts).
 *
 * Límites de TikTok: solo se responde a quien escribió primero; hasta 10
 * mensajes en las 48 h siguientes a cada mensaje de la persona; solo texto o
 * imagen (sin botones). La cuenta tiene que aceptar mensajes de todos en la
 * app de TikTok, si no las solicitudes de mensaje no llegan por el webhook.
 */

export const TIKTOK_PLATFORM = "tiktok";
const API = "https://business-api.tiktok.com/open_api/v1.3";
/** Fila de IntegrationToken con el token de Business Messaging (la "tiktok" es del flujo viejo). */
const FILA_TOKEN = "tiktok_mensajes";
/** Fila con el business_id (open_id) de la cuenta autorizada, guardado en accessToken. */
const FILA_CUENTA = "tiktok_mensajes_cuenta";

/** Ventana de TikTok: 48 h desde el último mensaje de la persona. */
export const VENTANA_TIKTOK_MS = 48 * 60 * 60 * 1000;
/** Mensajes que se le pueden mandar dentro de esa ventana. */
export const MAX_MENSAJES_TIKTOK = 10;

const limpiar = (v?: string) => (v || "").replace(/['"]+/g, "").trim();
// TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET: los nombres que ya estaban en EasyPanel (misma app CRM ALIMIN).
const appId = () => limpiar(process.env.TIKTOK_APP_ID || process.env.TIKTOK_CLIENT_KEY);
const appSecret = () => limpiar(process.env.TIKTOK_APP_SECRET || process.env.TIKTOK_CLIENT_SECRET);

export function tiktokConfigurado() {
  return Boolean(appId() && appSecret());
}

/** Ali en TikTok: con la app configurada y ALI_TIKTOK_ACTIVA=true (apagada por defecto). */
export function aliTiktokActiva() {
  return tiktokConfigurado() && limpiar(process.env.ALI_TIKTOK_ACTIVA).toLowerCase() === "true";
}

/** Una conversación de TikTok en el CRM: "tiktok_dm_<conversation_id>" (mismo prefijo que sync-tiktok). */
export const psidTiktok = (conversationId: string) => `tiktok_dm_${conversationId}`;
export const conversacionDePsid = (psid: string) => psid.replace(/^tiktok_dm_/, "");

export class ErrorTiktok extends Error {
  codigo: number | null;
  constructor(message: string, codigo: number | null) {
    super(message);
    this.codigo = codigo;
  }
}

async function postJson(ruta: string, cuerpo: unknown, token?: string) {
  const res = await fetch(`${API}${ruta}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { "Access-Token": token } : {}) },
    body: JSON.stringify(cuerpo),
    signal: AbortSignal.timeout(20_000),
  });
  const d = (await res.json().catch(() => null)) as { code?: number; message?: string; data?: any } | null;
  if (!res.ok || !d || d.code !== 0) {
    throw new ErrorTiktok(`TikTok respondió ${res.status} (${d?.code ?? "?"}): ${d?.message || "sin detalle"}`, d?.code ?? null);
  }
  return d.data;
}

/* ── Tokens ───────────────────────────────────────────────────────────── */

interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  open_id?: string;
  scope?: string;
}

async function guardarTokens(t: Tokens) {
  const expiresAt = new Date(Date.now() + (t.expires_in || 86400) * 1000);
  await prisma.integrationToken.upsert({
    where: { platform: FILA_TOKEN },
    update: { accessToken: t.access_token, refreshToken: t.refresh_token || undefined, expiresAt },
    create: { platform: FILA_TOKEN, accessToken: t.access_token, refreshToken: t.refresh_token || null, expiresAt },
  });
  if (t.open_id) {
    await prisma.integrationToken.upsert({
      where: { platform: FILA_CUENTA },
      update: { accessToken: t.open_id },
      create: { platform: FILA_CUENTA, accessToken: t.open_id },
    });
  }
}

/** Cambia el código de la autorización por el token y lo guarda. Devuelve los permisos que dio la cuenta. */
export async function canjearCodigo(codigo: string, redirectUri: string): Promise<string | null> {
  const t = (await postJson("/tt_user/oauth2/token/", {
    client_id: appId(),
    client_secret: appSecret(),
    grant_type: "authorization_code",
    auth_code: codigo,
    redirect_uri: redirectUri,
  })) as Tokens;
  if (!t?.access_token) throw new ErrorTiktok("TikTok no devolvió el token", null);
  await guardarTokens(t);
  return t.scope || null;
}

let renovando: Promise<string> | null = null;

/** El token vigente; si vence en menos de 10 minutos, lo renueva con el refresh token. */
export async function tokenTiktok(): Promise<string> {
  const fila = await prisma.integrationToken.findUnique({ where: { platform: FILA_TOKEN } });
  if (!fila) throw new ErrorTiktok("TikTok no está conectado: falta autorizar la cuenta en /api/auth/tiktok", null);
  if (fila.expiresAt && fila.expiresAt.getTime() - Date.now() > 10 * 60 * 1000) return fila.accessToken;
  if (!fila.refreshToken) throw new ErrorTiktok("El token de TikTok venció y no hay refresh token: hay que autorizar de nuevo", null);
  renovando ??= (async () => {
    try {
      const t = (await postJson("/tt_user/oauth2/refresh_token/", {
        client_id: appId(),
        client_secret: appSecret(),
        grant_type: "refresh_token",
        refresh_token: fila.refreshToken,
      })) as Tokens;
      await guardarTokens(t);
      return t.access_token;
    } finally {
      renovando = null;
    }
  })();
  return renovando;
}

/** business_id de la cuenta autorizada (open_id). */
export async function cuentaTiktok(): Promise<string> {
  const fila = await prisma.integrationToken.findUnique({ where: { platform: FILA_CUENTA } });
  if (!fila?.accessToken) throw new ErrorTiktok("Falta el ID de la cuenta de TikTok: hay que autorizar de nuevo", null);
  return fila.accessToken;
}

/* ── Envío ────────────────────────────────────────────────────────────── */

async function enviar(conversacion: string, mensaje: Record<string, unknown>): Promise<string | null> {
  const [token, businessId] = await Promise.all([tokenTiktok(), cuentaTiktok()]);
  const d = await postJson(
    "/business/message/send/",
    { business_id: businessId, recipient_type: "CONVERSATION", recipient: conversacion, ...mensaje },
    token
  );
  return d?.message?.message_id || null;
}

/** Manda un texto a una conversación de TikTok (psid del CRM). Devuelve el id del mensaje. */
export function enviarTextoTiktok(psid: string, texto: string) {
  return enviar(conversacionDePsid(psid), { message_type: "TEXT", text: { body: texto.slice(0, 6000) } });
}

/** "Escribiendo…" (dura 5 segundos). Nunca lanza. */
export async function escribiendoTiktok(psid: string) {
  try {
    await enviar(conversacionDePsid(psid), { message_type: "SENDER_ACTION", sender_action: "TYPING" });
  } catch (error) {
    console.error("[tiktok] No se pudo mostrar escribiendo:", error);
  }
}

/** Explica en palabras del asesor por qué TikTok no dejó enviar. */
export function motivoRechazoTiktok(error: unknown) {
  const texto = String((error as Error)?.message || "").toLowerCase();
  if (texto.includes("conectado") || texto.includes("autorizar")) {
    return "TikTok no está conectado en el CRM. Avísale a Nicolás; mientras tanto contacta al cliente por teléfono o WhatsApp.";
  }
  if (texto.includes("48") || texto.includes("limit") || texto.includes("window")) {
    return "TikTok solo deja mandar 10 mensajes en las 48 horas después del último mensaje del cliente. Contáctalo por teléfono o WhatsApp desde su ficha.";
  }
  return "TikTok no aceptó el mensaje. Intenta de nuevo en un rato; si sigue fallando, contacta al cliente por teléfono o WhatsApp.";
}

/* ── Webhook ──────────────────────────────────────────────────────────── */

/** Pide a TikTok que mande los mensajes privados a callbackUrl. Se hace una vez por app. */
export function suscribirWebhookTiktok(callbackUrl: string) {
  return postJson("/business/webhook/update/", {
    app_id: appId(),
    secret: appSecret(),
    event_type: "DIRECT_MESSAGE",
    callback_url: callbackUrl,
  });
}

/** Cuánto atraso se acepta en la firma del webhook (TikTok reintenta; 5 minutos alcanza). */
const ATRASO_MAXIMO_S = 300;

/**
 * Firma del webhook: "TikTok-Signature: t=<segundos>,s=<hex>", con
 * s = HMAC-SHA256(secret de la app, "<t>.<cuerpo>").
 */
export function firmaTiktokValida(crudo: string, cabecera: string | null): boolean {
  const secreto = appSecret();
  if (!secreto || !cabecera) return false;
  const partes = Object.fromEntries(
    cabecera.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    })
  );
  const t = Number(partes.t);
  if (!partes.s || !Number.isFinite(t)) return false;
  if (Math.abs(Date.now() / 1000 - t) > ATRASO_MAXIMO_S) return false;
  const esperada = crypto.createHmac("sha256", secreto).update(`${partes.t}.${crudo}`, "utf8").digest("hex");
  const a = Buffer.from(partes.s);
  const b = Buffer.from(esperada);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** El contenido de un evento de mensaje (viene como texto JSON dentro del evento). */
export interface MensajeTiktok {
  from?: string;
  to?: string;
  from_user?: { id?: string; role?: string };
  conversation_id?: string;
  message_id?: string;
  timestamp?: number;
  type?: string;
  text?: { body?: string };
  image?: { media_id?: string };
  share_post?: { embed_url?: string; video_id?: string };
  message_tag?: { source?: string };
  referral?: { source?: string; ad?: { ad_name?: string; ad_id?: string }; short_link?: { ref?: string; prefilled_message?: string } };
}

/** El texto que se guarda en el CRM; null si no hay nada que guardar (reacciones). */
export function describirMensajeTiktok(m: MensajeTiktok): string | null {
  switch (m.type) {
    case "text":
    case "template":
      return (m.text?.body || "").trim() || null;
    case "image":
      return "[imagen]";
    case "video":
      return "[video]";
    case "share_post":
      return `[Compartió un video de TikTok]${m.share_post?.embed_url ? ` ${m.share_post.embed_url}` : ""}`;
    case "sticker":
    case "emoji":
      return "[sticker]";
    default:
      return null;
  }
}
