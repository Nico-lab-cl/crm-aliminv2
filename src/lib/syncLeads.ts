import prisma from "./prisma";
import { queryExternal } from "./externalDb";
import externalPrisma from "./externalPrisma";
import { getNextAdvisorId, getAsesorVisitasYPuntaje, MARCELA_ID, ORLANDO_ID, BARBARA_ID } from "./assignment";
import { createNotification } from "./notifications";
import { ASESORES_VISITA, asesorDeReserva } from "./asesorVisita";

const NICOLAS_ID = "initial-admin-id";

/**
 * Un lead web encontrado despues de este plazo ya no se anuncia como nuevo:
 * entra al CRM con su fecha real y sin escalera de recordatorios.
 */
const PLAZO_LEAD_NUEVO_MS = 48 * 60 * 60 * 1000;

type OpcionesSync = {
  /**
   * Limita la lectura de la base externa a los ultimos N dias. El temporizador
   * de instrumentation.ts lo usa para no reescribir la tabla completa cada dos
   * minutos; el sync on-demand del listado sigue leyendo todo.
   */
  ultimosDias?: number;
};

/**
 * Un solo sync de cada tipo a la vez dentro del proceso.
 *
 * El temporizador y el sync on-demand del listado pueden coincidir. Si corren
 * en paralelo, los dos ven el mismo lead como nuevo y los dos mandan el aviso.
 * Quien llega mientras hay uno en curso espera ese mismo resultado.
 */
const syncsEnCurso = new Map<string, Promise<any>>();

function unaVezALaVez<T>(nombre: string, trabajo: () => Promise<T>): Promise<T> {
  const enCurso = syncsEnCurso.get(nombre);
  if (enCurso) return enCurso;
  const promesa = trabajo().finally(() => syncsEnCurso.delete(nombre));
  syncsEnCurso.set(nombre, promesa);
  return promesa;
}

function esRegistroDuplicado(error: any) {
  return error?.code === "P2002";
}

/**
 * Arma el instante de una visita a partir de la fecha y la hora que el cliente
 * eligio, que son hora de Chile. new Date("YYYY-MM-DDTHH:MM") las interpretaria
 * con la zona del servidor, y el contenedor corre en UTC: la visita quedaba
 * corrida 3 o 4 horas y el recordatorio de "visita en 1 hora" salia a destiempo.
 */
export function instanteEnChile(fecha: string, hora: string): Date {
  const [y, m, d] = fecha.split("-").map(Number);
  let [hh, mm] = hora.split(":").map(Number);
  if (!Number.isFinite(hh)) hh = 12;
  if (!Number.isFinite(mm)) mm = 0;

  const comoSiFueraUtc = Date.UTC(y, m - 1, d, hh, mm);
  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Santiago",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(comoSiFueraUtc));
  const parte = (tipo: string) => Number(partes.find(p => p.type === tipo)?.value);
  const vistoEnChile = Date.UTC(parte("year"), parte("month") - 1, parte("day"), parte("hour") % 24, parte("minute"));

  // Desfase de Santiago respecto de UTC en esa fecha (-3h o -4h segun horario de verano).
  const desfase = vistoEnChile - comoSiFueraUtc;
  return new Date(comoSiFueraUtc - desfase);
}

export function syncExternalLeads(opciones: OpcionesSync = {}) {
  // La clave separa el sync acotado del completo: el on-demand del listado no
  // debe quedarse con el resultado de una pasada que solo miro 3 dias.
  return unaVezALaVez(`leads-${opciones.ultimosDias ?? "todo"}`, () => syncExternalLeadsInterno(opciones));
}

