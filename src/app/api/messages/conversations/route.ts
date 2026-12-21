import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { DUENO_MIENTRAS_ALI, NOTA_BOTON_ASESOR, filtroBandeja } from "@/lib/ali";
import { WHATSAPP_ASESORES } from "@/lib/whatsappAsesor";

export async function GET(req: Request) {
  const session = (await getServerSession(authOptions as any)) as any;
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Solo chat web atendido por Ali y, para un asesor, solo lo suyo o lo que
    // no tiene dueño (ver filtroBandeja en lib/ali.ts).
    const conversations = await prisma.conversation.findMany({
      where: filtroBandeja(session.user),
      include: {
        lead: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            assignedToId: true,
            status: true,
            rating: true,
            assignedTo: {
              select: { name: true, image: true }
            }
          }
        },
        messages: {
          orderBy: { createdAt: "desc" },
          take: 1,
        }
      },
      orderBy: { updatedAt: "desc" }
    });

    // Chats sin lead en que Ali dio el WhatsApp de un asesor: no hay ficha que
    // diga de quién son, así que se marca a qué asesor se le avisó.
    const sinLead = conversations.filter((c) => !c.leadId).map((c) => c.id);
    const notas = sinLead.length
      ? await prisma.message.findMany({
          where: { conversationId: { in: sinLead }, sourceType: "EVENTO", text: { startsWith: NOTA_BOTON_ASESOR } },
          orderBy: { createdAt: "asc" },
          select: { conversationId: true, text: true },
        })
      : [];
    const avisados = new Map<string, { id: string; nombre: string }>();
    for (const n of notas) {
      const nombre = n.text.slice(NOTA_BOTON_ASESOR.length).split(":")[0].trim();
      const id = Object.keys(WHATSAPP_ASESORES).find((k) => WHATSAPP_ASESORES[k].nombre === nombre);
      if (id) avisados.set(n.conversationId, { id, nombre });
    }

    // El lead que Ali tiene a nombre de Nicolás se muestra "Sin asignar": así
    // lo anuncia el grupo y el primero que responde se lo queda.
    const visibles = conversations.map((c) => ({
      ...c,
      lead:
        c.lead?.assignedToId === DUENO_MIENTRAS_ALI
          ? { ...c.lead, assignedToId: null, assignedTo: null }
          : c.lead,
      asesorAvisado: avisados.get(c.id) ?? null,
    }));

    return NextResponse.json(visibles);
  } catch (error) {
    console.error("Error fetching conversations:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
