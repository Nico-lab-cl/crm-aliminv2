import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { conAutor, ErrorPipeline, leadDelUsuario } from "@/lib/pipeline";
import { instanteEnChile } from "@/lib/syncLeads";

/** "YYYY-MM-DDTHH:MM" sin zona es hora de Chile; un ISO con zona se respeta. */
function fechaDeVisita(valor: unknown): Date | undefined {
  if (!valor) return undefined;
  const t = String(valor);
  const local = t.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(:\d{2})?$/);
  const d = local ? instanteEnChile(local[1], local[2]) : new Date(t);
  return isNaN(d.getTime()) ? undefined : d;
}

export async function POST(
  req: Request,
  { params }: { params: { id: string } }
) {
  const session = (await getServerSession(authOptions as any)) as any;
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const { visitProject, lote, etapa, visitDate } = await req.json();
    await leadDelUsuario(params.id, { id: session.user?.id, role: session.user?.role });
    const previo = await prisma.lead.findUnique({ where: { id: params.id }, select: { notes: true } });
    const fecha = fechaDeVisita(visitDate);

    // El historial de etapas anota la visita a nombre del asesor.
    const autor = { usuarioId: session.user?.id, origen: "ASESOR", motivo: "Visita programada" };
    const updatedLead = await conAutor(autor, (tx) => tx.lead.update({
      where: { id: params.id },
      data: {
        visited: true,
        visitProject: visitProject || undefined,
        lote: lote || undefined,
        etapa: etapa || undefined,
        visitDate: fecha,
        interests: visitProject || undefined,
        // Se suma a las notas que ya tenía: antes las reemplazaba.
        notes: [previo?.notes, `Visita programada: ${visitProject} - Lote ${lote}, Etapa ${etapa}`].filter(Boolean).join("\n"),
        lastActivity: "Visita programada",
        status: "VISITA",
        visitReminderSent1d: false, // Reset reminders for the new date
        visitReminderSent1h: false,
      } as any,
    }));

    return NextResponse.json(updatedLead);
  } catch (error) {
    if (error instanceof ErrorPipeline) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("[visit] Error registrando la visita:", error);
    return NextResponse.json({ error: "Error registering visit" }, { status: 500 });
  }
}
