import { createHash } from "node:crypto";
import prisma from "./prisma";
import { enviarAlGrupo } from "./avisosWhatsappLeads";

/**
 * Token de la API de Instagram con inicio de sesión de Instagram (IGAA…).
 *
 * Meta no da tokens de Instagram que no venzan: duran 60 días. Pero se pueden
 * renovar sin intervención mientras sigan vigentes (y tengan al menos 24 h),
 * y cada renovación da otros 60 días. Este archivo lo renueva solo, así el
 * token en la práctica nunca vence (pedido de Nicolás, 11-11-2026).
 *
 * El token vigente se guarda en IntegrationToken (platform "instagram_login"),
 * porque una variable de entorno no se puede cambiar desde el CRM.
 * META_INSTAGRAM_ACCESS_TOKEN es solo el punto de partida: se usa hasta la
 * primera renovación, o si la base no tiene ninguno.
 *
 * Lo único que no se arregla solo: si alguien cambia la contraseña de
 * Instagram o quita los permisos, Meta invalida el token y hay que generar uno
 * nuevo a mano. En ese caso sale un aviso al grupo (uno por día como máximo).
 */

const PLATAFORMA = "instagram_login";
/** Se renueva cuando le quedan menos de estos días. */
const RENOVAR_SI_QUEDAN_DIAS = 50;
const CACHE_MS = 5 * 60 * 1000;

let cache: { token: string | null; vence: number } | null = null;
let ultimoAvisoDeFalla = 0;

/**
 * En refreshToken se guarda la huella del token de la variable de entorno del
 * que salió el renovado. Si alguien pone un token nuevo en la variable, la
 * huella no calza y manda el de la variable (el de la base ya no sirve).
 */
const huella = (t: string) => createHash("sha256").update(t).digest("hex");

async function vigente() {
  const fila = await prisma.integrationToken.findUnique({ where: { platform: PLATAFORMA } }).catch((error) => {
    console.error("[token-instagram] No se pudo leer el token de la base:", error);
    return null;
  });
  const deEntorno = process.env.META_INSTAGRAM_ACCESS_TOKEN || null;
  const entornoNuevo = Boolean(deEntorno && fila && fila.refreshToken !== huella(deEntorno));
  if (fila?.accessToken && !entornoNuevo) return { token: fila.accessToken, expiresAt: fila.expiresAt, deEntorno };
  return { token: deEntorno, expiresAt: null as Date | null, deEntorno };
}

/** Token vigente: el renovado de la base o, si no hay, el de la variable de entorno. */
export async function tokenInstagram(): Promise<string | null> {
  if (cache && Date.now() < cache.vence) return cache.token;
  const { token } = await vigente();
  cache = { token, vence: Date.now() + CACHE_MS };
  return token;
}

/** Renueva el token si le quedan menos de 50 días (o si no se sabe cuándo vence). */
export async function renovarTokenInstagram(): Promise<"renovado" | "vigente" | "sin_token" | "error"> {
  const { token: actual, expiresAt, deEntorno } = await vigente();
  if (!actual) return "sin_token";

  const diasRestantes = expiresAt ? (expiresAt.getTime() - Date.now()) / 86_400_000 : null;
  if (diasRestantes !== null && diasRestantes > RENOVAR_SI_QUEDAN_DIAS) return "vigente";

  try {
    const url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(actual)}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error || !d.access_token) {
      throw new Error(`Meta ${d?.error?.code ?? r.status}: ${d?.error?.message || "sin access_token"}`);
    }
    const expiresAt = new Date(Date.now() + Number(d.expires_in || 60 * 86_400) * 1000);
    const semilla = deEntorno ? huella(deEntorno) : null;
    await prisma.integrationToken.upsert({
      where: { platform: PLATAFORMA },
      create: { platform: PLATAFORMA, accessToken: d.access_token, expiresAt, refreshToken: semilla },
      update: { accessToken: d.access_token, expiresAt, refreshToken: semilla },
    });
    cache = null;
    console.log(`[token-instagram] Renovado: vence el ${expiresAt.toISOString().slice(0, 10)}.`);
    await avisarReparado(expiresAt);
    return "renovado";
  } catch (error) {
    console.error("[token-instagram] No se pudo renovar:", error);
    await avisarFalla(error instanceof Error ? error.message : String(error));
    return "error";
  }
}

