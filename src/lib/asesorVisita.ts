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
 * Si el lead ya era de un asesor y la visita la hace otro, el lead sigue siendo
 * de su asesor y a los dos les llegan los avisos de la visita.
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

/**
 * Asesor de la próxima visita confirmada de esta persona. Lo usa Ali al pasar
 * el lead justo después de agendar, cuando la sincronización todavía no le
 * puso el bookingId al lead.
 */
export async function asesorDeProximaVisita(email?: string | null, telefono?: string | null): Promise<string | null> {
  const correo = (email || "").trim().toLowerCase();
  const nueve = (telefono || "").replace(/\D/g, "").slice(-9);
  if (!correo && nueve.length < 8) return null;
  try {
    const r = await queryExternal(
      `SELECT asesor FROM bookings
        WHERE status = 'confirmed' AND fecha > now() AND asesor IS NOT NULL
          AND (($1 <> '' AND lower(email) = $1) OR ($2 <> '' AND right(regexp_replace(celular, '\\D', '', 'g'), 9) = $2))
        ORDER BY created_at DESC LIMIT 1`,
      [correo, nueve.length >= 8 ? nueve : ""]
    );
    return valido(r.rows[0]?.asesor);
  } catch {
    return null;
  }
}
