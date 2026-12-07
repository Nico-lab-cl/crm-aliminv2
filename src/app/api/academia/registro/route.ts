import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { registrarAcademia, type EventoAcademia } from "@/lib/academiaRegistro";

export const dynamic = "force-dynamic";

const EVENTOS = new Set<EventoAcademia>(["pagina", "abrio", "avance"]);

/** La pantalla de la Academia avisa aquí cuando el asesor entra, abre una cápsula o avanza en ella. */
export async function POST(req: Request) {
  const session = await getServerSession(authOptions as any);
  const userId = (session as any)?.user?.id as string | undefined;
  if (!userId) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const evento = body?.evento as EventoAcademia;
  if (!EVENTOS.has(evento)) return NextResponse.json({ error: "Evento no válido" }, { status: 400 });

  try {
    const ok = await registrarAcademia(userId, evento, body?.capsula, body?.avance);
    return NextResponse.json({ ok }, { status: ok ? 200 : 400 });
  } catch (error: any) {
    console.error("[academia] No pude guardar el registro:", error?.message);
    return NextResponse.json({ error: "No se pudo guardar" }, { status: 500 });
  }
}
