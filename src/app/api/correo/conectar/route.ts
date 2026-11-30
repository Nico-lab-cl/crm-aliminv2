import { randomBytes } from "crypto";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { estadoConexion, urlDeConexion } from "@/lib/aliCorreo";

export const dynamic = "force-dynamic";

/**
 * Conecta la cuenta bienesraices@ para que Ali lea y responda los correos
 * (lib/aliCorreo.ts). Solo un ADMIN del CRM. Con ?estado=1 muestra si ya
 * está conectada, sin ir a Google.
 */
export async function GET(request: Request) {
  const session = await getServerSession(authOptions as any);
  if (!session || (session as any).user?.role !== "ADMIN") {
    return NextResponse.json({ error: "Solo un administrador del CRM puede conectar el correo." }, { status: 401 });
  }
  if (new URL(request.url).searchParams.get("estado")) return NextResponse.json(await estadoConexion());

  const state = randomBytes(16).toString("hex");
  const url = urlDeConexion(state);
  if (!url) return NextResponse.json({ error: "Faltan GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET o NEXTAUTH_URL." }, { status: 500 });
  const res = NextResponse.redirect(url);
  res.cookies.set("correo_oauth_state", state, { httpOnly: true, secure: true, sameSite: "lax", maxAge: 600, path: "/api/correo" });
  return res;
}
