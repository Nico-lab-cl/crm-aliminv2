import { NextResponse } from "next/server";
import { checkWebChatKey } from "@/lib/web-chat";
import { estadoConexion, gmail } from "@/lib/aliCorreo";
import {
  CATEGORIAS,
  cambiarPausa,
  contarNoLeidos,
  crearContacto,
  descargarAdjunto,
  leerHilo,
  listarHilos,
  responder,
  type Archivo,
} from "@/lib/bandejaCorreo";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Bandeja de correo bienesraices@ para el CRM web (lib/bandejaCorreo.ts).
 * Solo con x-crm-api-key (WEB_CHAT_API_KEY), igual que /api/public/whatsapp.
 * POST /api/public/correo/<accion> con JSON:
 *   lista      { categoria, q?, pageToken? }  → { hilos, siguiente, noLeidos, categorias, conexion }
 *   hilo       { threadId } o { messageId }   → hilo completo
 *   adjunto    { messageId, attachmentId, nombre?, mime? } → el archivo
 *   responder  { threadId, texto, quien, firmaHtml?, firmaTexto?, documentos?, archivos? }
 *   pausa      { email, nombre?, accion: "pausar" | "reactivar", quien }
 *   contacto   { email, nombre?, quien }
 */
export async function POST(req: Request, { params }: { params: { accion: string } }) {
  const unauthorized = checkWebChatKey(req);
  if (unauthorized) return unauthorized;

  let b: any;
  try {
    b = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON inválido" }, { status: 400 });
  }
  const s = (v: unknown, max = 500) => (typeof v === "string" ? v.trim().slice(0, max) : "");

  try {
    switch (params.accion) {
      case "lista": {
        const conexion = await estadoConexion();
        if (!conexion.conectado) return NextResponse.json({ hilos: [], siguiente: null, noLeidos: {}, categorias: CATEGORIAS, conexion });
        const [r, noLeidos] = await Promise.all([
          listarHilos({ categoria: s(b.categoria, 40), q: s(b.q, 200), pageToken: s(b.pageToken, 200) || null }),
          b.pageToken ? Promise.resolve({}) : contarNoLeidos(),
        ]);
        return NextResponse.json({ ...r, noLeidos, categorias: CATEGORIAS, conexion });
      }
      case "hilo": {
        // Desde la ficha llega el id de un mensaje (Message.sourceId): se busca su hilo.
        let threadId = s(b.threadId, 64);
        const messageId = s(b.messageId, 64);
        if (!threadId && messageId) threadId = (await gmail<{ threadId: string }>(`messages/${encodeURIComponent(messageId)}?format=minimal`)).threadId;
        if (!threadId) return NextResponse.json({ error: "Falta threadId" }, { status: 400 });
        return NextResponse.json(await leerHilo(threadId));
      }
      case "adjunto": {
        const messageId = s(b.messageId, 64);
        const attachmentId = s(b.attachmentId, 2000);
        if (!messageId || !attachmentId) return NextResponse.json({ error: "Faltan datos del adjunto" }, { status: 400 });
        const datos = await descargarAdjunto(messageId, attachmentId);
        const nombre = s(b.nombre, 150).replace(/["\r\n]/g, "") || "adjunto";
        return new NextResponse(new Uint8Array(datos), {
          headers: {
            "content-type": s(b.mime, 100) || "application/octet-stream",
            "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(nombre)}`,
          },
        });
      }
      case "responder": {
        const archivos: Archivo[] = Array.isArray(b.archivos)
          ? b.archivos
              .slice(0, 5)
              .filter((a: any) => a && typeof a.base64 === "string" && typeof a.nombre === "string")
              .map((a: any) => ({ nombre: s(a.nombre, 150), mime: s(a.mime, 100) || "application/octet-stream", base64: a.base64 }))
          : [];
        const r = await responder({
          threadId: s(b.threadId, 64),
          texto: typeof b.texto === "string" ? b.texto : "",
          quien: s(b.quien, 120),
          firmaHtml: typeof b.firmaHtml === "string" ? b.firmaHtml.slice(0, 40000) : null,
          firmaTexto: s(b.firmaTexto, 2000) || null,
          documentos: Array.isArray(b.documentos) ? b.documentos.map((d: unknown) => s(d, 60)).filter(Boolean) : [],
          archivos,
        });
        return NextResponse.json({ ok: true, ...r });
      }
      case "pausa": {
        const accion = s(b.accion, 20);
        if (!s(b.email, 200) || (accion !== "pausar" && accion !== "reactivar")) {
          return NextResponse.json({ error: "Faltan el correo o la acción" }, { status: 400 });
        }
        return NextResponse.json(await cambiarPausa({ email: s(b.email, 200), nombre: s(b.nombre, 120) || null, accion, quien: s(b.quien, 120) }));
      }
      case "contacto":
        return NextResponse.json(await crearContacto({ email: s(b.email, 200), nombre: s(b.nombre, 120) || null, quien: s(b.quien, 120) }));
      default:
        return NextResponse.json({ error: "Acción desconocida" }, { status: 404 });
    }
  } catch (error) {
    console.error(`[bandeja-correo] ${params.accion} falló:`, error);
    return NextResponse.json({ error: (error as Error).message || "No se pudo completar" }, { status: 502 });
  }
}
