import prisma from "./prisma";
import { BARBARA_ID, MARCELA_ID, ORLANDO_ID, getNextAdvisorId } from "./assignment";
import { createNotification } from "./notifications";
import { ALI_SENDER, DUENO_MIENTRAS_ALI } from "./ali";
import { enviarAlGrupo } from "./avisosWhatsappLeads";
import { EVENTO_SOURCE, anotar } from "./respuestaAutomatica";

/**
 * Botón de WhatsApp del asesor (Nicolás, 14-12-2026).
 *
 * Cuando Ali ofrece un asesor (no tiene un dato) o la persona pide hablar con
 * una persona, el mensaje de Ali lleva un botón "WhatsApp con <asesor>" para
 * que le escriba directo, en vez de esperar a que el asesor responda por el
 * CRM. Lo decide el sitio (oferta-asesor.ts); acá se elige al asesor y se arma
 * el enlace. Va en el chat web, Instagram y Messenger.
 *
 * - El asesor sale de la rueda de tres (Marcela, Orlando y Bárbara,
 *   `rueda_asesores`), no de la de visitas. Si el lead ya es de uno de ellos,
 *   el botón es de ese asesor.
 * - El lead pasa a ese asesor al mostrar el botón, aunque no lo toque.
 * - Al asesor le llega un push y sale un aviso al grupo de leads, una sola vez
 *   por conversación: si Ali vuelve a ofrecer, repite el mismo asesor.
 * - Ali sigue respondiendo hasta que el asesor escriba en el CRM.
 *
 * El enlace pasa por aliminspa.cl/wa/<asesor>, que anota el clic
 * (api/public/web-chat/wa-clic) y abre WhatsApp con el mensaje ya escrito.
 */
export const WHATSAPP_ASESORES: Record<string, { slug: string; nombre: string; numero: string }> = {
  [MARCELA_ID]: { slug: "marcela", nombre: "Marcela", numero: "56956654833" },
  [ORLANDO_ID]: { slug: "orlando", nombre: "Orlando", numero: "56973077128" },
  [BARBARA_ID]: { slug: "barbara", nombre: "Bárbara", numero: "56948775227" },
};

const ENLACE_WA = /\/wa\/(marcela|orlando|barbara)\b/i;

export function asesorDeSlug(slug: string): string | null {
  const s = slug.toLowerCase();
  return Object.keys(WHATSAPP_ASESORES).find((id) => WHATSAPP_ASESORES[id].slug === s) || null;
}

const base = () => (process.env.WA_ASESOR_URL || "https://aliminspa.cl").replace(/\/+$/, "");

/** El último proyecto que se nombró en la conversación. */
function proyectoDe(textos: string[]): string | null {
  for (const t of textos) {
    const hits = [
      { re: /lomas/i, nombre: "Lomas del Mar" },
      { re: /arena/i, nombre: "Arena y Sol" },
      { re: /libertad/i, nombre: "Libertad y Alegría" },
    ].filter((p) => p.re.test(t));
    if (hits.length === 1) return hits[0].nombre;
  }
  return null;
}

/** Lo último que escribió la persona, como consulta para el asesor. */
function consultaDe(mensajes: { text: string | null; senderType: string }[]): string | null {
  const ultimo = mensajes.find(
    (m) => m.senderType !== ALI_SENDER && m.senderType !== "advisor" && m.text && !/^\[[^\]]+\]$/.test(m.text.trim())
  );
  if (!ultimo?.text) return null;
  const limpio = ultimo.text.replace(/^🎤 \(audio\)\s*/, "").replace(/\s+/g, " ").trim();
  if (limpio.length < 4) return null;
  return limpio.length > 160 ? `${limpio.slice(0, 157)}...` : limpio;
}

export interface BotonWhatsapp {
  url: string;
  asesorId: string;
  nombre: string;
  /** Número del asesor a la vista: "+56 9 4877 5227". */
  telefono: string;
  /** true si esta vez salió el push y el aviso al grupo (la primera vez en la conversación). */
  avisado: boolean;
}

/**
 * Elige al asesor, deja el lead con él, avisa (la primera vez) y devuelve el
 * enlace del botón. null si no hay asesor disponible. Nunca lanza.
 */
