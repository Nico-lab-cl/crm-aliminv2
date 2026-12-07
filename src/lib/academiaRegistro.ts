import prisma from "./prisma";
import { CAPSULAS } from "./academia";

/**
 * Registro de uso de la Academia (pedido de Nicolás, 07-12-2026: "cuántos
 * asesores han recurrido al módulo de academia").
 *
 * Una fila por asesor y cápsula. La entrada a la pantalla se guarda como la
 * cápsula "_pagina". `veces` cuenta aperturas separadas por al menos 10 min
 * (abrir y cerrar seguido no suma de nuevo) y `avance` es el % máximo que vio
 * de la cápsula (85 o más cuenta como vista, igual que en el teléfono).
 */

export const PAGINA = "_pagina";
const SLUGS = new Set(CAPSULAS.map((c) => c.slug));

let tablaLista: Promise<void> | null = null;

function asegurarTabla(): Promise<void> {
  if (!tablaLista) {
    tablaLista = prisma
      .$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS public.academia_registro (
           user_id     text        NOT NULL,
           capsula     text        NOT NULL,
           primera_vez timestamptz NOT NULL DEFAULT now(),
           ultima_vez  timestamptz NOT NULL DEFAULT now(),
           veces       integer     NOT NULL DEFAULT 1,
           avance      integer     NOT NULL DEFAULT 0,
           PRIMARY KEY (user_id, capsula)
         )`
      )
      .then(() => undefined)
      .catch((error) => {
        tablaLista = null; // Se reintenta en la próxima llamada.
        throw error;
      });
  }
  return tablaLista;
}

export type EventoAcademia = "pagina" | "abrio" | "avance";

/** Guarda un evento. Devuelve false si la cápsula no existe. */
export async function registrarAcademia(
  userId: string,
  evento: EventoAcademia,
  capsula?: string,
  avance = 0
): Promise<boolean> {
  const clave = evento === "pagina" ? PAGINA : capsula;
  if (!clave || (clave !== PAGINA && !SLUGS.has(clave))) return false;
  const pct = Math.max(0, Math.min(100, Math.round(Number(avance) || 0)));
  const suma = evento === "avance" ? 0 : 1;

  await asegurarTabla();
  await prisma.$executeRaw`
    INSERT INTO public.academia_registro (user_id, capsula, avance)
    VALUES (${userId}, ${clave}, ${pct})
    ON CONFLICT (user_id, capsula) DO UPDATE SET
      veces = academia_registro.veces
        + CASE WHEN ${suma}::int = 1 AND academia_registro.ultima_vez < now() - interval '10 minutes' THEN 1 ELSE 0 END,
      avance = GREATEST(academia_registro.avance, EXCLUDED.avance),
      ultima_vez = now()`;
  return true;
}

type Fila = { user_id: string; capsula: string; primera_vez: Date; ultima_vez: Date; veces: number; avance: number };

/** Uso de la Academia por asesor y por cápsula. */
export async function metricasAcademia() {
  await asegurarTabla();
  const [filas, usuarios] = await Promise.all([
    prisma.$queryRaw<Fila[]>`SELECT user_id, capsula, primera_vez, ultima_vez, veces, avance FROM public.academia_registro`,
    prisma.user.findMany({ select: { id: true, name: true, username: true, role: true } }),
  ]);

  const porAsesor = usuarios
    .map((u) => {
      const suyas = filas.filter((f) => f.user_id === u.id);
      const pagina = suyas.find((f) => f.capsula === PAGINA);
      const capsulas = suyas.filter((f) => f.capsula !== PAGINA);
      const fechas = suyas.flatMap((f) => [f.primera_vez, f.ultima_vez]).map((d) => new Date(d).getTime());
      return {
        nombre: u.name || u.username,
        rol: u.role,
        usoAcademia: suyas.length > 0,
        entradas: pagina?.veces ?? 0,
        capsulasAbiertas: capsulas.length,
        capsulasVistas: capsulas.filter((f) => f.avance >= 85).length,
        primeraVez: fechas.length ? new Date(Math.min(...fechas)).toISOString() : null,
        ultimaVez: fechas.length ? new Date(Math.max(...fechas)).toISOString() : null,
      };
    })
    .sort((a, b) => b.capsulasVistas - a.capsulasVistas || b.entradas - a.entradas);

  const porCapsula = CAPSULAS.map((c) => {
    const suyas = filas.filter((f) => f.capsula === c.slug);
    return {
      capsula: c.titulo,
      personasQueAbrieron: suyas.length,
      personasQueLaVieron: suyas.filter((f) => f.avance >= 85).length,
    };
  });

  const asesores = porAsesor.filter((a) => a.rol === "ASESOR");
  return {
    desde: filas.length ? new Date(Math.min(...filas.map((f) => new Date(f.primera_vez).getTime()))).toISOString() : null,
    totalCapsulas: CAPSULAS.length,
    asesores: asesores.length,
    asesoresQueEntraron: asesores.filter((a) => a.usoAcademia).length,
    asesoresConAlgunaCapsulaVista: asesores.filter((a) => a.capsulasVistas > 0).length,
    asesoresQueTerminaron: asesores.filter((a) => a.capsulasVistas >= CAPSULAS.length).length,
    porAsesor,
    porCapsula,
  };
}
