import { EvolutionRechazo, enviarAlGrupo, leerConfig } from "./avisosWhatsappLeads";
import { GRUPO_MKT } from "./presupuestoMeta";

/**
 * Avisa al grupo "MKT | Alimin" lo que Ali aprendió de las respuestas
 * manuales, y lo que espera aprobación (Nicolás, 30-12-2026). Lo decide y lo
 * redacta el CRM web (lib/aprendizaje_ali.ts); acá solo sale el mensaje,
 * porque Evolution está conectado a este CRM. No va al grupo de leads.
 *
 * APRENDIZAJE_ALI_GRUPO cambia el grupo. Se llama cada minuto.
 */

const base = () => (process.env.CRM_WEB_URL || "https://marketing.aliminspa.cl").replace(/\/+$/, "");

async function pedir(cuerpo: unknown) {
  const res = await fetch(`${base()}/api/webhooks/ia/aprendizajes`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ia-secret": process.env.IA_SECRET as string },
    body: JSON.stringify(cuerpo),
    signal: AbortSignal.timeout(10000),
    cache: "no-store",
  });
  // 404: el CRM web todavía no tiene esta parte desplegada.
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`el CRM web respondió ${res.status}`);
  return res.json();
}

export async function avisarAprendizajes(): Promise<number> {
  const cfg = leerConfig();
  if (!cfg || !process.env.IA_SECRET) return 0;
  const aviso = (await pedir({ accion: "reclamar" }))?.aviso as { ids: string[]; texto: string } | null | undefined;
  if (!aviso?.texto) return 0;
  try {
    await enviarAlGrupo(aviso.texto, { ...cfg, grupo: process.env.APRENDIZAJE_ALI_GRUPO || GRUPO_MKT });
    return aviso.ids.length;
  } catch (error) {
    // Solo si WhatsApp lo rechazó: sin respuesta puede haberse publicado.
    if (error instanceof EvolutionRechazo) await pedir({ accion: "devolver", ids: aviso.ids });
    throw error;
  }
}
