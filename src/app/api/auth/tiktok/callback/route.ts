import { NextResponse } from "next/server";
import { canjearCodigo } from "@/lib/tiktok";

/**
 * Vuelta de la autorización de TikTok (/api/auth/tiktok). Es el "TikTok
 * account holder redirect URL" de la app CRM ALIMIN: el código se canjea en la
 * Business API (/tt_user/oauth2/token/) y el token queda guardado para los
 * mensajes privados (lib/tiktok.ts).
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const error = searchParams.get("error");
  const base = (process.env.NEXTAUTH_URL || "").replace(/['"]+/g, "").trim().replace(/\/+$/, "");
  const volver = (q: string) => {
    const res = NextResponse.redirect(`${base}/inbox?${q}`);
    res.cookies.delete({ name: "tiktok_state", path: "/api/auth/tiktok" });
    return res;
  };

  if (error || !code) {
    console.error("[tiktok] Autorización rechazada o sin código:", { error, detalle: searchParams.get("error_description") });
    return volver(`tiktok_error=${encodeURIComponent(error || "no_code")}`);
  }
  const esperado = req.headers.get("cookie")?.match(/(?:^|;\s*)tiktok_state=([^;]+)/)?.[1];
  if (!esperado || esperado !== searchParams.get("state")) {
    console.error("[tiktok] El state de la autorización no calza.");
    return volver("tiktok_error=state");
  }

  try {
    const permisos = await canjearCodigo(code, `${base}/api/auth/tiktok/callback`);
    console.log("[tiktok] Cuenta autorizada. Permisos:", permisos);
    return volver("tiktok_success=true");
  } catch (err) {
    console.error("[tiktok] No se pudo canjear el código:", err);
    return volver("tiktok_error=token_failed");
  }
}

// TikTok también verifica la URL con POST: siempre 200.
export async function POST() {
  return NextResponse.json({ ok: true }, { status: 200 });
}
