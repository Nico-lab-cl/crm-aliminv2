import prisma from "./prisma";
import { ALI_SENDER } from "./ali";
import { anotar } from "./respuestaAutomatica";
import { pausaDe, pausarAli, reactivarAli } from "./pausaAli";
import { DOCUMENTOS_CRM_WEB, urlDocumento } from "./whatsappCrmWeb";
import { correoHtml, correoTexto } from "./firmaCorreo";
import {
  BUZON,
  CORREO_PLATFORM,
  ETIQUETAS,
  base64Url,
  decodificar,
  etiquetar,
  gmail,
  htmlATexto,
  leerRemitente,
  lineas76,
  palabra,
} from "./aliCorreo";

/**
 * Bandeja de bienesraices@ para el CRM web (Nicolás, 29-11-2026): ver lo que
 * llega y lo que manda Ali, con las categorías de Gmail y las etiquetas de
 * Ali, responder desde ahí y saltar a la ficha del contacto.
 *
 * Se lee en vivo desde Gmail (la misma cuenta que usa Ali, lib/aliCorreo.ts):
 * así se ve también lo que el equipo responde directo en Gmail. Abrir un
 * correo NO lo marca como leído en Gmail. Lo que se envía desde el CRM web
 * queda en la conversación "correo" del contacto y deja a Ali en pausa con
 * esa persona hasta que alguien la reactive.
 */

export const CATEGORIAS: Record<string, { nombre: string; q: string; etiqueta?: string }> = {
  principal: { nombre: "Principal", q: "in:inbox category:primary", etiqueta: "CATEGORY_PERSONAL" },
  notificaciones: { nombre: "Notificaciones", q: "in:inbox category:updates", etiqueta: "CATEGORY_UPDATES" },
  promociones: { nombre: "Promociones", q: "in:inbox category:promotions", etiqueta: "CATEGORY_PROMOTIONS" },
  social: { nombre: "Social", q: "in:inbox category:social", etiqueta: "CATEGORY_SOCIAL" },
  foros: { nombre: "Foros", q: "in:inbox category:forums", etiqueta: "CATEGORY_FORUMS" },
  enviados: { nombre: "Enviados", q: "in:sent" },
  todos: { nombre: "Todos", q: "-in:spam -in:trash" },
  ali_respondido: { nombre: "Ali respondió", q: "label:ali-respondido" },
  ali_redes: { nombre: "Desde redes", q: "label:ali-desde-redes" },
  ali_postventa: { nombre: "Postventa", q: "label:ali-postventa" },
  ali_comercial: { nombre: "Comercial", q: "label:ali-comercial" },
  ali_revisar: { nombre: "Para revisar", q: "label:ali-revisar" },
  ali_pausada: { nombre: "Ali en pausa", q: "label:ali-pausada" },
  ali_baja: { nombre: "Bajas", q: "label:ali-baja" },
  ali_ignorado: { nombre: "Ignorados por Ali", q: "label:ali-ignorado" },
  spam: { nombre: "Spam", q: "in:spam" },
};

interface Cabecera {
  name: string;
  value: string;
}
interface Parte {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: Cabecera[];
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: Parte[];
}
interface MensajeG {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate: string;
  payload: Parte;
}

const cab = (p: Parte, nombre: string) => (p.headers || []).find((h) => h.name.toLowerCase() === nombre)?.value || "";
const esNuestro = (de: string) => de.toLowerCase().includes(BUZON);

let nombresEtiquetas: { cuando: number; porId: Record<string, string> } | null = null;

/** Nombres de las etiquetas "Ali/…" por id (para mostrarlas en la bandeja). */
async function etiquetasAli(): Promise<Record<string, string>> {
  if (nombresEtiquetas && Date.now() - nombresEtiquetas.cuando < 10 * 60_000) return nombresEtiquetas.porId;
  const r = await gmail<{ labels: { id: string; name: string }[] }>("labels");
  const nombres = new Set(Object.values(ETIQUETAS));
  const porId = Object.fromEntries((r.labels || []).filter((l) => nombres.has(l.name as any)).map((l) => [l.id, l.name]));
  nombresEtiquetas = { cuando: Date.now(), porId };
  return porId;
}