async function syncExternalLeadsInterno({ ultimosDias }: OpcionesSync) {
  console.log("Starting external leads sync...");

  try {
    const filtroFecha = ultimosDias
      ? `WHERE created_at > now() - interval '${Math.floor(ultimosDias)} days'`
      : "";

    // 1. Fetch from External DB
    const res = await queryExternal(`
      SELECT id, nombre as "firstName", '' as "lastName", email, celular as phone,
             proyecto as "externalProject", ciudad as city, created_at as "createdAt",
             utm_source as "utmSource", utm_medium as "utmMedium",
             utm_campaign as "utmCampaign", utm_content as "utmContent",
             utm_term as "utmTerm",
             -- Por JSON y no por nombre de columna: como_conocio se agrego a
             -- mano en la base de la web, y si en algun ambiente falta, esto
             -- devuelve null en vez de tirar abajo el sync completo.
             to_jsonb(leads) ->> 'como_conocio' as "comoConocio"
      FROM leads
      ${filtroFecha}
      UNION ALL
      SELECT id, '' as "firstName", '' as "lastName", email, '' as phone,
             'Newsletter' as "externalProject", '' as city, created_at as "createdAt",
             null as "utmSource", null as "utmMedium",
             null as "utmCampaign", null as "utmContent",
             null as "utmTerm", null as "comoConocio"
      FROM newsletter_subscribers
      ${filtroFecha}
    `);

    const externalLeads = res.rows;
    console.log(`Found ${externalLeads.length} leads in external database.`);

    // 2. Upsert into local DB
    let syncedCount = 0;
    for (const ext of externalLeads) {
      if (!ext.email) continue;

      const emailLower = ext.email.toLowerCase();

      try {
        // Check if lead exists to determine if we should auto-assign
        const existingLead = await (prisma as any).lead.findUnique({
          where: { email: emailLower },
          select: { id: true, assignedToId: true }
        });

        const isNewsletter = ext.externalProject === 'Newsletter';

        let assignedToId = existingLead?.assignedToId || null;
        if (isNewsletter) {
          // Los leads de Newsletter siempre van al admin Nicolas, nunca al round-robin
          assignedToId = NICOLAS_ID;
        } else if (!assignedToId) {
          assignedToId = await getNextAdvisorId(undefined, 'web aliminspa.cl');
        }

        const isMinipie = ext.externalProject?.toUpperCase().includes('MINIPIE');
        const tags = isMinipie ? 'Minipie' : undefined;

        const datos = {
          firstName: ext.firstName,
          phone: ext.phone,
          source: ext.externalProject === 'Newsletter' ? 'Newsletter' : 'web aliminspa.cl',
          city: ext.city,
          interests: ext.externalProject !== 'Newsletter' ? ext.externalProject : undefined,
          tags: tags,
          utmSource: ext.utmSource,
          utmMedium: ext.utmMedium,
          utmCampaign: ext.utmCampaign,
          utmContent: ext.utmContent,
          utmTerm: ext.utmTerm,
          comoConocio: ext.comoConocio || undefined,
          assignedToId: assignedToId,
        };

        if (existingLead) {
          // Un lead que ya esta en el CRM no se pisa. Casi siempre llego antes
          // por el webhook de aliminspa.cl, que manda el nombre partido en
          // firstName/lastName; reescribirle firstName con el nombre completo
          // dejaba la ficha como "Juan Perez Perez". Tampoco se le cambia el
          // asesor: un lead de un asesor que se suscribe al newsletter no debe
          // pasar a Nicolas. Solo se completa el asesor si no tenia.
          if (!existingLead.assignedToId && assignedToId) {
            await (prisma as any).lead.update({
              where: { id: existingLead.id },
              data: { assignedToId },
            });
          }
          syncedCount++;
          continue;
        }

        // isRecent: el cliente escribio hace menos de 48 horas. Solo esos se
        // anuncian como nuevos; un lead viejo que aparece tarde (backfill,
        // cambio de email, restore de la base) entra en silencio.
        const isRecent =
          Date.now() - new Date(ext.createdAt).getTime() < PLAZO_LEAD_NUEVO_MS;

        let created;
        try {
          created = await (prisma as any).lead.create({
            data: {
              ...datos,
              email: emailLower,
              status: 'NUEVO',
              // Un lead reciente cuenta desde que llega al CRM, no desde que el
              // cliente lleno el formulario. Si no, el sync atrasado lo mostraba
              // con fecha pasada y los recordatorios de "5 minutos" y "1 dia"
              // saltaban en el mismo minuto en que el asesor lo recibia.
              createdAt: isRecent ? new Date() : new Date(ext.createdAt),
              // Los viejos y los de Newsletter no entran a la escalera de
              // recordatorios: nadie recibio un aviso de "nuevo" por ellos.
              followupStage: isRecent && !isNewsletter ? 0 : 3,
            },
          });
        } catch (createErr) {
          // Otra instancia del CRM lo creo en paralelo: esa ya mando el aviso.
          if (esRegistroDuplicado(createErr)) continue;
          throw createErr;
        }

        if (!isNewsletter && isRecent && assignedToId) {
          try {
            await createNotification({
              userId: assignedToId,
              title: "🌐 Nuevo Lead Web",
              body: ext.externalProject
                ? `${ext.firstName} está interesado/a en ${ext.externalProject}`
                : `${ext.firstName} envió una consulta desde aliminspa.cl`,
              leadId: created.id,
              type: "NEW_LEAD",
            });
          } catch (notifErr) {
            console.error("Failed to send web lead notification:", notifErr);
          }
        }

        syncedCount++;
      } catch (upsertError) {
        console.error(`Error syncing lead ${ext.email}:`, upsertError);
      }
    }

    console.log(`Sync completed. Successfully synced ${syncedCount} leads.`);
    return { success: true, count: syncedCount };
  } catch (error) {
    console.error("Critical error during external sync:", error);
    return { success: false, error };
  }
}

