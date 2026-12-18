import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import prisma from "@/lib/prisma";
import { ASESORES_VISITA } from "@/lib/asesorVisita";

export const dynamic = "force-dynamic";

/**
 * ¿De qué asesor es esta persona? (18-12-2026). La llama el sitio al agendar
 * una visita, con la cabecera x-crm-api-key, para dársela a su asesor si está
 * libre a esa hora (ver src/lib/asesorVisita.ts).
 *
 * POST { email?, celular? } → { asesorId: string | null }
 * Solo responde el id si el lead es de Marcela, Orlando o Bárbara; nunca
 * devuelve otros datos del lead.
 */

function claveValida(recibida: string | null) {
  const esperada = process.env.CRM_API_KEY || "lomas_del_mar_secret_2026";
  if (!recibida) return false;
  const a = Buffer.from(recibida);
  const b = Buffer.from(esperada);
  return a.length === b.length && timingSafeEqual(a, b);
}

function variantesTelefono(celular: string) {
  const d = celular.replace(/\D/g, "");
  const nueve = d.slice(-9);
  if (nueve.length < 8) return [];
  return Array.from(new Set([celular, `+${d}`, d, nueve, `+56${nueve}`, `56${nueve}`])).filter(Boolean);
}

export async function POST(req: Request) {
  if (!claveValida(req.headers.get("x-crm-api-key"))) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }
  const d = (await req.json().catch(() => null)) as { email?: unknown; celular?: unknown } | null;
  const email = typeof d?.email === "string" ? d.email.trim().toLowerCase().slice(0, 200) : "";
  const celular = typeof d?.celular === "string" ? d.celular.trim().slice(0, 30) : "";

  try {
    const lead =
      (email
        ? await prisma.lead.findFirst({
            where: { email: { equals: email, mode: "insensitive" } },
            select: { assignedToId: true },
          })
        : null) ||
      (celular && variantesTelefono(celular).length
        ? await prisma.lead.findFirst({
            where: { phone: { in: variantesTelefono(celular) } },
            orderBy: { createdAt: "desc" },
            select: { assignedToId: true },
          })
        : null);
    const id = lead?.assignedToId;
    return NextResponse.json({ asesorId: id && ASESORES_VISITA.includes(id) ? id : null });
  } catch (error) {
    console.error("[visitas/dueno] Error:", error);
    return NextResponse.json({ asesorId: null });
  }
}
