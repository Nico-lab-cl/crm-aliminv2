import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkWebChatKey } from "@/lib/web-chat";
import { metricasAcademia } from "@/lib/academiaRegistro";

export const dynamic = "force-dynamic";

/**
 * Cuántos asesores usan la Academia. Para un administrador con sesión, o con
 * x-crm-api-key (WEB_CHAT_API_KEY), igual que las rutas que lee el CRM web.
 */
export async function GET(req: Request) {
  const session = await getServerSession(authOptions as any);
  const esAdmin = (session as any)?.user?.role === "ADMIN";
  if (!esAdmin) {
    const error = checkWebChatKey(req);
    if (error) return error;
  }
  try {
    return NextResponse.json(await metricasAcademia());
  } catch (error: any) {
    console.error("[academia] No pude leer las métricas:", error?.message);
    return NextResponse.json({ error: "No se pudieron leer las métricas" }, { status: 500 });
  }
}
