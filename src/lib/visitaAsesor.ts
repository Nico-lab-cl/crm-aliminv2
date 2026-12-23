import prisma from "./prisma";
import { conAutor, ErrorPipeline, leadDelUsuario } from "./pipeline";
import { createNotification } from "./notifications";
import { LINEA_VISITA_WEB, conLineaDeVisita, instanteEnChile, nombreAsesor } from "./syncLeads";
import { ASESORES_VISITA, asesorDeReserva } from "./asesorVisita";
import {
  MAPAS,
  RED,
  chatAbierto,
  cuandoEs,
  enviarChat,
  enviarCorreo,
  horaTexto,
  nombrePila,
  visperaCubiertaPorAviso,
} from "./recordatorioVisita";
import { MOTIVOS_CANCELAR, MOTIVOS_REPROGRAMAR } from "./motivosVisita";

/**
 * Reprogramar y cancelar visitas desde la ficha del lead (15-12-2026).
 *
 * La agenda es la del sitio: el mismo Google Calendar del equipo que usan Ali
 * y /agendar-visita. El CRM le pide al sitio (/api/crm/visita, con IA_SECRET)
 * que mueva la reserva y el evento, y solo si eso sale bien actualiza el lead,
 * deja la nota en el historial y avisa al cliente y al asesor.
 *
 * Si la visita le tocó a otro asesor (agenda por asesor, 18-12-2026), al
 * reprogramar el dueño del lead puede tomarla: ve sus propias horas y la
 * reserva queda a su nombre (Orlando, 23-12-2026: movía la visita y seguía
 * siendo de Marcela).
 */

const TZ = "America/Santiago";
const CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const TIMEOUT_MS = 20_000;


type Usuario = { id: string; role?: string; name?: string | null };

function sitio() {
  if (!process.env.IA_SECRET) throw new ErrorPipeline("Falta IA_SECRET: el CRM no puede hablar con la agenda del sitio.", 503);
  return (process.env.ALI_SITIO_URL || "https://aliminspa.cl").replace(/\/+$/, "");
}

async function pedirAlSitio(metodo: "GET" | "POST", ruta: string, cuerpo?: unknown) {
  const res = await fetch(`${sitio()}/api/crm/visita${ruta}`, {
    method: metodo,
    headers: { "content-type": "application/json", "x-ia-secret": process.env.IA_SECRET as string },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  }).catch(() => {
    throw new ErrorPipeline("No pudimos conectar con la agenda. Intenta de nuevo en un momento.", 502);
  });
  const datos = await res.json().catch(() => ({}));
  if (!res.ok) throw new ErrorPipeline(datos?.error || `La agenda respondió ${res.status}`, res.status >= 500 ? 502 : res.status);
  return datos;
}

/** Días con sus bloques (libre, ocupado, pasado o actual) para el calendario del asesor. */
export async function agendaParaLead(leadId: string, usuario: Usuario, desde: string | null, dias: number, tomar = false) {
  await leadDelUsuario(leadId, usuario);
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { bookingId: true, assignedToId: true } });
  const q = new URLSearchParams({ dias: String(dias) });
  if (desde && /^\d{4}-\d{2}-\d{2}$/.test(desde)) q.set("desde", desde);
  if (lead?.bookingId) q.set("bookingId", lead.bookingId);
  // Agenda por asesor: el sitio marca ocupadas las horas en que el asesor de
  // la visita ya tiene otra (si la reserva no lo guarda, el del lead).
  if (lead?.assignedToId) q.set("asesorId", lead.assignedToId);
  const deLaVisita = await asesorDeReserva(lead?.bookingId);
  const duenoId = duenoQuePuedeTomar(lead?.assignedToId, deLaVisita);
  if (tomar && duenoId) q.set("nuevoAsesorId", duenoId);
  const agenda = await pedirAlSitio("GET", `?${q}`);
  // Un sitio sin este cambio no devuelve asesorId: ahí no se ofrece tomar la visita.
  const asesores = duenoId && deLaVisita && agenda.asesorId
    ? { dueno: await nombreAsesor(duenoId), actual: await nombreAsesor(deLaVisita) }
    : null;
  return { ...agenda, asesores };
}

/** El dueño del lead, si hace visitas y esta la tiene otro. */
function duenoQuePuedeTomar(duenoId: string | null | undefined, asesorVisita: string | null): string | null {
  return duenoId && asesorVisita && duenoId !== asesorVisita && ASESORES_VISITA.includes(duenoId) ? duenoId : null;
}

