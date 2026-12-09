import { randomUUID } from "node:crypto";
import prisma from "./prisma";
import { ALI_SENDER, DUENO_MIENTRAS_ALI } from "./ali";
import { anotar } from "./respuestaAutomatica";
import { aliPausada } from "./pausaAli";
import { sesionDelChat } from "./aliRedes";
import { BUZON, CORREO_PLATFORM, NOMBRE_REMITENTE, base64Url, etiquetar, gmail, lineas76, modoAliCorreo, palabra } from "./aliCorreo";
import { correoHtml, correoTexto, type Adjunto } from "./firmaCorreo";
import { enviarPorN8n, enviarPorSes, n8nConfigurado, sesConfigurado } from "./smtpSes";

/**
 * Ali abre el canal de correo (Nicolás, 01-12-2026).
 *
 * Cuando alguien le da su correo a Ali en Instagram o Facebook, Ali le
 * escribe desde bienesraices@ con la información del proyecto que le
 * interesa, y si no responde, le hace seguimiento a los 2 y a los 5 días.
 * Si responde, el correo llega a Gmail y lo contesta Ali como cualquier otro
 * (aliCorreo.ts). Si nunca responde, el día 7 el CRM web lo inscribe en la
 * "Bienvenida formulario Meta" desde el paso 2 (lib/email_sequences.ts),
 * sin repetir el correo de bienvenida.
 *
 * Envío: Amazon SES con From bienesraices@, por el flujo de n8n que usa la
 * credencial SES de los masivos (ALI_CORREO_N8N_URL) o, si se cargan las
 * credenciales SMTP en el CRM, directo (smtpSes.ts). Una copia
 * se guarda en Enviados de Gmail con la etiqueta "Ali/Desde redes": así se ve
 * en la bandeja del CRM web y las respuestas quedan en el mismo hilo.
 *
 * Todo queda en el CRM: en la conversación "correo:<email>" (la misma que usa
 * aliCorreo.ts) y una nota en el chat de IG/FB. La tabla
 * ali_correos_salientes lleva el estado de cada lead (una fila por lead):
 *   activo → respondio | terminado (dos seguimientos sin respuesta) | detenido.
 *
 * Se apaga con ALI_CORREO_SALIENTE=false o con ALI_CORREO_MODO=apagada. Sin
 * las credenciales de SES (SES_SMTP_*) no hace nada.
 */

const FUENTES_REDES = ["Instagram - IA", "Facebook - IA", "TikTok - IA"];
/** Estados en que el lead ya avanzó: no se le escribe para invitarlo. */
const ESTADOS_AVANZADOS = ["VISITA", "RESERVADO", "VENDIDO", "CLIENTE", "PERDIDO", "DESCARTADO"];
/** Solo leads cuyo correo llegó hace poco: nunca se le escribe a la base antigua. */
const VENTANA_CAPTURA_MS = 48 * 60 * 60 * 1000;
/**
 * Espera desde que da el correo: si venía mal escrito, Ali lo corrige y
 * pregunta "¿quedó bien?"; en estos minutos la persona alcanza a corregirlo y
 * el correo sale a la dirección que quedó en la ficha.
 */
export const ESPERA_PRIMER_CORREO_MS = 5 * 60 * 1000;
const DIA_MS = 24 * 60 * 60 * 1000;
const SEGUIMIENTOS_DIAS = [2, 5];
const MAX_INTENTOS = 3;
/** Horario en que salen los seguimientos por correo (Chile). El primero sale al tiro que da el correo. */
const HORA_DESDE = 9;
const HORA_HASTA = 21;

const PIE_BAJA = "Si prefiere que no le escribamos más por correo, respóndanos indicándolo y lo sacamos de la lista.";

export function correoSalienteActivo() {
  return process.env.ALI_CORREO_SALIENTE !== "false" && modoAliCorreo() !== "apagada" && sesConfigurado() && Boolean(process.env.IA_SECRET);
}

