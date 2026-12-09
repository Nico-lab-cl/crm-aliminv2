import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { atenderTiktok } from "@/lib/aliRedes";
import { anotar } from "@/lib/respuestaAutomatica";
import { TIKTOK_PLATFORM, describirMensajeTiktok, firmaTiktokValida, psidTiktok, type MensajeTiktok } from "@/lib/tiktok";

/**
 * Webhook de mensajes privados de TikTok (Business Messaging API, lib/tiktok.ts).
 * URL: https://crm.aliminlomasdelmar.com/api/webhooks/tiktok, suscrita con
 * POST /api/webhooks/tiktok/suscribir.
 *
 * - im_receive_msg: mensaje de una persona → se guarda (platform "tiktok") y
 *   responde Ali (lib/aliRedes.ts).
 * - im_referral_msg: entró desde un anuncio o un enlace tiktok.me → queda la
 *   nota y el anuncio va con su primer mensaje.
 * - im_send_msg: lo que mandamos nosotros. Lo que salió por la API ya está
 *   guardado; lo que alguien escribió en la app de TikTok se guarda como
 *   mensaje de asesor, para que Ali no le conteste encima.
 *
 * Responde 200 al tiro: TikTok reintenta si demora.
 */

const reclamados = new Map<string, number>();
function reclamar(id: string) {
  const ahora = Date.now();
  if (reclamados.size > 5000) reclamados.forEach((t, k) => ahora - t > 600_000 && reclamados.delete(k));
  if (reclamados.has(id)) return false;
  reclamados.set(id, ahora);
  return true;
}

/** Anuncio por el que entró cada conversación, hasta su primer mensaje (10 minutos). */
const anuncios = new Map<string, { texto: string | null; at: number }>();

interface Evento {
  event?: string;
  user_openid?: string;
  content?: string;
}

async function conversacion(conversationId: string, usuario: string | null) {
  const psid = psidTiktok(conversationId);
  const existente = await prisma.conversation.findUnique({ where: { psid } });
  if (existente) return existente;
  return prisma.conversation.create({ data: { psid, platform: TIKTOK_PLATFORM, metaName: usuario } });
}

export async function POST(req: Request) {
  try {
    const crudo = await req.text();
    if (!firmaTiktokValida(crudo, req.headers.get("tiktok-signature"))) {
      console.warn(`[tiktok] Webhook con firma inválida (logid ${req.headers.get("x-tt-logid") || "?"}).`);
      return new Response("Firma inválida", { status: 401 });
    }
    const evento = JSON.parse(crudo) as Evento;
    let m: MensajeTiktok;
    try {
      m = JSON.parse(evento.content || "{}");
    } catch {
      return new Response("OK", { status: 200 });
    }
    if (!m.conversation_id) return new Response("OK", { status: 200 });

    if (evento.event === "im_referral_msg") {
      const ref = m.referral;
      const texto =
        ref?.source === "ad" ? ref.ad?.ad_name || null : ref?.short_link?.prefilled_message || ref?.short_link?.ref || null;
      anuncios.set(m.conversation_id, { texto, at: Date.now() });
      const conv = await conversacion(m.conversation_id, m.from || null);
      await anotar(
        conv.id,
        ref?.source === "ad"
          ? `📣 Llegó desde un anuncio de TikTok${texto ? `: "${texto.slice(0, 120)}"` : ""}.`
          : `🔗 Llegó desde un enlace de TikTok${texto ? ` (${texto.slice(0, 120)})` : ""}.`
      );
      return new Response("OK", { status: 200 });
    }

    if (evento.event === "im_send_msg") {
      // Lo que manda la API (Ali o el CRM) ya quedó guardado al enviarlo.
      const fuente = m.message_tag?.source;
      if (fuente === "API" || !m.message_id || !reclamar(m.message_id)) return new Response("OK", { status: 200 });
      if (fuente !== "APP" && fuente !== "WEB") return new Response("OK", { status: 200 });
      const texto = describirMensajeTiktok(m);
      if (!texto) return new Response("OK", { status: 200 });
      if (await prisma.message.findFirst({ where: { sourceId: m.message_id }, select: { id: true } })) {
        return new Response("OK", { status: 200 });
      }
      const conv = await conversacion(m.conversation_id, m.to || null);
      await prisma.message.create({
        data: { conversationId: conv.id, text: texto, senderType: "advisor", sourceType: "DIRECT", sourceId: m.message_id },
      });
      return new Response("OK", { status: 200 });
    }

    if (evento.event !== "im_receive_msg") return new Response("OK", { status: 200 });
    if (m.from_user?.role === "business_account") return new Response("OK", { status: 200 });
    const texto = describirMensajeTiktok(m);
    if (!texto || !m.message_id || !reclamar(m.message_id)) return new Response("OK", { status: 200 });
    if (await prisma.message.findFirst({ where: { sourceId: m.message_id }, select: { id: true } })) {
      return new Response("OK", { status: 200 });
    }

    const conv = await conversacion(m.conversation_id, m.from || null);
    const anuncio = anuncios.get(m.conversation_id);
    anuncios.delete(m.conversation_id);
    const publicacion = anuncio && Date.now() - anuncio.at < 600_000 ? anuncio.texto : null;
    await prisma.message.create({
      data: {
        conversationId: conv.id,
        text: texto,
        senderType: "meta",
        sourceType: "DIRECT",
        sourceId: m.message_id,
        postContent: publicacion ? JSON.stringify({ text: publicacion, url: null }) : null,
      },
    });
    await prisma.conversation.update({ where: { id: conv.id }, data: { updatedAt: new Date() } });

    setImmediate(() => atenderTiktok(conv.id, publicacion));
    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("[tiktok] Error en el webhook:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