function textoFecha(d: Date) {
  return d.toLocaleDateString("es-CL", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" }).replace(",", "") + ` ${horaTexto(d)}`;
}

function nombreLead(l: { firstName?: string | null; lastName?: string | null }) {
  return [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || "El cliente";
}

const seleccion = {
  id: true, firstName: true, lastName: true, email: true, phone: true, status: true,
  visitDate: true, visitProject: true, lote: true, etapa: true, bookingId: true, assignedToId: true, notes: true,
} as const;

function motivoValido(motivo: unknown, lista: string[], detalle: unknown) {
  const m = typeof motivo === "string" ? motivo.trim() : "";
  if (!lista.includes(m)) throw new ErrorPipeline("Elige un motivo.");
  const extra = typeof detalle === "string" ? detalle.trim().slice(0, 300) : "";
  if (m === "Otro" && !extra) throw new ErrorPipeline("Escribe el motivo.");
  return extra ? `${m}: ${extra}` : m;
}

/** Correo siempre que haya, y chat si escribió en las últimas 23 h. Devuelve los canales. */
async function avisarCliente(
  lead: { id: string; firstName: string | null; email: string | null },
  t: { asunto: string; correo: string; chat: string }
) {
  const canales: string[] = [];
  const email = (lead.email || "").trim().toLowerCase();
  if (CORREO.test(email)) {
    try {
      await enviarCorreo(email, nombrePila(lead.firstName), t.asunto, t.correo);
      canales.push("correo");
    } catch (error) {
      console.error(`[visita-asesor] No salió el correo al lead ${lead.id}:`, error);
    }
  }
  try {
    const chat = await chatAbierto(lead.id);
    if (chat) {
      await enviarChat(chat, t.chat);
      canales.push(RED[chat.platform] || chat.platform);
    }
  } catch (error) {
    console.error(`[visita-asesor] No salió el mensaje por chat al lead ${lead.id}:`, error);
  }
  return canales;
}

/** Aviso a quien hace la visita sin ser el dueño del lead (al dueño le avisa pushAlDueno). */
async function pushAlDeLaVisita(asesorId: string | null, lead: { id: string; assignedToId: string | null }, usuario: Usuario, title: string, body: string) {
  if (!asesorId || asesorId === lead.assignedToId || asesorId === usuario.id) return;
  await createNotification({ userId: asesorId, title, body, leadId: lead.id, type: "VISIT" })
    .catch((error) => console.error("[visita-asesor] No salió el push a quien hace la visita:", error));
}

async function pushAlDueno(lead: { id: string; assignedToId: string | null }, usuario: Usuario, title: string, body: string) {
  if (!lead.assignedToId || lead.assignedToId === usuario.id) return;
  await createNotification({ userId: lead.assignedToId, title, body, leadId: lead.id, type: "VISIT" })
    .catch((error) => console.error("[visita-asesor] No salió el push al asesor:", error));
}

export async function reprogramarVisita(
  leadId: string,
  usuario: Usuario,
  entrada: { fecha?: unknown; hora?: unknown; motivo?: unknown; detalle?: unknown; tomar?: unknown }
) {
  await leadDelUsuario(leadId, usuario);
  const fecha = String(entrada.fecha || "");
  const hora = String(entrada.hora || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !/^\d{2}:00$/.test(hora)) throw new ErrorPipeline("Elige un día y una hora.");
  const motivo = motivoValido(entrada.motivo, MOTIVOS_REPROGRAMAR, entrada.detalle);

  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: seleccion });
  if (!lead) throw new ErrorPipeline("El lead no existe", 404);
  if (!lead.visitProject) throw new ErrorPipeline("Este lead no tiene una visita para reprogramar.");
  const asesorAntes = await asesorDeReserva(lead.bookingId);
  const tomaDueno = entrada.tomar === true ? duenoQuePuedeTomar(lead.assignedToId, asesorAntes) : null;

  const r = await pedirAlSitio("POST", "", {
    accion: "reprogramar",
    bookingId: lead.bookingId,
    nombre: nombreLead(lead) === "El cliente" ? "Cliente" : nombreLead(lead),
    email: lead.email,
    celular: lead.phone,
    proyecto: lead.visitProject,
    lote: [lead.etapa, lead.lote ? (/^lote/i.test(lead.lote) ? lead.lote : `Lote ${lead.lote}`) : null].filter(Boolean).join(" · ") || null,
    fecha,
    hora,
    asesorId: lead.assignedToId,
    ...(tomaDueno ? { nuevoAsesorId: tomaDueno } : {}),
  });
  // Lo que quedó guardado en la agenda, no lo que se pidió.
  const asesorAhora = (await asesorDeReserva(r.bookingId)) || asesorAntes;
  const cambioDeManos = Boolean(asesorAntes && asesorAhora && asesorAntes !== asesorAhora);

  const nueva = instanteEnChile(fecha, hora);
  const antes = lead.visitDate;
  const quien = usuario.name || "el asesor";
  const nombreAhora = asesorAhora ? await nombreAsesor(asesorAhora) : null;
  // La nota con la visita de la web queda con la fecha y el asesor nuevos.
  const notas = (lead.notes || "").includes(LINEA_VISITA_WEB)
    ? conLineaDeVisita(
        lead.notes,
        `${LINEA_VISITA_WEB} ${lead.visitProject} para el ${fecha} a las ${hora}${nombreAhora ? ` · Visita a cargo de ${nombreAhora}` : ""}`
      )
    : lead.notes;

  await conAutor({ usuarioId: usuario.id, origen: "ASESOR", motivo: `Visita reprogramada: ${motivo}` }, (tx) =>
    tx.lead.update({
      where: { id: leadId },
      data: {
        bookingId: r.bookingId,
        visited: true,
        visitDate: nueva,
        status: "VISITA",
        lastActivity: "Visita reprogramada",
        notes: notas,
        lastNoteAt: new Date(),
        // Fecha nueva: los avisos de víspera y de 1 h al asesor parten de cero.
        visitReminderSent1d: false,
        visitReminderSent1h: false,
      },
    })
  );

  // Aviso al cliente con la fecha nueva.
  const proyecto = lead.visitProject;
  const mapa = MAPAS[proyecto] || null;
  const nombre = nombrePila(lead.firstName);
  const hola = nombre ? `Hola ${nombre}` : "Hola";
  const cuando = cuandoEs(nueva, new Date());
  const h = horaTexto(nueva);
  const canales = await avisarCliente(lead, {
    asunto: `Tu visita a ${proyecto} quedó para ${cuando} a las ${h}`,
    correo: [
      `${hola},`,
      `Te confirmo el cambio: tu visita a ${proyecto}, en El Tabo, quedó para ${cuando} a las ${h}.`,
      mapa ? `Aquí está la ubicación en Google Maps\n${mapa}` : null,
      "Si ese horario no te acomoda, respóndeme este correo y lo coordinamos.",
      "¡Te esperamos!",
    ].filter(Boolean).join("\n\n"),
    chat: `${hola} 👋 Te confirmo el cambio: tu visita a ${proyecto} quedó para ${cuando} a las ${h} 🌊 Si no te acomoda, me dices por aquí y lo vemos.${mapa ? ` ${mapa}` : ""}`,
  });
  if (canales.length) await visperaCubiertaPorAviso(leadId, nueva, canales).catch(() => {});

  const de = antes ? `de ${textoFecha(antes)} a ${textoFecha(nueva)}` : `para ${textoFecha(nueva)}`;
  const aviso = canales.length ? `Cliente avisado por ${canales.join(" y ")}.` : "No se pudo avisar al cliente (sin correo ni chat abierto): llámalo.";
  const calendario = r.calendario ? "" : " Ojo: no se pudo actualizar el Google Calendar, revísalo a mano.";
  const nota = `Visita a ${proyecto} reprogramada ${de} por ${quien}.${cambioDeManos ? ` Ahora la hace ${nombreAhora}.` : ""} Motivo: ${motivo}. ${aviso}${calendario}`;
  await prisma.$executeRaw`
    INSERT INTO lead_seguimientos (lead_id, usuario_id, tipo, resultado, nota)
    VALUES (${leadId}, ${usuario.id}, 'NOTA', 'Visita reprogramada', ${nota})`;

  await pushAlDueno(lead, usuario, "🔁 Visita reprogramada", `${nombreLead(lead)}: ${de} (${quien}). ${aviso}`);
  if (cambioDeManos) {
    await pushAlDeLaVisita(asesorAntes, lead, usuario, "🔁 Ya no te toca esta visita", `${nombreLead(lead)}, ${proyecto}${antes ? ` (${textoFecha(antes)})` : ""}: ahora la hace ${nombreAhora}. Esa hora te quedó libre.`);
  } else {
    await pushAlDeLaVisita(asesorAhora, lead, usuario, "🔁 Cambió una visita que haces tú", `${nombreLead(lead)}, ${proyecto}: ${de} (${quien}). La visita sigue a tu cargo.`);
  }

  return {
    ok: true,
    visitDate: nueva.toISOString(),
    canales,
    calendario: Boolean(r.calendario),
    asesorVisita: nombreAhora,
    notas: { antes: lead.notes || "", despues: notas || "" },
  };
}