/** Leads por correo, para enlazar cada hilo con su ficha. */
async function leadsPorCorreo(emails: string[]) {
  const unicos = Array.from(new Set(emails.filter(Boolean)));
  if (!unicos.length) return {} as Record<string, { id: string; nombre: string | null }>;
  const leads = await prisma.lead.findMany({ where: { email: { in: unicos } }, select: { id: true, email: true, firstName: true, lastName: true } });
  return Object.fromEntries(
    leads.map((l) => [l.email as string, { id: l.id, nombre: [l.firstName, l.lastName].filter(Boolean).join(" ") || null }])
  );
}

/** Ids de Gmail que mandó Ali (guardados en el CRM). */
async function idsDeAli(ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const filas = await prisma.message.findMany({ where: { sourceId: { in: ids }, senderType: ALI_SENDER }, select: { id: true, sourceId: true } });
  return new Map(filas.map((f) => [f.sourceId as string, f.id]));
}

/* ── Lista ─────────────────────────────────────────────────────────────── */

export async function contarNoLeidos() {
  const cats = ["principal", "notificaciones", "promociones", "social", "foros"];
  const r = await Promise.all(
    cats.map((k) => gmail<{ threadsUnread?: number }>(`labels/${CATEGORIAS[k].etiqueta}`).then((l) => l.threadsUnread ?? 0).catch(() => 0))
  );
  return Object.fromEntries(cats.map((k, i) => [k, r[i]]));
}

export async function listarHilos(p: { categoria?: string; q?: string; pageToken?: string | null }) {
  const cat = CATEGORIAS[p.categoria || "principal"] || CATEGORIAS.principal;
  const q = [cat.q, (p.q || "").trim().slice(0, 200)].filter(Boolean).join(" ");
  const params = new URLSearchParams({ q, maxResults: "25", ...(p.pageToken ? { pageToken: p.pageToken } : {}) });
  if (cat === CATEGORIAS.spam) params.set("includeSpamTrash", "true");
  const lista = await gmail<{ threads?: { id: string; snippet: string }[]; nextPageToken?: string }>(`threads?${params}`);
  const etiquetas = await etiquetasAli();

  const hilos = await Promise.all(
    (lista.threads || []).map(async (t) => {
      const h = await gmail<{ messages: MensajeG[] }>(`threads/${t.id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject`);
      const msgs = h.messages || [];
      const ultimo = msgs[msgs.length - 1];
      const primero = msgs[0];
      // El "otro" del hilo: el último que no somos nosotros, o a quien le escribimos.
      const ajeno = [...msgs].reverse().find((m) => !esNuestro(cab(m.payload, "from")));
      const contraparte = ajeno ? leerRemitente(cab(ajeno.payload, "from")) : leerRemitente(cab(primero.payload, "to").split(",")[0] || "");
      const ali = new Set<string>();
      for (const m of msgs) for (const l of m.labelIds || []) if (etiquetas[l]) ali.add(etiquetas[l]);
      return {
        id: t.id,
        asunto: cab(primero.payload, "subject") || "(sin asunto)",
        snippet: t.snippet || ultimo?.snippet || "",
        fecha: new Date(Number(ultimo?.internalDate || 0)).toISOString(),
        cantidad: msgs.length,
        noLeido: msgs.some((m) => (m.labelIds || []).includes("UNREAD")),
        contraparte,
        ultimoNuestro: Boolean(ultimo && esNuestro(cab(ultimo.payload, "from"))),
        idsNuestros: msgs.filter((m) => esNuestro(cab(m.payload, "from"))).map((m) => m.id),
        etiquetasAli: Array.from(ali),
        borrador: msgs.some((m) => (m.labelIds || []).includes("DRAFT")),
      };
    })
  );

  const [leads, deAli] = await Promise.all([
    leadsPorCorreo(hilos.map((h) => h.contraparte.email)),
    idsDeAli(hilos.flatMap((h) => h.idsNuestros)),
  ]);
  return {
    hilos: hilos.map(({ idsNuestros, ...h }) => ({ ...h, lead: leads[h.contraparte.email] || null, respondioAli: idsNuestros.some((id) => deAli.has(id)) })),
    siguiente: lista.nextPageToken || null,
  };
}