/**
 * La falla se anota en la base (fila "instagram_login_falla") y no solo en
 * memoria: el arreglo siempre pasa por un Implementar, que reinicia el
 * proceso, y hay que saber después del reinicio que estaba caído para avisar
 * que quedó reparado (pedido de Nicolás, 03-12-2026).
 */
const MARCA_FALLA = "instagram_login_falla";

async function mandarAlGrupo(texto: string) {
  const url = process.env.EVOLUTION_API_URL?.replace(/\/+$/, "");
  const apiKey = process.env.EVOLUTION_API_KEY;
  const grupo = process.env.LEADS_WHATSAPP_GROUP;
  if (!url || !apiKey || !grupo) return;
  await enviarAlGrupo(texto, {
    url,
    apiKey,
    instancia: process.env.EVOLUTION_INSTANCE || "nico",
    grupo,
    desde: new Date(),
  }).catch((e) => console.error("[token-instagram] No salió el aviso al grupo:", e));
}

/** Un aviso al grupo por día como máximo: el token hay que regenerarlo a mano. */
async function avisarFalla(detalle: string) {
  // La marca va siempre (aunque hoy ya se haya avisado); create no pisa la
  // hora de la primera falla.
  await prisma.integrationToken
    .upsert({
      where: { platform: MARCA_FALLA },
      create: { platform: MARCA_FALLA, accessToken: detalle.slice(0, 500), expiresAt: new Date() },
      update: {},
    })
    .catch((e) => console.error("[token-instagram] No se pudo anotar la falla:", e));

  if (Date.now() - ultimoAvisoDeFalla < 24 * 3600_000) return;
  ultimoAvisoDeFalla = Date.now();
  await mandarAlGrupo(
    [
      "⚠️ *El token de Instagram dejó de funcionar*",
      "",
      "Ali y las respuestas automáticas no pueden responder comentarios de Instagram hasta generar uno nuevo",
      "(Meta Developers → API de Instagram → Generar identificador) y ponerlo en META_INSTAGRAM_ACCESS_TOKEN del CRM.",
      "",
      `Detalle: ${detalle.slice(0, 200)}`,
    ].join("\n"),
  );
}

const fechaChile = (d: Date, conHora = false) =>
  d.toLocaleString("es-CL", {
    timeZone: "America/Santiago",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    ...(conHora ? { hour: "2-digit", minute: "2-digit" } : {}),
  });

/** Si había una falla anotada y el token ya se renovó bien, avisa que quedó reparado. */
async function avisarReparado(vence: Date) {
  const marca = await prisma.integrationToken.findUnique({ where: { platform: MARCA_FALLA } }).catch(() => null);
  if (!marca) return;
  // Se borra antes de mandar: si el envío falla, mejor un aviso de menos que repetirlo cada día.
  const borrada = await prisma.integrationToken.delete({ where: { platform: MARCA_FALLA } }).catch(() => null);
  if (!borrada) return; // otro proceso ya la tomó
  ultimoAvisoDeFalla = 0;
  const desde = marca.expiresAt ?? marca.updatedAt;
  console.log("[token-instagram] Reparado: se avisa al grupo.");
  await mandarAlGrupo(
    [
      "✅ *El token de Instagram ya está reparado*",
      "",
      "Ali y las respuestas automáticas vuelven a responder comentarios de Instagram.",
      `Estuvo caído desde el ${fechaChile(desde, true)}. El token nuevo se renueva solo (vence el ${fechaChile(vence)}).`,
    ].join("\n"),
  );
}