let tablaLista = false;
async function asegurarTabla() {
  if (tablaLista) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS public.ali_correos_salientes (
      id TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL,
      chat_conversation_id TEXT,
      correo_conversation_id TEXT,
      red TEXT,
      asunto TEXT,
      message_id TEXT,
      gmail_id TEXT,
      thread_id TEXT,
      estado TEXT NOT NULL DEFAULT 'enviando',
      motivo TEXT,
      intentos INT NOT NULL DEFAULT 0,
      seguimientos INT NOT NULL DEFAULT 0,
      enviado_at TIMESTAMPTZ,
      ultimo_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS ali_correos_salientes_estado ON public.ali_correos_salientes (estado)`);
  tablaLista = true;
}

interface Fila {
  id: string;
  lead_id: string;
  email: string;
  chat_conversation_id: string | null;
  correo_conversation_id: string | null;
  red: string | null;
  asunto: string | null;
  message_id: string | null;
  gmail_id: string | null;
  thread_id: string | null;
  estado: string;
  intentos: number;
  seguimientos: number;
  enviado_at: Date | null;
}

async function detener(id: string, estado: "respondio" | "terminado" | "detenido", motivo: string) {
  await prisma.$executeRaw`UPDATE public.ali_correos_salientes SET estado = ${estado}, motivo = ${motivo}, ultimo_at = now() WHERE id = ${id}`;
}

/** emailEnabled / emailBounced no están en el schema de Prisma: se leen directo. */
async function correoUtilizable(leadId: string): Promise<boolean> {
  try {
    const f = await prisma.$queryRaw<{ ok: boolean }[]>`
      SELECT (COALESCE("emailEnabled", true) AND NOT COALESCE("emailBounced", false)) AS ok FROM "Lead" WHERE id = ${leadId}`;
    return f[0]?.ok !== false;
  } catch {
    return true; // Sin esas columnas, no hay bajas registradas.
  }
}

/* ── Armar y mandar ─────────────────────────────────────────────────── */

function armarCorreo(p: {
  para: string;
  nombre: string | null;
  asunto: string;
  messageId: string;
  inReplyTo?: string | null;
  texto: string;
  documentos: Adjunto[];
}) {
  const limite = `alimin_${randomUUID().replace(/-/g, "")}`;
  const para = p.nombre ? `${palabra(p.nombre.replace(/[<>"\r\n]/g, ""))} <${p.para}>` : p.para;
  const cuerpo = `${p.texto.trim()}\n\n${PIE_BAJA}`;
  return [
    `From: ${palabra(NOMBRE_REMITENTE)} <${BUZON}>`,
    `To: ${para}`,
    `Reply-To: ${BUZON}`,
    `Subject: ${palabra(p.asunto)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${p.messageId}`,
    ...(p.inReplyTo ? [`In-Reply-To: ${p.inReplyTo}`, `References: ${p.inReplyTo}`] : []),
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${limite}"`,
    "",
    `--${limite}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    lineas76(Buffer.from(correoTexto(cuerpo, p.documentos), "utf8").toString("base64")),
    `--${limite}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    lineas76(Buffer.from(correoHtml(cuerpo, p.documentos), "utf8").toString("base64")),
    `--${limite}--`,
    "",
  ].join("\r\n");
}

/**
 * Manda por SES y deja la copia en Enviados de Gmail (mismo hilo si es
 * seguimiento). Si la copia falla, el correo igual salió: se anota y sigue.
 */
async function mandar(p: Parameters<typeof armarCorreo>[0] & { threadId?: string | null }) {
  let messageId = p.messageId;
  let sesId: string | null;
  if (n8nConfigurado()) {
    // Por n8n (credencial SES de los masivos): el Message-ID lo pone n8n.
    const cuerpo = `${p.texto.trim()}\n\n${PIE_BAJA}`;
    const r = await enviarPorN8n({
      para: p.para,
      nombre: p.nombre,
      asunto: p.asunto,
      html: correoHtml(cuerpo, p.documentos),
      texto: correoTexto(cuerpo, p.documentos),
      responderA: BUZON,
    });
    messageId = r.messageId || messageId;
    sesId = r.id;
  } else {
    sesId = await enviarPorSes({ de: BUZON, para: p.para, mime: armarCorreo(p) });
  }
  // La copia en Gmail lleva el mismo Message-ID que salió: ahí se enganchan las respuestas.
  const mime = armarCorreo({ ...p, messageId });
  let copia: { id: string; threadId: string } | null = null;
  try {
    copia = await gmail<{ id: string; threadId: string }>("messages?internalDateSource=dateHeader", {
      method: "POST",
      body: { raw: base64Url(mime), labelIds: ["SENT"], ...(p.threadId ? { threadId: p.threadId } : {}) },
    });
    await etiquetar(copia.id, "redes").catch(() => {});
  } catch (error) {
    console.error("[ali-correo-saliente] El correo salió por SES pero no se pudo guardar la copia en Gmail:", error);
  }
  return { sesId, copia, messageId };
}

/** La conversación "correo:<email>" del lead (la misma que usa aliCorreo.ts). */
async function conversacionCorreo(email: string, leadId: string, nombre: string | null) {
  const psid = `correo:${email}`;
  const conv = await prisma.conversation.upsert({
    where: { psid },
    create: { psid, platform: CORREO_PLATFORM, metaName: nombre, leadId },
    update: {},
  });
  if (!conv.leadId) await prisma.conversation.update({ where: { id: conv.id }, data: { leadId } });
  return conv;
}

async function pedirAlSitio(cuerpo: unknown) {
  const base = (process.env.ALI_SITIO_URL || "https://aliminspa.cl").replace(/\/+$/, "");
  const res = await fetch(`${base}/api/ali/redes`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ia-secret": process.env.IA_SECRET as string },
    body: JSON.stringify(cuerpo),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`El sitio respondió ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const d = (await res.json()) as { burbujas?: string[]; silencio?: boolean; asunto?: string | null; documentos?: { nombre: string; url: string }[] };
  const enSitio = (u: string) => (/^https?:\/\//.test(u) ? u : `${base}${u.startsWith("/") ? "" : "/"}${u}`);
  return {
    texto: (Array.isArray(d.burbujas) ? d.burbujas : []).filter((b) => typeof b === "string").join("\n\n").trim(),
    silencio: d.silencio === true,
    asunto: typeof d.asunto === "string" && d.asunto.trim() ? d.asunto.trim().slice(0, 120) : null,
    documentos: (Array.isArray(d.documentos) ? d.documentos : [])
      .filter((x) => x && typeof x.url === "string" && typeof x.nombre === "string")
      .slice(0, 3)
      .map((x) => ({ nombre: x.nombre.slice(0, 80), url: enSitio(x.url) })),
  };
}

const RED: Record<string, string> = { instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok" };

/** Asunto de respaldo, si Ali no escribió uno. */
function asuntoPorDefecto(texto: string) {
  const lomas = /lomas del mar/i.test(texto);
  const arena = /arena y sol/i.test(texto);
  if (lomas && !arena) return "Información de Lomas del Mar | Alimin";
  if (arena && !lomas) return "Información de Arena y Sol | Alimin";
  return "Información de nuestros terrenos en El Tabo | Alimin";
}

/* ── Primer correo ──────────────────────────────────────────────────── */

/**
 * Se llama al final de cada respuesta de Ali en IG/FB (aliRedes.ts) y desde
 * la pasada periódica. Escribe el primer correo si el lead lo creó Ali en
 * IG/FB, tiene correo hace poco, no avanzó y todavía no se le escribió.
 * Nunca lanza.
 */
export async function primerCorreoSiCorresponde(leadId: string, chatConversationId: string): Promise<boolean> {
  try {
    if (!correoSalienteActivo()) return false;
    await asegurarTabla();
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead?.email || !FUENTES_REDES.includes(lead.source || "")) return false;
    if (lead.visited || ESTADOS_AVANZADOS.includes((lead.status || "").toUpperCase())) return false;
    if (!(await correoUtilizable(leadId))) return false;

    // El correo llegó por este chat y hace poco (nota de Ali al guardarlo).
    const notaDeCorreo = {
      conversationId: chatConversationId,
      sourceType: "EVENTO",
      OR: [
        { text: { startsWith: "🆕 Ali creó el lead" } },
        { text: { startsWith: "✍️ Ali completó en la ficha", contains: "correo" } },
        { text: { startsWith: "✍️ Ali corrigió el correo" } },
      ],
    };
    // Una corrección reciente: todavía puede cambiar; sale en la próxima pasada.
    const reciente = await prisma.message.findFirst({
      where: { ...notaDeCorreo, createdAt: { gt: new Date(Date.now() - (ESPERA_PRIMER_CORREO_MS - 30_000)) } },
      select: { id: true },
    });
    if (reciente) return false;
    const captura = await prisma.message.findFirst({
      where: {
        conversationId: chatConversationId,
        sourceType: "EVENTO",
        createdAt: { gt: new Date(Date.now() - VENTANA_CAPTURA_MS) },
        OR: [
          { text: { startsWith: "🆕 Ali creó el lead" } },
          { text: { startsWith: "✍️ Ali completó en la ficha", contains: "correo" } },
          { text: { startsWith: "✍️ Ali corrigió el correo" } },
        ],
      },
      select: { id: true },
    });
    if (!captura) return false;

    // Una fila por lead: se reclama antes de escribir.
    const previa = await prisma.$queryRaw<Fila[]>`SELECT * FROM public.ali_correos_salientes WHERE lead_id = ${leadId}`;
    if (previa[0] && !(previa[0].estado === "fallo_temporal" && previa[0].intentos < MAX_INTENTOS)) return false;
    const id = previa[0]?.id || randomUUID();
    if (!previa[0]) {
      const reclamado = await prisma.$executeRaw`
        INSERT INTO public.ali_correos_salientes (id, lead_id, email, chat_conversation_id, estado)
        VALUES (${id}, ${leadId}, ${lead.email}, ${chatConversationId}, 'enviando')
        ON CONFLICT (lead_id) DO NOTHING`;
      if (!reclamado) return false;
    } else {
      const reclamado = await prisma.$executeRaw`
        UPDATE public.ali_correos_salientes SET estado = 'enviando' WHERE id = ${id} AND estado = 'fallo_temporal'`;
      if (!reclamado) return false;
    }

    try {
      return await escribirPrimero(id, lead, chatConversationId);
    } catch (error) {
      console.error(`[ali-correo-saliente] Falló el primer correo de ${leadId}:`, error);
      await prisma.$executeRaw`
        UPDATE public.ali_correos_salientes
           SET intentos = intentos + 1,
               estado = CASE WHEN intentos + 1 >= ${MAX_INTENTOS} THEN 'fallo' ELSE 'fallo_temporal' END,
               motivo = ${String((error as Error)?.message || error).slice(0, 300)}, ultimo_at = now()
         WHERE id = ${id}`;
      return false;
    }
  } catch (error) {
    console.error(`[ali-correo-saliente] No se pudo revisar el primer correo de ${leadId}:`, error);
    return false;
  }
}

async function escribirPrimero(
  id: string,
  lead: { id: string; email: string | null; firstName: string | null; lastName: string | null; phone: string | null },
  chatConversationId: string
): Promise<boolean> {
  const s = await sesionDelChat(chatConversationId);
  if (!s || !lead.email) throw new Error("sin conversación");
  const red = s.conv.platform;
  const nombre = [lead.firstName, lead.lastName].filter(Boolean).join(" ") || null;

  const r = await pedirAlSitio({
    canal: "correo",
    tarea: "primer_correo",
    origen: red === "instagram" || red === "tiktok" ? red : "facebook",
    conversacionId: chatConversationId,
    via: "dm",
    publicacion: s.publicacion,
    cliente: { nombre, telefono: lead.phone, email: lead.email },
    mensajes: s.mensajes,
    memoria: s.memoria,
    agente: null,
  });
  if (r.silencio || !r.texto) {
    await detener(id, "detenido", "Ali decidió no escribir el primer correo");
    await anotar(chatConversationId, "📧 Ali revisó la conversación y decidió no escribirle por correo.");
    return false;
  }

  const asunto = r.asunto || asuntoPorDefecto(r.texto);
  const { copia, messageId } = await mandar({
    para: lead.email,
    nombre,
    asunto,
    messageId: `<ali-${randomUUID()}@aliminspa.cl>`,
    texto: r.texto,
    documentos: r.documentos,
  });

  const conv = await conversacionCorreo(lead.email, lead.id, nombre);
  await prisma.message.create({
    data: {
      conversationId: conv.id,
      text: r.texto.slice(0, 4000),
      senderType: ALI_SENDER,
      sourceType: "DIRECT",
      sourceId: copia?.id || messageId,
      postContent: asunto,
    },
  });
  await prisma.conversation.update({ where: { id: conv.id }, data: { updatedAt: new Date() } });
  await anotar(conv.id, `📧 Ali escribió primero, por lo que conversaron en ${RED[red] || red} (enviado por Amazon SES).`);
  await anotar(chatConversationId, `📧 Ali le escribió por correo a ${lead.email}: "${asunto}". Si no responde, le hace seguimiento a los 2 y a los 5 días.`);
  await prisma.lead.update({ where: { id: lead.id }, data: { lastActivity: `Ali le escribió por correo: ${asunto}`.slice(0, 190) } });
  await prisma.$executeRaw`
    UPDATE public.ali_correos_salientes
       SET estado = 'activo', correo_conversation_id = ${conv.id}, red = ${red}, asunto = ${asunto},
           message_id = ${messageId}, gmail_id = ${copia?.id || null}, thread_id = ${copia?.threadId || null},
           enviado_at = now(), ultimo_at = now(), motivo = NULL
     WHERE id = ${id}`;
  console.log(`[ali-correo-saliente] Primer correo a ${lead.id} (${RED[red] || red}).`);
  return true;
}

/* ── Seguimientos (días 2 y 5) ──────────────────────────────────────── */

function horaChile() {
  return Number(new Date().toLocaleString("en-US", { timeZone: "America/Santiago", hour: "numeric", hour12: false })) % 24;
}

/** ¿Respondió algo por correo después del primero? (CRM o Gmail) */
async function respondio(f: Fila): Promise<boolean> {
  const desde = f.enviado_at ? new Date(f.enviado_at) : new Date();
  if (f.correo_conversation_id) {
    const m = await prisma.message.findFirst({
      where: { conversationId: f.correo_conversation_id, senderType: "meta", createdAt: { gt: desde } },
      select: { id: true },
    });
    if (m) return true;
  }
  // Sin las respuestas automáticas ("fuera de la oficina"), que Ali ya etiquetó como ignoradas.
  const q = `from:${f.email} -label:ali-ignorado after:${Math.floor(desde.getTime() / 1000)}`;
  const r = await gmail<{ messages?: { id: string }[] }>(`messages?maxResults=1&q=${encodeURIComponent(q)}`);
  return Boolean(r.messages?.length);
}

/** Por qué ya no corresponde escribirle (o null si sigue). */
async function motivoParaParar(f: Fila): Promise<string | null> {
  const lead = await prisma.lead.findUnique({ where: { id: f.lead_id } });
  if (!lead) return "el lead ya no existe";
  if ((lead.email || "").toLowerCase() !== f.email.toLowerCase()) return "cambió el correo del lead";
  if (!(await correoUtilizable(f.lead_id))) return "pidió no recibir correos o el correo rebotó";
  if (lead.visited || ESTADOS_AVANZADOS.includes((lead.status || "").toUpperCase())) return "el lead avanzó (visita o reserva)";
  if (lead.assignedToId && lead.assignedToId !== DUENO_MIENTRAS_ALI) return "lo atiende un asesor";
  if (f.correo_conversation_id && (await aliPausada(f.correo_conversation_id))) return "Ali está en pausa con este contacto";
  return null;
}

/** Corre cada 10 minutos (instrumentation.ts): primeros correos atrasados y seguimientos. */
export async function revisarCorreosSalientes(): Promise<{ primeros: number; seguimientos: number }> {
  const out = { primeros: 0, seguimientos: 0 };
  if (!correoSalienteActivo()) return out;
  await asegurarTabla();

  // Respaldo: el primer correo que no salió al momento (Ali falló en el chat,
  // se reinició el CRM o SES dio un error pasajero).
  const pendientes = await prisma.$queryRaw<{ lead_id: string; conversation_id: string }[]>`
    SELECT DISTINCT ON (c."leadId") c."leadId" AS lead_id, c.id AS conversation_id
      FROM "Conversation" c
      JOIN "Lead" l ON l.id = c."leadId"
      JOIN "Message" n ON n."conversationId" = c.id AND n."sourceType" = 'EVENTO'
       AND (n."createdAt" AT TIME ZONE 'UTC') > now() - interval '48 hours'
       AND (n.text LIKE '🆕 Ali creó el lead%' OR (n.text LIKE '✍️ Ali completó en la ficha%' AND n.text LIKE '%correo%') OR n.text LIKE '✍️ Ali corrigió el correo%')
     WHERE c.platform IN ('instagram', 'facebook', 'tiktok') AND l.email IS NOT NULL AND l.source = ANY(${FUENTES_REDES})
       AND NOT EXISTS (
         SELECT 1 FROM public.ali_correos_salientes s
          WHERE s.lead_id = c."leadId" AND NOT (s.estado = 'fallo_temporal' AND s.intentos < ${MAX_INTENTOS})
       )
     ORDER BY c."leadId", n."createdAt" DESC
     LIMIT 10`;
  for (const p of pendientes) {
    if (await primerCorreoSiCorresponde(p.lead_id, p.conversation_id)) out.primeros++;
  }

  const hora = horaChile();
  if (hora < HORA_DESDE || hora >= HORA_HASTA) return out;

  const activos = await prisma.$queryRaw<Fila[]>`
    SELECT * FROM public.ali_correos_salientes
     WHERE estado = 'activo' AND enviado_at IS NOT NULL
       AND seguimientos < ${SEGUIMIENTOS_DIAS.length}
     ORDER BY enviado_at
     LIMIT 20`;
  for (const f of activos) {
    try {
      const dias = SEGUIMIENTOS_DIAS[f.seguimientos];
      if (Date.now() - new Date(f.enviado_at as Date).getTime() < dias * DIA_MS) continue;
      if (await respondio(f)) {
        await detener(f.id, "respondio", "respondió el correo");
        continue;
      }
      const motivo = await motivoParaParar(f);
      if (motivo) {
        await detener(f.id, "detenido", motivo);
        if (f.correo_conversation_id) await anotar(f.correo_conversation_id, `📧 Ali dejó de hacer seguimiento por correo: ${motivo}.`);
        continue;
      }
      if (await escribirSeguimiento(f)) out.seguimientos++;
    } catch (error) {
      console.error(`[ali-correo-saliente] Falló el seguimiento por correo de ${f.lead_id}:`, error);
    }
  }
  return out;
}

async function escribirSeguimiento(f: Fila): Promise<boolean> {
  const numero = f.seguimientos + 1;
  // Se reclama: dos CRM corriendo a la vez no mandan el mismo seguimiento.
  const reclamado = await prisma.$executeRaw`
    UPDATE public.ali_correos_salientes SET seguimientos = ${numero}, ultimo_at = now()
     WHERE id = ${f.id} AND seguimientos = ${f.seguimientos} AND estado = 'activo'`;
  if (!reclamado) return false;
  try {
    return await seguimientoReclamado(f, numero);
  } catch (error) {
    // No salió: se devuelve el reclamo para intentarlo en la próxima pasada.
    await prisma.$executeRaw`
      UPDATE public.ali_correos_salientes SET seguimientos = ${f.seguimientos} WHERE id = ${f.id} AND seguimientos = ${numero}`;
    throw error;
  }
}

async function seguimientoReclamado(f: Fila, numero: number): Promise<boolean> {
  const ultimo = numero >= SEGUIMIENTOS_DIAS.length;
  const lead = await prisma.lead.findUnique({ where: { id: f.lead_id } });
  if (!lead?.email) return false;
  const nombre = [lead.firstName, lead.lastName].filter(Boolean).join(" ") || null;
  // El chat de IG/FB y después lo que va por correo, para que Ali no repita.
  const s = f.chat_conversation_id ? await sesionDelChat(f.chat_conversation_id) : null;
  const correos = f.correo_conversation_id
    ? await prisma.message.findMany({
        where: { conversationId: f.correo_conversation_id, sourceType: { not: "EVENTO" } },
        orderBy: { createdAt: "asc" },
        take: 10,
        select: { text: true, senderType: true },
      })
    : [];
  const quien: Record<string, "cliente" | "ali" | "asesor"> = { meta: "cliente", [ALI_SENDER]: "ali", advisor: "asesor" };
  const mensajes = [
    ...(s?.mensajes || []),
    ...correos.filter((m) => quien[m.senderType]).map((m) => ({ de: quien[m.senderType], texto: `[Correo] ${m.text}` })),
  ];
  if (!mensajes.some((m) => m.de === "cliente")) mensajes.unshift({ de: "cliente", texto: "(Dejó su correo para recibir la información.)" });

  const r = await pedirAlSitio({
    canal: "correo",
    tarea: numero === 1 ? "seguimiento_correo_1" : "seguimiento_correo_2",
    origen: f.red === "instagram" || f.red === "tiktok" ? f.red : "facebook",
    conversacionId: f.correo_conversation_id || f.chat_conversation_id || f.lead_id,
    via: "dm",
    publicacion: s?.publicacion || null,
    cliente: { nombre, telefono: lead.phone, email: lead.email },
    mensajes,
    memoria: s?.memoria || null,
    agente: null,
  });
  if (r.silencio || !r.texto) {
    await detener(f.id, "detenido", `Ali decidió no hacer el seguimiento ${numero}`);
    return false;
  }

  const asunto = /^re:/i.test(f.asunto || "") ? (f.asunto as string) : `Re: ${f.asunto || asuntoPorDefecto(r.texto)}`;
  const { copia, messageId } = await mandar({
    para: lead.email,
    nombre,
    asunto,
    messageId: `<ali-${randomUUID()}@aliminspa.cl>`,
    inReplyTo: f.message_id,
    texto: r.texto,
    documentos: r.documentos,
    threadId: f.thread_id,
  });
  if (f.correo_conversation_id) {
    await prisma.message.create({
      data: { conversationId: f.correo_conversation_id, text: r.texto.slice(0, 4000), senderType: ALI_SENDER, sourceType: "DIRECT", sourceId: copia?.id || messageId, postContent: asunto },
    });
    await anotar(f.correo_conversation_id, `📧 Seguimiento ${numero} por correo de Ali (${SEGUIMIENTOS_DIAS[numero - 1]} días sin respuesta).`);
  }
  if (ultimo) await detener(f.id, "terminado", "dos seguimientos sin respuesta");
  console.log(`[ali-correo-saliente] Seguimiento ${numero} por correo a ${f.lead_id}.`);
  return true;
}