/* ── Un hilo ───────────────────────────────────────────────────────────── */

function partesDe(p: Parte, acc: { html: string | null; texto: string | null; adjuntos: Parte[] }) {
  if (p.filename && p.body?.attachmentId) acc.adjuntos.push(p);
  else if (p.mimeType === "text/html" && p.body?.data && acc.html === null) acc.html = decodificar(p.body.data);
  else if (p.mimeType === "text/plain" && p.body?.data && acc.texto === null) acc.texto = decodificar(p.body.data);
  for (const h of p.parts || []) partesDe(h, acc);
  return acc;
}

const escapar = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function leerHilo(threadId: string) {
  const h = await gmail<{ id: string; messages: MensajeG[] }>(`threads/${encodeURIComponent(threadId)}?format=full`);
  const etiquetas = await etiquetasAli();
  const msgs = h.messages || [];
  const deAli = await idsDeAli(msgs.map((m) => m.id));

  const mensajes = msgs.map((m) => {
    const { html, texto, adjuntos } = partesDe(m.payload, { html: null, texto: null, adjuntos: [] });
    const de = leerRemitente(cab(m.payload, "from"));
    return {
      id: m.id,
      de,
      para: cab(m.payload, "to"),
      cc: cab(m.payload, "cc"),
      asunto: cab(m.payload, "subject"),
      fecha: new Date(Number(m.internalDate)).toISOString(),
      nuestro: esNuestro(de.email),
      // Si Ali lo mandó, el id del mensaje en el CRM (para calificarlo con 👍/👎).
      crmMessageId: deAli.get(m.id) || null,
      borrador: (m.labelIds || []).includes("DRAFT"),
      etiquetasAli: (m.labelIds || []).filter((l) => etiquetas[l]).map((l) => etiquetas[l]),
      html: html ?? (texto ? `<pre style="white-space:pre-wrap;font-family:inherit;">${escapar(texto)}</pre>` : ""),
      texto: texto ?? (html ? htmlATexto(html) : ""),
      adjuntos: adjuntos.map((a) => ({ id: a.body!.attachmentId!, nombre: a.filename!, mime: a.mimeType || "application/octet-stream", tamano: a.body?.size || 0 })),
    };
  });

  const ajeno = [...mensajes].reverse().find((m) => !m.nuestro);
  const email = ajeno?.de.email || leerRemitente(mensajes[0]?.para.split(",")[0] || "").email;
  const lead = email ? (await leadsPorCorreo([email]))[email] || null : null;
  const conv = email ? await prisma.conversation.findUnique({ where: { psid: `correo:${email}` }, select: { id: true } }) : null;
  const pausa = conv ? await pausaDe(conv.id) : null;
  return {
    id: h.id,
    asunto: mensajes[0]?.asunto || "(sin asunto)",
    contraparte: ajeno?.de || { nombre: null, email },
    lead,
    conversationId: conv?.id || null,
    pausa: pausa ? { desde: pausa.pausadaEn.toISOString(), por: pausa.pausadaPor, motivo: pausa.motivo } : null,
    mensajes,
  };
}

