import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";

/**
 * Autorizar la cuenta de TikTok para los mensajes privados (lib/tiktok.ts).
 * Un admin entra acá con la sesión de @inmobiliaria.alimin abierta en TikTok.
 *
 * TIKTOK_AUTH_URL: el "TikTok account holder authorization URL" de la app en
 * business-api.tiktok.com → My Apps → CRM ALIMIN (trae los permisos que tiene
 * la app). Sin esa variable se arma con TIKTOK_APP_ID y los permisos de
 * mensajes. disable_auto_auth=1 obliga a mostrar la pantalla de permisos: si
 * no, TikTok vuelve sin código cuando la cuenta ya había autorizado.
 */
const PERMISOS = [
  "user.info.basic",
  "user.account.type",
  "message.list.read",
  "message.list.send",
  "message.list.manage",
].join(",");

export async function GET() {
  const session = (await getServerSession(authOptions as any)) as any;
  if (!session || session.user?.role !== "ADMIN") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const base = (process.env.NEXTAUTH_URL || "").replace(/['"]+/g, "").trim().replace(/\/+$/, "");
  const redirectUri = `${base}/api/auth/tiktok/callback`;
  const appId = (process.env.TIKTOK_APP_ID || process.env.TIKTOK_CLIENT_KEY || "").replace(/['"]+/g, "").trim();
  const configurada = (process.env.TIKTOK_AUTH_URL || "").trim();
  if (!configurada && !appId) {
    return NextResponse.json({ error: "Faltan TIKTOK_CLIENT_KEY o TIKTOK_AUTH_URL" }, { status: 400 });
  }

  const url = new URL(configurada || "https://www.tiktok.com/v2/auth/authorize");
  if (!configurada) {
    url.searchParams.set("client_key", appId);
    url.searchParams.set("scope", PERMISOS);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("redirect_uri", redirectUri);
  }
  const state = crypto.randomBytes(16).toString("hex");
  url.searchParams.set("state", state);
  url.searchParams.set("disable_auto_auth", "1");

  const res = NextResponse.redirect(url.toString());
  res.cookies.set("tiktok_state", state, { httpOnly: true, secure: true, sameSite: "lax", maxAge: 600, path: "/api/auth/tiktok" });
  return res;
}
