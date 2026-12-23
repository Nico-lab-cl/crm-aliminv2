import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { asesoresDeVisitas } from "@/lib/asesorVisita";
import { nombreAsesor } from "@/lib/syncLeads";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const session = await getServerSession(authOptions as any);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const month = searchParams.get("month"); // format: YYYY-MM

  if (!month) {
    return NextResponse.json({ error: "month parameter is required (YYYY-MM)" }, { status: 400 });
  }

  const [year, mon] = month.split("-").map(Number);
  const startDate = new Date(year, mon - 1, 1);
  const endDate = new Date(year, mon, 1); // first day of next month

  const userSession = session as any;

  // --- TRIGGER SYNC ---
  try {
    const { syncExternalBookings } = await import("@/lib/syncLeads");
    await syncExternalBookings();
  } catch (syncErr) {
    console.error("Booking sync failed, continuing with local data", syncErr);
  }

  try {
    let where: any = {
      visited: true,
      visitDate: {
        gte: startDate,
        lt: endDate,
      },
    };

    // Cada asesor ve las visitas de sus leads y las que hace él aunque el lead
    // sea de otro (agenda por asesor; Marcela, 23-12-2026, no veía la suya).
    const miId = userSession?.user?.id;
    const asesores = await asesoresDeVisitas(startDate, endDate);
    if (userSession?.user?.role !== "ADMIN") {
      const lasQueHago = Array.from(asesores).filter(([, asesor]) => asesor === miId).map(([id]) => id);
      where.OR = [{ assignedToId: miId }, { bookingId: { in: lasQueHago } }];
    }

    const filas = await (prisma as any).lead.findMany({
      where,
      orderBy: { visitDate: "asc" },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        phone: true,
        visitDate: true,
        visitProject: true,
        lote: true,
        etapa: true,
        status: true,
        rating: true,
        bookingId: true,
        assignedToId: true,
        assignedTo: {
          select: { name: true },
        },
      },
    });

    // Solo si la visita la hace alguien distinto del dueño del lead.
    const visits = await Promise.all(
      filas.map(async ({ bookingId, assignedToId, ...v }: any) => {
        const asesor = bookingId ? asesores.get(bookingId) : undefined;
        return { ...v, visitaDe: asesor && asesor !== assignedToId ? await nombreAsesor(asesor) : null, laHagoYo: asesor === miId };
      })
    );

    return NextResponse.json({ visits });
  } catch (error: any) {
    console.error("Visits API Error:", error);
    return NextResponse.json({ error: "Error fetching visits", details: error.message }, { status: 500 });
  }
}
