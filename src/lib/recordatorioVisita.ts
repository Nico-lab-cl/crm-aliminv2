import prisma from "./prisma";
import { queryExternal } from "./externalDb";
import { createNotification } from "./notifications";
import { BUZON, NOMBRE_REMITENTE, base64Url, gmail, lineas76, palabra } from "./aliCorreo";
import { correoHtml, correoTexto } from "./firmaCorreo";
import { enviarBurbujaMeta } from "./aliRedes";
import { enviarTextoWhatsapp, numeroDePsid, waIdDePsid } from "./whatsapp";
import { guardar, recordar } from "./respuestaAutomatica";

/**
 * Recordatorio de la visita AL CLIENTE (Nicolás, 30-11-2026).
 *
 * El fin de semana del 28-29 llegó 1 de 6 visitas y a ninguno se le recordó:
 * los recordatorios de 24 h y 2 h aprobados el 11-11 nunca se construyeron y
 * los únicos avisos (cronJobs.ts) eran para el asesor. José agendó con Ali el
 * 17-11 para el 28 y nadie le volvió a escribir en 11 días.
 *
 * Dos mensajes por visita:
 *   - víspera: entre 26 y 5 h antes, solo de 9:00 a 21:00 (hora de Chile);
 *   - mismo día: desde 2 h 15 min antes, no antes de las 8:00.
 * Canales, todos los que se puedan:
 *   - correo desde bienesraices@ (Ali lee las respuestas: si pide cambiar o
 *     cancelar, lo hace ella con agendar_visita / cancelar_visita);
 *   - Instagram, Facebook o WhatsApp, solo si la persona escribió en las
 *     últimas 23 h (fuera de esa ventana Meta no deja mandar mensajes).
 * Si no sale por ningún canal, push al asesor para que la llame.
 *
 * Cada envío queda en lead_seguimientos (resultado "Recordatorio de visita"),
 * que es también lo que evita repetirlo. RECORDATORIO_VISITA=false lo apaga.
 */

const RESULTADO = "Recordatorio de visita";
const CERRADOS = ["PERDIDO", "RESERVADO", "RESERVA_POR_FIRMAR", "RESERVA_PAGADA", "PIE_POR_PAGAR", "PAGO_CUOTAS", "VENTA_CERRADA"];
const HORA = 60 * 60 * 1000;
const VENTANA_CHAT_MS = 23 * HORA;
/** Si agendó hace menos que esto, la víspera sobra: acaba de confirmar. */
const RECIEN_AGENDADA_MS = 3 * HORA;
const CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const TZ = "America/Santiago";

export const MAPAS: Record<string, string> = {
  "Lomas del Mar": "https://www.google.com/maps/search/?api=1&query=-33.4617574%2C-71.6181184",
  "Arena y Sol": "https://www.google.com/maps/search/?api=1&query=-33.4347434%2C-71.6290669",
};

type Momento = "vispera" | "mismo_dia";
const ETIQUETA: Record<Momento, string> = { vispera: "Víspera", mismo_dia: "Mismo día" };

export function recordatorioVisitaActivo() {
  return (process.env.RECORDATORIO_VISITA || "").trim().toLowerCase() !== "false";
}

const horaChile = (d: Date) => Number(d.toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hour12: false })) % 24;
const diaChile = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ });

/** Qué toca mandarle ahora a una visita que es en `ms` milisegundos. */
export function momentoDe(ms: number, ahora: Date): Momento | null {
  const h = horaChile(ahora);
  if (ms > 5 * HORA && ms <= 26 * HORA) return h >= 9 && h < 21 ? "vispera" : null;
  if (ms > 0 && ms <= 2.25 * HORA) return h >= 8 ? "mismo_dia" : null;
  return null;
}

/** "hoy", "mañana sábado 28 de noviembre" o "el sábado 28 de noviembre". */
export function cuandoEs(visita: Date, ahora: Date) {
  const fecha = visita.toLocaleDateString("es-CL", { timeZone: TZ, weekday: "long", day: "numeric", month: "long" }).replace(",", "");
  const hoy = diaChile(ahora);
  const manana = diaChile(new Date(ahora.getTime() + 24 * HORA));
  const dia = diaChile(visita);
  if (dia === hoy) return "hoy";
  if (dia === manana) return `mañana ${fecha}`;
  return `el ${fecha}`;
}