export async function syncReservationLeads() {
  console.log("Starting external reservations sync (Lomas del Mar)...");
  
  try {
    // 1. Fetch from External DB (db-alimin) using raw SQL for Reservation + Lot join
    const reservations: any = await (externalPrisma as any).$queryRawUnsafe(`
      SELECT 
        r.id, 
        r.name as "firstName", 
        r.email, 
        r.phone, 
        r.pipeline_stage as status, 
        r.utm_campaign as "utmCampaign",
        r.utm_source as "utmSource",
        r.utm_medium as "utmMedium",
        r.created_at as "createdAt",
        l.number as "lote",
        l.stage as "etapa"
      FROM "Reservation" r
      LEFT JOIN "Lot" l ON r.lot_id = l.id
      WHERE r.email IS NOT NULL 
        AND (r.status = 'paid' OR r.pipeline_stage ILIKE '%PAGADA%' OR r.status = 'confirmado')
    `);

    console.log(`Found ${reservations.length} reservations in external database.`);

    // 2. Upsert into local DB
    let syncedCount = 0;
    for (const res of reservations) {
      if (!res.email) continue;
      const emailLower = res.email.toLowerCase();

      try {
        // Fetch existing lead to preserve source and assignment if it exists
        const existingLead = await (prisma as any).lead.findUnique({
          where: { email: emailLower },
          select: { source: true, assignedToId: true }
        });

        let assignedToId = existingLead?.assignedToId || null;
        if (!assignedToId) {
          const leadSource = existingLead?.source || "lomasdelmar";
          assignedToId = await getNextAdvisorId(undefined, leadSource);
        }

        await (prisma as any).lead.upsert({
          where: { email: emailLower },
          update: {
            firstName: res.firstName,
            phone: res.phone,
            // Preserve original source (Meta, CSV, TikTok) if it exists
            source: existingLead?.source || "lomasdelmar",
            interests: "Lomas del Mar",
            lote: res.lote?.toString(),
            etapa: res.etapa?.toString(),
            utmCampaign: res.utmCampaign,
            utmSource: res.utmSource,
            utmMedium: res.utmMedium,
            status: res.status || 'RESERVADO',
            updatedAt: new Date(),
            assignedToId: assignedToId,
          },
          create: {
            email: emailLower,
            firstName: res.firstName,
            phone: res.phone,
            source: "lomasdelmar",
            interests: "Lomas del Mar",
            lote: res.lote?.toString(),
            etapa: res.etapa?.toString(),
            utmCampaign: res.utmCampaign,
            utmSource: res.utmSource,
            utmMedium: res.utmMedium,
            status: res.status || 'RESERVADO',
            createdAt: new Date(res.createdAt || Date.now()),
            assignedToId: assignedToId,
          }
        });
        syncedCount++;
      } catch (upsertError) {
        console.error(`Error syncing reservation lead ${res.email}:`, upsertError);
      }
    }

    console.log(`Reservation sync completed. Successfully synced ${syncedCount} leads.`);
    return { success: true, count: syncedCount };
  } catch (error: any) {
    console.error("Critical error during reservation sync:", error);
    return { success: false, error: error.message };
  }
}