export async function descargarAdjunto(messageId: string, attachmentId: string) {
  const r = await gmail<{ data: string; size: number }>(`messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`);
  return Buffer.from(r.data.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/* ── Responder desde el CRM web ───────────────────────────────────────── */

export interface Archivo {
  nombre: string;
  mime: string;
  base64: string;
}

const MAX_ARCHIVO = 10 * 1024 * 1024;

function mimeConAdjuntos(p: { cabeceras: string[]; html: string; texto: string; archivos: Archivo[] }) {
  const alt = `alt_${Date.now().toString(36)}`;
  const mix = `mix_${Date.now().toString(36)}`;
  const alternativa = [
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    lineas76(Buffer.from(p.texto, "utf8").toString("base64")),
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    lineas76(Buffer.from(p.html, "utf8").toString("base64")),
    `--${alt}--`,
  ];
  if (!p.archivos.length) {
    return [...p.cabeceras, "MIME-Version: 1.0", `Content-Type: multipart/alternative; boundary="${alt}"`, "", ...alternativa, ""].join("\r\n");
  }
  const adjuntos = p.archivos.flatMap((a) => {
    const nombre = a.nombre.replace(/["\r\n]/g, "").slice(0, 120) || "archivo";
    return [
      `--${mix}`,
      `Content-Type: ${a.mime.replace(/[\r\n]/g, "")}; name="${palabra(nombre)}"`,
      `Content-Disposition: attachment; filename="${palabra(nombre)}"`,
      "Content-Transfer-Encoding: base64",
      "",
      lineas76(a.base64.replace(/\s/g, "")),
    ];
  });
  return [
    ...p.cabeceras,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${mix}"`,
    "",
    `--${mix}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    ...alternativa,
    ...adjuntos,
    `--${mix}--`,
    "",
  ].join("\r\n");
}

/** Conversación "correo" del contacto en el CRM (la crea si no existe), enlazada a su lead. */
async function conversacionDelContacto(email: string, nombre: string | null) {
  const psid = `correo:${email}`;
  const conv = await prisma.conversation.upsert({
    where: { psid },
    create: { psid, platform: CORREO_PLATFORM, metaName: nombre },
    update: {},
  });
  if (!conv.leadId) {
    const lead = await prisma.lead.findUnique({ where: { email }, select: { id: true } });
    if (lead) return prisma.conversation.update({ where: { id: conv.id }, data: { leadId: lead.id } });
  }
  return conv;
}

export async function responder(p: {
  threadId: string;
  texto: string;
  quien: string;
  firmaHtml: string | null;
  firmaTexto: string | null;
  documentos: string[];
  archivos: Archivo[];
}) {
  const texto = p.texto.trim().slice(0, 20000);
  if (!texto) throw new Error("El correo está vacío.");
  const quien = p.quien.trim().slice(0, 120) || "Equipo Alimin";
  const pesos = p.archivos.reduce((s, a) => s + Math.floor((a.base64.length * 3) / 4), 0);
  if (pesos > MAX_ARCHIVO) throw new Error("Los archivos pesan más de 10 MB.");

  const h = await gmail<{ messages: MensajeG[] }>(`threads/${encodeURIComponent(p.threadId)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References`);
  const msgs = (h.messages || []).filter((m) => !(m.labelIds || []).includes("DRAFT"));
  if (!msgs.length) throw new Error("No encontré el hilo.");
  // Se responde al último correo del cliente; si el hilo es solo nuestro, al último.
  const base = [...msgs].reverse().find((m) => !esNuestro(cab(m.payload, "from"))) || msgs[msgs.length - 1];
  const destino = esNuestro(cab(base.payload, "from")) ? leerRemitente(cab(base.payload, "to").split(",")[0] || "") : leerRemitente(cab(base.payload, "from"));
  if (!destino.email || !/@/.test(destino.email)) throw new Error("No encontré a quién responderle.");

  const documentos = p.documentos
    .filter((id) => DOCUMENTOS_CRM_WEB[id])
    .map((id) => ({ nombre: DOCUMENTOS_CRM_WEB[id].nombre.replace(/^Brochure /, "Guía de "), url: urlDocumento(id) }));
  const firmaHtml = (p.firmaHtml || "").trim() || `<p style="margin-top:24px;color:#2b2f2b;font-family:Arial,sans-serif;font-size:14px;">${escapar(quien)}<br><span style="color:#6b726b;">Equipo Alimin</span></p>`;
  const firmaTexto = (p.firmaTexto || "").trim() || `--\n${quien}\nEquipo Alimin`;

  const asuntoBase = cab(msgs[0].payload, "subject") || "Su consulta";
  const asunto = /^re:/i.test(asuntoBase) ? asuntoBase : `Re: ${asuntoBase}`;
  const messageId = cab(base.payload, "message-id");
  const referencias = [cab(base.payload, "references"), messageId].filter(Boolean).join(" ").trim();
  const para = destino.nombre ? `${palabra(destino.nombre.replace(/[<>"]/g, ""))} <${destino.email}>` : destino.email;
  const cabeceras = [
    `From: ${palabra(`${quien} · Alimin`)} <${BUZON}>`,
    `To: ${para}`,
    `Subject: ${palabra(asunto)}`,
    ...(messageId ? [`In-Reply-To: ${messageId}`] : []),
    ...(referencias ? [`References: ${referencias}`] : []),
  ];
  const raw = base64Url(
    mimeConAdjuntos({
      cabeceras,
      html: correoHtml(texto, documentos, firmaHtml),
      texto: correoTexto(texto, documentos, firmaTexto),
      archivos: p.archivos,
    })
  );
  const enviado = await gmail<{ id: string }>("messages/send", { method: "POST", body: { raw, threadId: p.threadId } });
  await etiquetar(enviado.id, "equipo").catch(() => {});

  // Queda en el CRM (historial de la ficha) y Ali se pausa con este contacto.
  const conv = await conversacionDelContacto(destino.email, destino.nombre);
  const adjuntos = [...documentos.map((d) => d.nombre), ...p.archivos.map((a) => a.nombre)];
  await prisma.message.create({
    data: {
      conversationId: conv.id,
      text: `${texto}${adjuntos.length ? `\n\n📎 ${adjuntos.join(", ")}` : ""}`.slice(0, 8000),
      senderType: "advisor",
      sourceType: "DIRECT",
      sourceId: enviado.id,
      postContent: `Respondió ${quien} desde el CRM web`,
    },
  });
  await prisma.conversation.update({ where: { id: conv.id }, data: { updatedAt: new Date() } });
  await pausarAli(conv.id, quien, `respondió ${quien} desde el CRM web`);
  return { id: enviado.id, conversationId: conv.id };
}

/* ── Pausa y contacto ─────────────────────────────────────────────────── */

export async function cambiarPausa(p: { email: string; nombre: string | null; accion: "pausar" | "reactivar"; quien: string }) {
  const conv = await conversacionDelContacto(p.email.toLowerCase(), p.nombre);
  const quien = p.quien.trim().slice(0, 120) || "Alguien del equipo";
  if (p.accion === "pausar") await pausarAli(conv.id, quien, `la pausó ${quien} desde la bandeja de correo`);
  else await reactivarAli(conv.id, quien);
  return { conversationId: conv.id, pausada: p.accion === "pausar" };
}

/** "Crear contacto" de la bandeja: lead con origen "Correo" y su conversación enlazada. */
export async function crearContacto(p: { email: string; nombre: string | null; quien: string }) {
  const email = p.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) throw new Error("Correo inválido.");
  const existente = await prisma.lead.findUnique({ where: { email }, select: { id: true } });
  const [nombre, ...resto] = (p.nombre || "").trim().split(/\s+/).filter(Boolean);
  const lead =
    existente ||
    (await prisma.lead.create({
      data: {
        email,
        firstName: nombre || null,
        lastName: resto.join(" ") || null,
        source: "Correo",
        status: "NUEVO",
        preferredChannel: "Correo",
        lastActivity: `Contacto creado desde la bandeja de correo por ${p.quien || "el equipo"}`.slice(0, 190),
      },
      select: { id: true },
    }));
  const conv = await conversacionDelContacto(email, p.nombre);
  if (conv.leadId !== lead.id) await prisma.conversation.update({ where: { id: conv.id }, data: { leadId: lead.id } });
  if (!existente) await anotar(conv.id, `🆕 ${p.quien || "Alguien del equipo"} creó este contacto desde la bandeja de correo.`);
  return { leadId: lead.id, creado: !existente };
}