export async function enlaceWhatsappAsesor({
  conversationId,
  canal,
  motivo,
}: {
  conversationId: string;
  /** "Chat web", "Instagram" o "Facebook". */
  canal: string;
  /** Por qué Ali ofrece el asesor, para el aviso. */
  motivo: string;
}): Promise<BotonWhatsapp | null> {
  try {
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        leadId: true,
        metaName: true,
        platform: true,
        lead: { select: { firstName: true, lastName: true, assignedToId: true } },
      },
    });
    if (!conv) return null;
    const lead = conv.lead;
    const leadId = conv.leadId;

    // Ya se mostró en esta conversación: el mismo asesor, sin avisar de nuevo.
    const previo = await prisma.message.findFirst({
      where: { conversationId, senderType: ALI_SENDER, NOT: { sourceType: EVENTO_SOURCE }, text: { contains: "/wa/" } },
      orderBy: { createdAt: "desc" },
      select: { text: true },
    });
    const slugPrevio = previo?.text?.match(ENLACE_WA)?.[1];
    let asesorId = slugPrevio ? asesorDeSlug(slugPrevio) : null;
    const yaMostrado = Boolean(asesorId);

    const dueno = lead?.assignedToId || null;
    if (!asesorId && dueno && WHATSAPP_ASESORES[dueno]) asesorId = dueno;
    if (!asesorId) asesorId = await getNextAdvisorId(undefined, `Botón WhatsApp de Ali (${canal})`);
    if (!asesorId || !WHATSAPP_ASESORES[asesorId]) return null;
    const asesor = WHATSAPP_ASESORES[asesorId];

    // El lead queda con el asesor del botón (si todavía era de Ali o de nadie).
    if (leadId && (!dueno || dueno === DUENO_MIENTRAS_ALI)) {
      await prisma.lead.updateMany({
        where: { id: leadId, OR: [{ assignedToId: null }, { assignedToId: DUENO_MIENTRAS_ALI }] },
        data: {
          assignedToId: asesorId,
          lastActivity: `Ali mostró el WhatsApp de ${asesor.nombre}: ${motivo}`.slice(0, 190),
          lastNoteAt: new Date(),
        },
      });
    }

    const mensajes = await prisma.message.findMany({
      where: { conversationId, NOT: { sourceType: EVENTO_SOURCE } },
      orderBy: { createdAt: "desc" },
      take: 12,
      select: { text: true, senderType: true },
    });
    const proyecto = proyectoDe(mensajes.map((m) => m.text || ""));
    const consulta = consultaDe(mensajes);

    if (!yaMostrado) {
      const nombre = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ") || conv.metaName || "Un cliente";
      // En el chat web las notas internas las vería el visitante: allá basta el push y el grupo.
      if (conv.platform !== "web")
        await anotar(conversationId, `📲 Ali le mostró el botón de WhatsApp de ${asesor.nombre}: ${motivo}.`).catch(() => {});
      await createNotification({
        userId: asesorId,
        title: `📲 ${nombre} puede escribirte por WhatsApp`,
        body: `Ali le dio tu WhatsApp (${canal}) · ${motivo}${consulta ? ` · "${consulta}"` : ""}`.slice(0, 300),
        leadId: leadId || undefined,
        type: "NEW_LEAD",
      }).catch((e) => console.error("[wa-asesor] No salió el push:", e));
      await avisarAlGrupo(
        [
          `🤖📲 *Ali da el WhatsApp de un asesor · ${canal}*`,
          "",
          `*Cliente:* ${nombre}`,
          `*Por qué:* ${motivo}`,
          proyecto ? `*Proyecto:* ${proyecto}` : null,
          consulta ? `*Lo último que preguntó:* ${consulta}` : null,
          `*Asignado a:* ${asesor.nombre}`,
          "",
          `👉 ${asesor.nombre}: puede escribirte directo a tu WhatsApp. Si no lo hace, respóndele desde la bandeja del CRM.`,
        ]
          .filter((l) => l !== null)
          .join("\n")
      );
    }

    // En el grupo nunca va teléfono ni correo; en el mensaje que la persona
    // le manda al asesor, solo lo que ella misma preguntó.
    const texto = [
      `Hola ${asesor.nombre}, vengo del chat con Ali${proyecto ? ` y me interesa ${proyecto}` : ""}.`,
      consulta ? `Mi consulta: ${consulta}` : "Quiero hablar con un asesor.",
    ].join(" ");
    const q = new URLSearchParams({ ...(leadId ? { l: leadId } : {}), c: conversationId, t: texto });
    return {
      url: `${base()}/wa/${asesor.slug}?${q.toString()}`,
      asesorId,
      nombre: asesor.nombre,
      telefono: telefonoALaVista(asesor.numero),
      avisado: !yaMostrado,
    };
  } catch (error) {
    console.error(`[wa-asesor] No se pudo armar el botón de ${conversationId}:`, error);
    return null;
  }
}

/** "56948775227" → "+56 9 4877 5227". */
function telefonoALaVista(numero: string) {
  const m = numero.match(/^56(9)(\d{4})(\d{4})$/);
  return m ? `+56 ${m[1]} ${m[2]} ${m[3]}` : `+${numero}`;
}

