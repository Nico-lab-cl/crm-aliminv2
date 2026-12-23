import { queryExternal } from "./externalDb";
import { BARBARA_ID, MARCELA_ID, ORLANDO_ID } from "./assignment";

/**
 * Asesor de cada visita (18-12-2026).
 *
 * Desde la agenda por asesor, el sitio elige quién hace la visita al agendarla
 * y lo guarda en bookings.asesor (ver aliminspa: src/lib/asesores-visita.ts):
 * el dueño del lead si está libre; si no, la rueda de visitas (45% Marcela,
 * 45% Orlando, 10% Bárbara) y Bárbara cuando los otros dos están ocupados.
 *
 * El lead sigue a la visita (Nicolás, 23-12-2026): si su asesor está ocupado a
 * esa hora, la visita y el lead pasan a quien la hace, sea Marcela, Orlando o
 * Bárbara. Al asesor anterior no se le avisa. Ver duenoConVisita.
 */

export const ASESORES_VISITA = [MARCELA_ID, ORLANDO_ID, BARBARA_ID];

const valido = (id: unknown): string | null =>
  typeof id === "string" && ASESORES_VISITA.includes(id) ? id : null;

/** Asesor guardado en la reserva del sitio. null si no tiene o la columna aún no existe. */
export async function asesorDeReserva(bookingId: string | null | undefined): Promise<string | null> {
  if (!bookingId) return null;
  try {
    const r = await queryExternal(`SELECT asesor FROM bookings WHERE id = $1`, [bookingId]);
    return valido(r.rows[0]?.asesor);
  } catch {
    return null;
  }
}

/** Con reserva o venta en curso el lead no cambia de asesor por agendar otra visita. */
const CON_RESERVA = ["RESERVADO", "RESERVA_POR_FIRMAR", "RESERVA_PAGADA", "PIE_POR_PAGAR", "PAGO_CUOTAS", "VENTA_CERRADA"];

/**
 * De quién queda el lead al agendar esta visita: de quien la hace si su asesor
 * está ocupado a esa hora; si no, sigue igual. Un lead sin asesor o de Nicolás
 * no se decide acá.
 *
 * Se comprueba que el asesor de verdad tenga otra visita: si el CRM no le
 * respondió al sitio, la visita pudo tocarle a otro con el asesor libre, y ahí
 * no pierde su lead. Las otras reservas de la misma persona no lo ocupan (al
 * reagendar se cancelan). Si el sitio no responde, lanza.
 */
export async function duenoConVisita(
  lead: { assignedToId: string; status?: string | null },
  bookingId: string,
  asesorVisita: string | null
): Promise<string> {
  const dueno = lead.assignedToId;
  if (!asesorVisita || asesorVisita === dueno || !ASESORES_VISITA.includes(dueno)) return dueno;
  if (CON_RESERVA.includes(lead.status || "")) return dueno;
  const r = await queryExternal(
    `SELECT 1 FROM bookings v JOIN bookings o
         ON o.id <> v.id AND o.status = 'confirmed' AND o.asesor = $1
        AND o.fecha > v.fecha - interval '1 hour' AND o.fecha < v.fecha + interval '1 hour'
        AND lower(trim(coalesce(o.email, ''))) <> lower(trim(coalesce(v.email, '')))
      WHERE v.id = $2 LIMIT 1`,
    [dueno, bookingId]
  );
  return r.rows.length ? asesorVisita : dueno;
}

/**
 * Quién hace cada visita confirmada entre dos fechas: bookingId → asesor. Vacío
 * si el sitio no responde (el calendario muestra entonces solo los leads propios).
 */
export async function asesoresDeVisitas(desde: Date, hasta: Date): Promise<Map<string, string>> {
  try {
    const r = await queryExternal(
      `SELECT id, asesor FROM bookings
        WHERE status = 'confirmed' AND asesor IS NOT NULL
          AND fecha >= $1::timestamptz - interval '1 day' AND fecha < $2::timestamptz + interval '1 day'`,
      [desde.toISOString(), hasta.toISOString()]
    );
    return new Map(r.rows.filter((b) => valido(b.asesor)).map((b) => [String(b.id), b.asesor as string]));
  } catch {
    return new Map();
  }
}

/**
 * Asesor de la próxima visita confirmada de esta persona. Lo usa Ali al pasar
 * el lead justo después de agendar, cuando la sincronización todavía no le
 * puso el bookingId al lead.
 */
export async function asesorDeProximaVisita(email?: string | null, telefono?: string | null): Promise<string | null> {
  try {
    return (await proximaVisita(email, telefono))?.asesor ?? null;
  } catch {
    return null;
  }
}

/** La última visita confirmada que agendó esta persona, con su asesor. Si el sitio no responde, lanza. */
export async function proximaVisita(email?: string | null, telefono?: string | null): Promise<{ id: string; asesor: string } | null> {
  const correo = (email || "").trim().toLowerCase();
  const nueve = (telefono || "").replace(/\D/g, "").slice(-9);
  if (!correo && nueve.length < 8) return null;
  const r = await queryExternal(
    `SELECT id, asesor FROM bookings
      WHERE status = 'confirmed' AND fecha > now() AND asesor IS NOT NULL
        AND (($1 <> '' AND lower(email) = $1) OR ($2 <> '' AND right(regexp_replace(celular, '\\D', '', 'g'), 9) = $2))
      ORDER BY created_at DESC LIMIT 1`,
    [correo, nueve.length >= 8 ? nueve : ""]
  );
  const asesor = valido(r.rows[0]?.asesor);
  return asesor ? { id: String(r.rows[0].id), asesor } : null;
}
