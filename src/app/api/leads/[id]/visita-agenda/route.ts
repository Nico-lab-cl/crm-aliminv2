import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { ErrorPipeline } from "@/lib/pipeline";
import { agendaParaLead, cancelarVisita, reprogramarVisita } from "@/lib/visitaAsesor";

export const dynamic = "force-dynamic";

/**
 * Reprogramar o cancelar la visita del lead desde la ficha (ver visitaAsesor.ts).
 * GET  ?desde=YYYY-MM-DD&dias=14&tomar=1 → agenda del equipo con los bloques del asesor
 * POST { accion: "reprogramar", fecha, hora, motivo, detalle?, tomar? }
 * tomar: la visita la tiene otro asesor y pasa al dueño del lead.
 * POST { accion: "cancelar", motivo, detalle? }
 * Solo el asesor del lead o un administrador.
 */
async function usuarioDe() {
  const session = (await getServerSession(authOptions as any)) as any;
  if (!session?.user?.id) return null;
  return { id: session.user.id as string, role: session.user.role as string | undefined, name: session.user.name as string | null };
}

function respuestaDeError(error: unknown, donde: string) {
  if (error instanceof ErrorPipeline) return NextResponse.json({ error: error.message }, { status: error.status });
  console.error(`[visita-agenda] Error al ${donde}:`, error);
  return NextResponse.json({ error: "Error interno" }, { status: 500 });
}

export async function GET(req: Request, { params }: { params: { id: string } }) {
  const usuario = await usuarioDe();
  if (!usuario) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  const url = new URL(req.url);
  const dias = Math.min(Math.max(Math.trunc(Number(url.searchParams.get("dias")) || 14), 1), 42);
  try {
    return NextResponse.json(await agendaParaLead(params.id, usuario, url.searchParams.get("desde"), dias, url.searchParams.get("tomar") === "1"));
  } catch (error) {
    return respuestaDeError(error, "leer la agenda");
  }
}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  const usuario = await usuarioDe();
  if (!usuario) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "JSON inválido" }, { status: 400 });
  try {
    if (body.accion === "reprogramar") return NextResponse.json(await reprogramarVisita(params.id, usuario, body));
    if (body.accion === "cancelar") return NextResponse.json(await cancelarVisita(params.id, usuario, body));
    return NextResponse.json({ error: "Acción desconocida" }, { status: 400 });
  } catch (error) {
    return respuestaDeError(error, body.accion === "cancelar" ? "cancelar la visita" : "reprogramar la visita");
  }
}
