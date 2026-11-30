import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { BUZON, guardarConexion, modoAliCorreo } from "@/lib/aliCorreo";

export const dynamic = "force-dynamic";

function pagina(titulo: string, detalle: string, ok: boolean) {
  const color = ok ? "#3f8f3b" : "#b42318";
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titulo}</title></head>
<body style="margin:0;background:#f4f6f4;font-family:Arial,Helvetica,sans-serif;color:#2b2f2b;">
<div style="max-width:480px;margin:64px auto;padding:28px;background:#fff;border:1px solid #dfe5df;border-left:4px solid ${color};border-radius:10px;">
<h1 style="margin:0 0 10px;font-size:20px;color:${color};">${titulo}</h1><p style="margin:0;line-height:1.5;">${detalle}</p></div></body></html>`;
  return new NextResponse(html, { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } });
}

/** Vuelta de Google después de autorizar bienesraices@ (ver ../route.ts). */
export async function GET(request: Request) {
  const session = await getServerSession(authOptions as any);
  if (!session || (session as any).user?.role !== "ADMIN") {
    return pagina("Sin permiso", "Inicia sesión en el CRM como administrador y vuelve a conectar.", false);
  }
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const esperado = cookies().get("correo_oauth_state")?.value;
  if (url.searchParams.get("error")) return pagina("No se conectó", "Se canceló la autorización en Google.", false);
  if (!code || !state || state !== esperado) return pagina("No se conectó", "El enlace venció. Vuelve a abrir /api/correo/conectar.", false);

  const r = await guardarConexion(code);
  if (!r.ok) return pagina("No se conectó", r.error, false);
  const modo = modoAliCorreo();
  const detalle =
    modo === "envio"
      ? `Listo: Ali ya atiende los correos nuevos de ${BUZON} y responde sola.`
      : modo === "borrador"
        ? `Listo: Ali ya atiende los correos nuevos de ${BUZON}. Por ahora deja cada respuesta como borrador en Gmail (etiqueta Ali/Borrador) para que una persona la revise y la envíe.`
        : `La cuenta quedó conectada, pero Ali está apagada para el correo (ALI_CORREO_MODO=apagada).`;
  const res = pagina("Correo conectado", detalle, true);
  res.cookies.delete({ name: "correo_oauth_state", path: "/api/correo" });
  return res;
}