const nombresAsesor = new Map<string, string>();
async function nombreAsesor(id: string): Promise<string> {
  if (!nombresAsesor.has(id)) {
    const u = await prisma.user.findUnique({ where: { id }, select: { name: true } });
    nombresAsesor.set(id, (u?.name || "otro asesor").split(" ")[0]);
  }
  return nombresAsesor.get(id)!;
}

const LINEA_VISITA_WEB = "Visita programada vía web:";

/** Notas con la línea de la visita web cambiada por la nueva (o agregada al final). */
export function conLineaDeVisita(notas: string | null | undefined, linea: string): string {
  const resto = (notas || "").split("\n").filter((l) => !l.startsWith(LINEA_VISITA_WEB));
  return [...resto, linea].filter((l) => l.trim()).join("\n");
}

/** ¿El asesor tiene otra visita confirmada que se cruza con esta (bloques de 1 h)? */
async function tieneOtraVisita(asesorId: string, bookingId: string, inicio: Date): Promise<boolean> {
  try {
    const r = await queryExternal(
      `SELECT 1 FROM bookings
        WHERE status = 'confirmed' AND asesor = $1 AND id <> $2
          AND fecha > $3::timestamptz - interval '1 hour' AND fecha < $3::timestamptz + interval '1 hour'
        LIMIT 1`,
      [asesorId, bookingId, inicio.toISOString()]
    );
    return r.rows.length > 0;
  } catch {
    return false;
  }
}

