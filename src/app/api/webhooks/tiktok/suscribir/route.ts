import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { suscribirWebhookTiktok, tiktokConfigurado } from "@/lib/tiktok";

/**
 * Le pide a TikTok que mande los mensajes privados a /api/webhooks/tiktok. Se
 * llama una vez, como admin, después de autorizar la cuenta (lib/tiktok.ts).
 */
export async function POST() {
  const session = (await getServerSession(authOptions as any)) as any;
  if (!session || session.user?.role !== "ADMIN") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!tiktokConfigurado()) {
    return NextResponse.json({ error: "Faltan TIKTOK_CLIENT_KEY y TIKTOK_CLIENT_SECRET" }, { status: 400 });
  }
  const base = (process.env.NEXTAUTH_URL || "").replace(/['"]+/g, "").trim().replace(/\/+$/, "");
  try {
    const data = await suscribirWebhookTiktok(`${base}/api/webhooks/tiktok`);
    return NextResponse.json({ ok: true, data });
  } catch (error) {
    console.error("[tiktok] No se pudo suscribir el webhook:", error);
    return NextResponse.json({ error: String((error as Error)?.message || error) }, { status: 502 });
  }
}
