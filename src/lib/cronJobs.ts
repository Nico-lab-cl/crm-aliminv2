import prisma from "./prisma";
import { getNextAdvisorId, isWithinAssignmentWindow, MARCELA_ID, ORLANDO_ID, BARBARA_ID } from "./assignment";
import { createNotification } from "./notifications";
import { asesorDeReserva } from "./asesorVisita";

/**
 * A quién le llega el recordatorio de la visita: al asesor del lead y, si la
 * visita la hace otro (agenda por asesor, 18-12-2026), también a ese.
 */
async function asesoresDelRecordatorio(lead: { assignedToId: string; bookingId?: string | null }): Promise<string[]> {
  const deLaVisita = await asesorDeReserva(lead.bookingId);
  return deLaVisita && deLaVisita !== lead.assignedToId ? [lead.assignedToId, deLaVisita] : [lead.assignedToId];
}

export async function runProcessBacklog() {
  const { syncExternalBookings, syncExternalLeads, syncReservationLeads } = await import("./syncLeads");

  try {
    await syncExternalBookings();
  } catch (syncErr) {
    console.error("Booking sync failed in process-backlog cron", syncErr);
  }

  try {
    await syncExternalLeads();
  } catch (syncErr) {
    console.error("External leads sync failed in process-backlog cron", syncErr);
  }

  try {
    await syncReservationLeads();
  } catch (syncErr) {
    console.error("Reservation leads sync failed in process-backlog cron", syncErr);
  }

  if (!isWithinAssignmentWindow()) {
    return { message: "Outside assignment window (9 AM - 12 AM Chile). Skipping distribution." };
  }

  const lead = await (prisma as any).lead.findFirst({
    where: { assignedToId: null },
    orderBy: { createdAt: "asc" },
  });

  if (!lead) {
    return { message: "No unassigned leads in backlog." };
  }

  const isMetaLead = lead.source === "META" || lead.utmSource === "facebook" || lead.utmSource === "instagram";
  const allowedIds = isMetaLead ? [MARCELA_ID, ORLANDO_ID, BARBARA_ID] : undefined;

  const assignedToId = await getNextAdvisorId(allowedIds, lead.source);

  if (!assignedToId) {
    return { message: "Could not determine advisor or assignment logic returned null." };
  }

  await (prisma as any).lead.update({
    where: { id: lead.id },
    data: { assignedToId },
  });

  try {
    await createNotification({
      userId: assignedToId,
      title: "Nuevo Lead Asignado (Backlog) 📥",
      body: `Se te ha asignado un lead de ${lead.source}: ${lead.firstName} ${lead.lastName || ''}`,
      leadId: lead.id,
      type: "ASSIGNMENT",
    });
  } catch (notifErr) {
    console.error("Failed to send backlog assignment notification:", notifErr);
  }

  return {
    success: true,
    lead: { id: lead.id, email: lead.email, source: lead.source },
    assignedTo: assignedToId,
  };
}

/** Etapas en que ya no se espera la visita. */
const VISITA_CERRADOS = ["PERDIDO", "RESERVADO", "RESERVA_POR_FIRMAR", "RESERVA_PAGADA", "PIE_POR_PAGAR", "PAGO_CUOTAS", "VENTA_CERRADA"];
const horaDeVisita = (d: Date) =>
  new Date(d).toLocaleTimeString("es-CL", { timeZone: "America/Santiago", hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * Avisos al ASESOR la víspera (23-25 h antes) y 1 h antes de la visita.
 * Antes solo corrían si alguien llamaba a /api/cron/visit-reminders y nadie
 * lo hacía (30-11-2026: ningún aviso salió para las 6 visitas del 28-29).
 * Ahora también corre cada 10 min desde instrumentation.ts. El recordatorio
 * al cliente está en recordatorioVisita.ts.
 */
export async function runVisitReminders() {
  const now = new Date();

  const dayStart = new Date(now.getTime() + 23 * 60 * 60 * 1000);
  const dayEnd = new Date(now.getTime() + 25 * 60 * 60 * 1000);

  const hourStart = new Date(now.getTime() + 50 * 60 * 1000);
  const hourEnd = new Date(now.getTime() + 70 * 60 * 1000);

  console.log(`[Cron] Checking reminders at ${now.toISOString()}`);

  const leads1d = await (prisma as any).lead.findMany({
    where: {
      // No solo "VISITA": el asesor puede haber movido la etapa y la visita sigue en pie (30-11-2026).
      status: { notIn: VISITA_CERRADOS },
      visitReminderSent1d: false,
      visitDate: { gte: dayStart, lte: dayEnd },
    },
  });

  for (const lead of leads1d) {
    if (lead.assignedToId) {
      for (const userId of await asesoresDelRecordatorio(lead)) {
        await createNotification({
          userId,
          title: "🗓️ Visita mañana: confírmala",
          body: `Mañana a las ${horaDeVisita(lead.visitDate)} tienes visita con ${[lead.firstName, lead.lastName].filter(Boolean).join(" ")} en ${lead.visitProject}. Llámalo o escríbele hoy para confirmar que viene.`,
          leadId: lead.id,
          type: "REMINDER",
        });
      }
      await (prisma as any).lead.update({
        where: { id: lead.id },
        data: { visitReminderSent1d: true },
      });
    }
  }

  const leads1h = await (prisma as any).lead.findMany({
    where: {
      status: { notIn: VISITA_CERRADOS },
      visitReminderSent1h: false,
      visitDate: { gte: hourStart, lte: hourEnd },
    },
  });

  for (const lead of leads1h) {
    if (lead.assignedToId) {
      for (const userId of await asesoresDelRecordatorio(lead)) {
        await createNotification({
          userId,
          title: "⚠️ Visita en 1 Hora",
          body: `Tienes una visita programada en menos de una hora con ${lead.firstName} en ${lead.visitProject}.`,
          leadId: lead.id,
          type: "REMINDER",
        });
      }
      await (prisma as any).lead.update({
        where: { id: lead.id },
        data: { visitReminderSent1h: true },
      });
    }
  }

  return {
    success: true,
    processed: { oneDay: leads1d.length, oneHour: leads1h.length },
  };
}