function fechaCorta(d: Date): string {
  return d.toLocaleString("es-CL", { timeZone: "America/Santiago", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function syncExternalBookings(opciones: OpcionesSync = {}) {
  return unaVezALaVez(`visitas-${opciones.ultimosDias ?? "todo"}`, () => syncExternalBookingsInterno(opciones));
}

async function syncExternalBookingsInterno({ ultimosDias }: OpcionesSync) {
  console.log("Starting external bookings sync...");
  try {
    const filtroFecha = ultimosDias
      ? `AND created_at > now() - interval '${Math.floor(ultimosDias)} days'`
      : "";

    // 1. Fetch bookings from External DB (bookings table)
    const res = await queryExternal(`
      SELECT id, nombre, email, celular, proyecto, fecha, hora, status, created_at as "createdAt"
      FROM bookings
      WHERE status = 'confirmed'
      ${filtroFecha}
      ORDER BY created_at ASC
    `);

    const externalBookings = res.rows;
    console.log(`Found ${externalBookings.length} bookings in external database.`);

    // El lead guarda una sola reserva (bookingId). Si un email tiene varias,
    // sincronizar todas las hace pisarse en cada pasada y el asesor recibe un
    // aviso nuevo cada vez; por eso solo cuenta la mas reciente.
    const ultimaReservaPorEmail = new Map<string, string>();
    for (const booking of externalBookings) {
      if (booking.email) ultimaReservaPorEmail.set(booking.email.toLowerCase(), booking.id);
    }

    let syncedCount = 0;

    for (const booking of externalBookings) {
      if (!booking.email) continue;
      const emailLower = booking.email.toLowerCase();
      if (ultimaReservaPorEmail.get(emailLower) !== booking.id) continue;

      try {
        // 2. Check if booking already synced
        const existingBookingLead = await (prisma as any).lead.findFirst({
          where: { bookingId: booking.id },
          select: { id: true }
        });

        if (existingBookingLead) {
          // Already synced!
          continue;
        }

        // 3. Parse and combine fecha + hora
        const bookingDate = new Date(booking.fecha);
        const year = bookingDate.getFullYear();
        const month = String(bookingDate.getMonth() + 1).padStart(2, '0');
        const day = String(bookingDate.getDate()).padStart(2, '0');
        const dateStr = `${year}-${month}-${day}`;
        const timePart = booking.hora || "12:00";
        const visitDate = instanteEnChile(dateStr, timePart);

        // Check if there is an existing lead with this email
        const existingLead = await (prisma as any).lead.findUnique({
          where: { email: emailLower },
          select: { id: true, assignedToId: true, source: true, notes: true, bookingId: true, visitDate: true, visitProject: true }
        });
        const lineaVisita = `${LINEA_VISITA_WEB} ${booking.proyecto} para el ${dateStr} a las ${timePart}`;
        // Reagendó: el lead ya tenía otra reserva de la web.
        const reagendo = Boolean(existingLead?.bookingId && existingLead.bookingId !== booking.id);

        let leadId;
        let assignedToId;
        // Agenda por asesor (18-12-2026): el sitio ya eligió quién hace la
        // visita. Las reservas antiguas no lo tienen: rueda Marcela/Orlando.
        const asesorVisita = await asesorDeReserva(booking.id);
        const notaAsesor = asesorVisita ? ` · Visita a cargo de ${await nombreAsesor(asesorVisita)}` : "";

        if (existingLead) {
          // Keep existing advisor if already assigned (so test leads stay with Nicolas)
          assignedToId = existingLead.assignedToId;

          // Sin asesor, o suscriptor del Newsletter que quedó a nombre de
          // Nicolás solo para guardarlo: el lead pasa al asesor de la visita.
          // Las agendas van a los asesores (Nicolás, 21-12-2026).
          const soloNewsletter = existingLead.source === "Newsletter" && assignedToId === NICOLAS_ID;
          if (!assignedToId || soloNewsletter) {
            assignedToId = asesorVisita || (await getAsesorVisitasYPuntaje("VISITA"));
          }

          // Update existing lead
          const updatedLead = await (prisma as any).lead.update({
            where: { email: emailLower },
            data: {
              bookingId: booking.id,
              visited: true,
              visitDate: visitDate,
              visitProject: booking.proyecto,
              status: "VISITA",
              lastActivity: "Visita programada (Web)",
              // Visita nueva: sus avisos de víspera y de 1 h al asesor parten de cero.
              visitReminderSent1d: false,
              visitReminderSent1h: false,
              // Se suma a las notas que ya tenía (por ejemplo, lo que anotó Ali
              // de la conversación): antes las reemplazaba y el asesor perdía el contexto.
              // La línea de la visita anterior sí se cambia por la nueva: al
              // reagendar quedaban dos y parecía que tenía dos visitas.
              notes: conLineaDeVisita(existingLead.notes, `${lineaVisita}${notaAsesor}`),
              assignedToId: assignedToId,
            }
          });
          leadId = updatedLead.id;
        } else {
          // Lead nuevo: queda del asesor de la visita (o rueda Marcela/Orlando si la reserva no lo trae).
          assignedToId = asesorVisita || (await getAsesorVisitasYPuntaje("VISITA"));

          // Create new lead
          const newLead = await (prisma as any).lead.create({
            data: {
              email: emailLower,
              firstName: booking.nombre,
              phone: booking.celular,
              source: "web aliminspa.cl",
              interests: booking.proyecto,
              visited: true,
              visitDate: visitDate,
              visitProject: booking.proyecto,
              status: "VISITA",
              lastActivity: "Visita programada (Web)",
              notes: `${lineaVisita}${notaAsesor}`,
              bookingId: booking.id,
              assignedToId: assignedToId,
            }
          });
          leadId = newLead.id;
        }

        // 4. Create notification
        // Solo por visitas que todavia no ocurren: una agenda vieja que aparece
        // tarde se registra igual, pero avisarla ya no le sirve a nadie.
        if (assignedToId && visitDate.getTime() > Date.now()) {
          // La visita la hace otro asesor: el lead sigue siendo de su asesor y
          // les llega aviso a los dos. Un lead que atiende Ali (de Nicolás) lo
          // pasa pasarAlAsesor con su aviso. "Tenías otra a esa hora" solo si es
          // verdad: la visita también puede llegarle a otro por la rueda.
          const otroHaceLaVisita = asesorVisita && asesorVisita !== assignedToId && Boolean(assignedToId) && ASESORES_VISITA.includes(assignedToId as string);
          const quienVisita = otroHaceLaVisita ? await nombreAsesor(asesorVisita) : null;
          const duenoOcupado = otroHaceLaVisita ? await tieneOtraVisita(assignedToId as string, booking.id, visitDate) : false;
          const verbo = reagendo ? "reagendó su visita para" : "agendó para";
          const antes = reagendo && existingLead?.visitDate
            ? ` (antes: ${existingLead.visitProject || booking.proyecto} el ${fechaCorta(new Date(existingLead.visitDate))})`
            : "";
          try {
            await createNotification({
              userId: assignedToId,
              title: reagendo ? "🔁 Visita reagendada" : "🗓️ Nueva Visita Agendada",
              body: `${booking.nombre} ${verbo} ${booking.proyecto} el ${dateStr} a las ${timePart}${antes}${
                quienVisita
                  ? `. La visita la hace ${quienVisita}${duenoOcupado ? " (tú tenías otra a esa hora)" : ""}; el lead sigue siendo tuyo.`
                  : ""
              }`,
              leadId: leadId,
              type: "VISIT",
            });
            if (otroHaceLaVisita) {
              await createNotification({
                userId: asesorVisita,
                title: "🗓️ Te toca una visita",
                body: `${booking.nombre} ${verbo} ${booking.proyecto} el ${dateStr} a las ${timePart}. ${
                  duenoOcupado ? "Su asesor estaba ocupado a esa hora: la visita la haces tú." : "La visita la haces tú; el lead sigue siendo de su asesor."
                }`,
                leadId: leadId,
                type: "VISIT",
              });
            }
          } catch (notifErr) {
            console.error("Failed to send booking notification:", notifErr);
          }
        }

        syncedCount++;
      } catch (bookingError) {
        console.error(`Error syncing booking ${booking.id}:`, bookingError);
      }
    }

    console.log(`Booking sync completed. Successfully synced ${syncedCount} bookings.`);
    try {
      const completadas = await completarAsesorDeReservas();
      if (completadas) console.log(`[visitas] ${completadas} reservas del sitio quedaron con su asesor.`);
    } catch (error) {
      console.error("[visitas] No se pudo completar el asesor de las reservas:", error);
    }
    try {
      const canceladas = await syncVisitasCanceladas();
      if (canceladas) console.log(`[visitas] ${canceladas} visitas canceladas sacadas de la agenda.`);
    } catch (error) {
      console.error("[visitas] Falló la revisión de visitas canceladas:", error);
    }
    return { success: true, count: syncedCount };

  } catch (error: any) {
    console.error("Critical error during bookings sync:", error);
    return { success: false, error: error.message };
  }
}

/**
 * Agenda por asesor (18-12-2026): las visitas futuras agendadas antes del
 * cambio no traen asesor en el sitio, y una reserva sin asesor ocupa la hora
 * para todo el equipo. Acá se les anota el asesor del lead (el que la hace),
 * para que esa hora quede libre para los otros dos.
 */
async function completarAsesorDeReservas(): Promise<number> {
  const res = await queryExternal(
    `SELECT id FROM bookings WHERE status = 'confirmed' AND fecha > now() AND asesor IS NULL LIMIT 200`
  );
  if (!res.rows.length) return 0;
  const leads = await prisma.lead.findMany({
    where: { bookingId: { in: res.rows.map((r: { id: string }) => r.id) }, assignedToId: { in: ASESORES_VISITA } },
    select: { bookingId: true, assignedToId: true },
  });
  let n = 0;
  for (const l of leads) {
    const r = await queryExternal(
      `UPDATE bookings SET asesor = $1, asesor_motivo = 'previa' WHERE id = $2 AND asesor IS NULL`,
      [l.assignedToId, l.bookingId]
    );
    n += r.rowCount || 0;
  }
  return n;
}

/**
 * Visitas canceladas (30-11-2026). Ali cancela la reserva en el sitio
 * (bookings.status = 'cancelled') cuando la persona lo pide, o la reemplaza
 * al reagendar. Acá el lead deja de tener esa visita: sin esto seguía en la
 * agenda, el asesor iba al terreno y quedaba marcado "No llegó" (Italo,
 * 29-11-2026, había cancelado por Instagram el día antes).
 *
 * Si la persona ya tiene otra visita confirmada (reagendó), no se avisa nada:
 * la visita nueva entra por el sync de arriba con su propio aviso.
 */
async function syncVisitasCanceladas(): Promise<number> {
  const res = await queryExternal(`
    SELECT id, email, proyecto, fecha, hora
      FROM bookings
     WHERE status = 'cancelled' AND fecha > now() - interval '1 day'
  `);
  let n = 0;
  for (const b of res.rows) {
    const lead = await (prisma as any).lead.findFirst({
      where: { bookingId: b.id },
      select: { id: true, firstName: true, lastName: true, assignedToId: true, status: true },
    });
    if (!lead) continue;

    const otra = await queryExternal(
      `SELECT 1 FROM bookings WHERE lower(email) = lower($1) AND status = 'confirmed' AND fecha > now() LIMIT 1`,
      [b.email]
    );
    if (otra.rows.length) continue; // Reagendó: el sync de visitas pone la nueva.

    const dia = new Date(b.fecha).toLocaleDateString("es-CL", { timeZone: "America/Santiago", weekday: "long", day: "numeric", month: "numeric" });
    const cuando = `${b.proyecto} el ${dia} a las ${b.hora}`;
    await (prisma as any).lead.update({
      where: { id: lead.id },
      data: {
        bookingId: null,
        visited: false,
        visitDate: null,
        status: lead.status === "VISITA" ? "CONTACTADO" : lead.status,
        lastActivity: "Canceló la visita",
        lastNoteAt: new Date(),
      },
    });
    await prisma.$executeRaw`
      INSERT INTO lead_seguimientos (lead_id, usuario_id, tipo, resultado, nota)
      VALUES (${lead.id}, NULL, 'NOTA', 'Canceló la visita', ${`Canceló su visita a ${cuando} (con Ali).`})`;
    if (lead.assignedToId) {
      const nombre = [lead.firstName, lead.lastName].filter(Boolean).join(" ") || "El cliente";
      await createNotification({
        userId: lead.assignedToId,
        title: "❌ Visita cancelada",
        body: `${nombre} canceló su visita a ${cuando}. Ya no está en tu agenda.`,
        leadId: lead.id,
        type: "VISIT",
      }).catch((error) => console.error("[visitas] No salió el aviso de visita cancelada:", error));
    }
    n++;
  }
  return n;
}
