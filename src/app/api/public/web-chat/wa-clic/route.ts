import { NextResponse } from "next/server";
import { checkWebChatKey } from "@/lib/web-chat";
import { registrarClicWhatsapp } from "@/lib/whatsappAsesor";

/**
 * Clic en el botón de WhatsApp del asesor (lib/whatsappAsesor.ts). Lo llama
 * aliminspa.cl/wa/<asesor> antes de abrir WhatsApp, con la llave del chat web.
 * POST { asesor: "marcela" | "orlando" | "barbara", leadId?, conversationId? }
 */
export async function POST(req: Request) {
  const unauthorized = checkWebChatKey(req);
  if (unauthorized) return unauthorized;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON inválido" }, { status: 400 });
  }
  const id = (v: unknown) => (typeof v === "string" && /^[\w-]{10,60}$/.test(v) ? v : null);

  try {
    const ok = await registrarClicWhatsapp({
      slug: String(body.asesor || ""),
      leadId: id(body.leadId),
      conversationId: id(body.conversationId),
    });
    return NextResponse.json({ ok }, { status: ok ? 200 : 404 });
  } catch (error) {
    console.error("[wa-clic] No se pudo anotar el clic:", error);
    return NextResponse.json({ error: "Error interno" }, { status: 500 });
  }
}