export const horaTexto = (d: Date) => d.toLocaleTimeString("es-CL", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
export const claveVisita = (d: Date) =>
  `visita del ${d.toLocaleString("es-CL", { timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })}`;

export function nombrePila(nombre: string | null | undefined) {
  const n = (nombre || "").trim().split(/\s+/)[0] || "";
  return n ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : "";
}

export function textos(m: Momento, p: { nombre: string; proyecto: string; cuando: string; hora: string }) {
  const mapa = MAPAS[p.proyecto] || null;
  const hola = p.nombre ? `Hola ${p.nombre}` : "Hola";
  const lugar = `${p.proyecto}, en El Tabo`;
  if (m === "vispera") {
    return {
      asunto: `Tu visita a ${p.proyecto} es ${p.cuando} a las ${p.hora}`,
      correo: [
        `${hola},`,
        `Te escribo para recordarte tu visita a ${lugar}, ${p.cuando} a las ${p.hora}.`,
        mapa ? `Aquí está la ubicación en Google Maps\n${mapa}` : null,
        "Si no vas a poder venir o prefieres otro día u hora, respóndeme este correo y lo coordinamos.",
        "¡Te esperamos!",
      ].filter(Boolean).join("\n\n"),
      chat: `${hola} 👋 Te recuerdo tu visita a ${p.proyecto} ${p.cuando} a las ${p.hora} 🌊 ¿Nos confirmas que vienes? Si prefieres otro día, me dices por aquí y lo cambiamos.${mapa ? ` ${mapa}` : ""}`,
    };
  }
  return {
    asunto: `Te esperamos hoy a las ${p.hora} en ${p.proyecto}`,
    correo: [
      `${hola},`,
      `Te esperamos hoy a las ${p.hora} en ${lugar}.`,
      mapa ? `Aquí está la ubicación en Google Maps\n${mapa}` : null,
      "Si se te complica, respóndeme este correo y vemos otro día.",
    ].filter(Boolean).join("\n\n"),
    chat: `${hola} 👋 Te esperamos hoy a las ${p.hora} en ${p.proyecto} 🌊 Si se te complica, avísame por aquí y vemos otro día.${mapa ? ` ${mapa}` : ""}`,
  };
}

export async function enviarCorreo(para: string, nombre: string, asunto: string, cuerpo: string) {
  const limite = `alimin_${Date.now().toString(36)}`;
  const destino = nombre ? `${palabra(nombre.replace(/[<>"]/g, ""))} <${para}>` : para;
  const mime = [
    `From: ${palabra(NOMBRE_REMITENTE)} <${BUZON}>`,
    `To: ${destino}`,
    `Subject: ${palabra(asunto)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${limite}"`,
    "",
    `--${limite}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    lineas76(Buffer.from(correoTexto(cuerpo), "utf8").toString("base64")),
    `--${limite}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    lineas76(Buffer.from(correoHtml(cuerpo), "utf8").toString("base64")),
    `--${limite}--`,
    "",
  ].join("\r\n");
  await gmail("messages/send", { method: "POST", body: { raw: base64Url(mime) } });
}

/** El chat de la persona donde todavía se le puede escribir (escribió en las últimas 23 h). */
export async function chatAbierto(leadId: string) {
  const filas = await prisma.$queryRaw<{ id: string; psid: string; platform: string }[]>`
    SELECT c.id, c.psid, c.platform
      FROM "Conversation" c
     WHERE c."leadId" = ${leadId}
       AND c.platform IN ('instagram', 'facebook', 'whatsapp')
       AND EXISTS (SELECT 1 FROM "Message" m
                    WHERE m."conversationId" = c.id AND m."senderType" = 'meta'
                      AND m."createdAt" > ${new Date(Date.now() - VENTANA_CHAT_MS)})
     ORDER BY c."updatedAt" DESC LIMIT 1`;
  return filas[0] || null;
}

export const RED: Record<string, string> = { instagram: "Instagram", facebook: "Facebook", whatsapp: "WhatsApp" };

export async function enviarChat(chat: { id: string; psid: string; platform: string }, texto: string) {
  if (chat.platform === "whatsapp") {
    const id = await enviarTextoWhatsapp(waIdDePsid(chat.psid), texto, numeroDePsid(chat.psid));
    await guardar(chat.id, texto, id);
    return;
  }
  const msg = await enviarBurbujaMeta(chat.psid, texto);
  recordar(msg?.message_id); // Que el eco de Meta no se lea como un asesor escribiendo.
  await guardar(chat.id, texto, msg?.message_id);
}

async function agendadaHaceRato(bookingId: string | null) {
  if (!bookingId) return true;
  try {
    const r = await queryExternal(`SELECT created_at FROM bookings WHERE id = $1`, [bookingId]);
    const creada = r.rows[0]?.created_at ? new Date(r.rows[0].created_at).getTime() : 0;
    return Date.now() - creada > RECIEN_AGENDADA_MS;
  } catch {
    return true;
  }
}

/** Corre cada 10 min (instrumentation.ts). Devuelve cuántos recordatorios salieron. */
export async function recordarVisitas(): Promise<number> {
  if (!recordatorioVisitaActivo()) return 0;
  const ahora = new Date();
  const leads = await prisma.lead.findMany({
    where: {
      visitDate: { gt: ahora, lte: new Date(ahora.getTime() + 26 * HORA) },
      status: { notIn: CERRADOS },
    },
    select: { id: true, firstName: true, email: true, visitDate: true, visitProject: true, assignedToId: true, bookingId: true },
    take: 100,
  });

  let n = 0;
  for (const l of leads) {
    if (!l.visitDate) continue;
    const momento = momentoDe(l.visitDate.getTime() - ahora.getTime(), ahora);
    if (!momento) continue;

    const clave = `${ETIQUETA[momento]} · ${claveVisita(l.visitDate)}`;
    const ya = await prisma.$queryRaw<{ n: number }[]>`
      SELECT 1 AS n FROM lead_seguimientos
       WHERE lead_id = ${l.id} AND resultado = ${RESULTADO} AND nota LIKE ${clave + "%"} LIMIT 1`;
    if (ya.length) continue;
    if (momento === "vispera" && !(await agendadaHaceRato(l.bookingId))) continue;

    const proyecto = l.visitProject || "nuestro proyecto";
    const t = textos(momento, { nombre: nombrePila(l.firstName), proyecto, cuando: cuandoEs(l.visitDate, ahora), hora: horaTexto(l.visitDate) });
    const canales: string[] = [];

    const email = (l.email || "").trim().toLowerCase();
    if (CORREO.test(email)) {
      try {
        await enviarCorreo(email, nombrePila(l.firstName), t.asunto, t.correo);
        canales.push("correo");
      } catch (error) {
        console.error(`[recordatorio-visita] No salió el correo del lead ${l.id}:`, error);
      }
    }
    try {
      const chat = await chatAbierto(l.id);
      if (chat) {
        await enviarChat(chat, t.chat);
        canales.push(RED[chat.platform] || chat.platform);
      }
    } catch (error) {
      console.error(`[recordatorio-visita] No salió el mensaje por chat del lead ${l.id}:`, error);
    }

    const nota = `${clave} · ${canales.length ? `enviado por ${canales.join(" y ")}` : "no se pudo enviar (sin correo ni chat abierto)"}`;
    await prisma.$executeRaw`
      INSERT INTO lead_seguimientos (lead_id, usuario_id, tipo, resultado, nota)
      VALUES (${l.id}, NULL, 'NOTA', ${RESULTADO}, ${nota})`;

    if (!canales.length && l.assignedToId) {
      await createNotification({
        userId: l.assignedToId,
        title: "📞 Confirma la visita",
        body: `No pudimos recordarle a ${l.firstName || "tu cliente"} su visita de ${cuandoEs(l.visitDate, ahora)} a las ${horaTexto(l.visitDate)}. Llámalo para confirmar.`,
        leadId: l.id,
        type: "REMINDER",
      }).catch((error) => console.error("[recordatorio-visita] No salió el push al asesor:", error));
    }
    if (canales.length) n++;
  }
  return n;
}

/**
 * El aviso de visita reprogramada (visitaAsesor.ts) ya le dijo al cliente el
 * día y la hora: si la visita nueva cae dentro de la ventana de la víspera,
 * se anota como enviada para no mandarle otro correo minutos después.
 * El del mismo día sí sale.
 */
export async function visperaCubiertaPorAviso(leadId: string, visita: Date, canales: string[]) {
  const ms = visita.getTime() - Date.now();
  if (ms > 26 * HORA || ms <= 5 * HORA) return;
  const nota = `${ETIQUETA.vispera} · ${claveVisita(visita)} · cubierta por el aviso de visita reprogramada (${canales.join(" y ")})`;
  await prisma.$executeRaw`
    INSERT INTO lead_seguimientos (lead_id, usuario_id, tipo, resultado, nota)
    VALUES (${leadId}, NULL, 'NOTA', ${RESULTADO}, ${nota})`;
}