export async function cancelarVisita(leadId: string, usuario: Usuario, entrada: { motivo?: unknown; detalle?: unknown }) {
  await leadDelUsuario(leadId, usuario);
  const motivo = motivoValido(entrada.motivo, MOTIVOS_CANCELAR, entrada.detalle);
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: seleccion });
  if (!lead) throw new ErrorPipeline("El lead no existe", 404);
  if (!lead.visitDate) throw new ErrorPipeline("Este lead no tiene una visita agendada.");
  const asesorVisita = await asesorDeReserva(lead.bookingId);

  let calendario = true;
  if (lead.bookingId) {
    const r = await pedirAlSitio("POST", "", { accion: "cancelar", bookingId: lead.bookingId }).catch((e) => {
      // Si la reserva ya no existe en el sitio, igual se saca del CRM.
      if (e instanceof ErrorPipeline && e.status === 404) return { calendario: false };
      throw e;
    });
    calendario = Boolean(r.calendario);
  }

  const antes = lead.visitDate;
  const quien = usuario.name || "el asesor";
  // bookingId en null: así la sincronización de cancelaciones (syncLeads.ts)
  // no vuelve a avisar la misma cancelación.
  await conAutor({ usuarioId: usuario.id, origen: "ASESOR", motivo: `Visita cancelada: ${motivo}` }, (tx) =>
    tx.lead.update({
      where: { id: leadId },
      data: {
        bookingId: null,
        visited: false,
        visitDate: null,
        status: lead.status === "VISITA" ? "CONTACTADO" : lead.status,
        lastActivity: "Visita cancelada",
        lastNoteAt: new Date(),
      },
    })
  );

  const proyecto = lead.visitProject || "nuestro proyecto";
  const nombre = nombrePila(lead.firstName);
  const hola = nombre ? `Hola ${nombre}` : "Hola";
  const cuando = cuandoEs(antes, new Date());
  const h = horaTexto(antes);
  const canales = await avisarCliente(lead, {
    asunto: `Tu visita a ${proyecto} quedó cancelada`,
    correo: [
      `${hola},`,
      `Te confirmo que tu visita a ${proyecto} de ${cuando} a las ${h} quedó cancelada.`,
      "Cuando quieras venir a conocer el proyecto, respóndeme este correo y agendamos otro día.",
    ].join("\n\n"),
    chat: `${hola} 👋 Te confirmo que tu visita a ${proyecto} de ${cuando} a las ${h} quedó cancelada. Cuando quieras venir, me dices por aquí y agendamos otro día 🌊`,
  });

  const aviso = canales.length ? `Cliente avisado por ${canales.join(" y ")}.` : "No se pudo avisar al cliente (sin correo ni chat abierto).";
  const nota = `Visita a ${proyecto} del ${textoFecha(antes)} cancelada por ${quien}. Motivo: ${motivo}. ${aviso}${calendario ? "" : " Ojo: revisa que la hora quedó libre en el Google Calendar."}`;
  await prisma.$executeRaw`
    INSERT INTO lead_seguimientos (lead_id, usuario_id, tipo, resultado, nota)
    VALUES (${leadId}, ${usuario.id}, 'NOTA', 'Visita cancelada', ${nota})`;

  await pushAlDueno(lead, usuario, "❌ Visita cancelada", `${nombreLead(lead)}: visita del ${textoFecha(antes)} cancelada (${quien}).`);
  await pushAlDeLaVisita(asesorVisita, lead, usuario, "❌ Visita cancelada", `${nombreLead(lead)}: la visita del ${textoFecha(antes)} que hacías tú quedó cancelada (${quien}).`);

  return { ok: true, canales, calendario, status: lead.status === "VISITA" ? "CONTACTADO" : lead.status };
}