/**
 * La burbuja de la oferta con el número del asesor escrito y el enlace del
 * botón (Bárbara, 16-12-2026): hay personas que no tocan un enlace y prefieren
 * llamar, y si el único número a la vista era otro (el "de la oficina" es el
 * de Marcela) terminaban hablando con otro asesor. Con 3 enlaces ya en la
 * burbuja (Meta acepta 3 botones) el de WhatsApp va primero.
 */
export function burbujaConBotonAsesor(texto: string, boton: BotonWhatsapp) {
  const digitos = boton.telefono.replace(/\D/g, "");
  const yaEsta = texto.replace(/\D/g, "").includes(digitos.slice(-8));
  const conNumero = yaEsta ? texto : `${texto}\n📱 WhatsApp de ${boton.nombre}: ${boton.telefono}`;
  const enlaces = (texto.match(/https?:\/\/[^\s<>"]+/g) || []).length;
  return enlaces >= 3 ? `${boton.url}\n${conNumero}` : `${conNumero}\n${boton.url}`;
}

/** Aviso al grupo de leads (mismo canal que las derivaciones). Nunca lanza. */
async function avisarAlGrupo(texto: string) {
  const url = process.env.EVOLUTION_API_URL?.replace(/\/+$/, "");
  const apiKey = process.env.EVOLUTION_API_KEY;
  const grupo = process.env.LEADS_WHATSAPP_GROUP;
  if (!url || !apiKey || !grupo) return;
  await enviarAlGrupo(texto, { url, apiKey, instancia: process.env.EVOLUTION_INSTANCE || "nico", grupo, desde: new Date() }).catch(
    (e) => console.error("[wa-asesor] No salió el aviso al grupo:", e)
  );
}

/**
 * La persona tocó el botón (aliminspa.cl/wa/…): queda anotado en el chat y en
 * la ficha, y se suma al conteo por asesor (IntegrationToken
 * `clics_whatsapp_asesor`: { total, leads } por asesor, el segundo sin repetir).
 */
export async function registrarClicWhatsapp({
  slug,
  leadId,
  conversationId,
}: {
  slug: string;
  leadId: string | null;
  conversationId: string | null;
}) {
  const asesorId = asesorDeSlug(slug);
  if (!asesorId) return false;
  const nombre = WHATSAPP_ASESORES[asesorId].nombre;

  const conv = conversationId
    ? await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, leadId: true, platform: true } })
    : null;
  const lead = leadId || conv?.leadId || null;
  if (!conv && !lead) return false;
  // En el chat web las notas internas las vería el visitante: ahí queda solo en la ficha.
  const conNota = conv && conv.platform !== "web" ? conv : null;

  // ¿Ya lo había tocado? Para contar personas y no solo clics.
  const fichaAntes = lead ? await prisma.lead.findUnique({ where: { id: lead }, select: { lastActivity: true } }) : null;
  const yaTocado =
    Boolean(fichaAntes?.lastActivity?.startsWith("Tocó el WhatsApp")) ||
    (conNota
      ? Boolean(
          await prisma.message.findFirst({
            where: { conversationId: conNota.id, sourceType: EVENTO_SOURCE, text: { startsWith: "👆" } },
            select: { id: true },
          })
        )
      : false);

  if (conNota) await anotar(conNota.id, `👆 Tocó el botón de WhatsApp de ${nombre}.`);
  if (lead) {
    await prisma.lead
      .update({ where: { id: lead }, data: { lastActivity: `Tocó el WhatsApp de ${nombre}`, lastNoteAt: new Date() } })
      .catch(() => {});
  }

  const fila = "clics_whatsapp_asesor";
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO "IntegrationToken" (id, platform, "accessToken", "updatedAt")
      VALUES (${`${fila}-${Date.now()}`}, ${fila}, '{}', NOW())
      ON CONFLICT (platform) DO NOTHING`;
    const filas = await tx.$queryRaw<{ accessToken: string }[]>`
      SELECT "accessToken" FROM "IntegrationToken" WHERE platform = ${fila} FOR UPDATE`;
    let estado: Record<string, { total: number; leads: number }> = {};
    try {
      estado = JSON.parse(filas[0]?.accessToken || "{}");
    } catch {}
    const e = estado[nombre] || { total: 0, leads: 0 };
    estado[nombre] = { total: e.total + 1, leads: e.leads + (yaTocado ? 0 : 1) };
    await tx.$executeRaw`
      UPDATE "IntegrationToken" SET "accessToken" = ${JSON.stringify(estado)}, "updatedAt" = NOW()
      WHERE platform = ${fila}`;
  });
  return true;
}
