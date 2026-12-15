/**
 * WhatsApp por la API oficial de Meta (Cloud API), con un número dedicado a
 * Ali (decisión de Nicolás, 15-11-2026): número nuevo, prueba con un conjunto
 * de anuncios y los asesores responden desde la bandeja del CRM por el mismo
 * número.
 *
 * Variables (EasyPanel → CRM móvil → Entorno):
 *   WHATSAPP_TOKEN            token permanente de un usuario del sistema con
 *                             whatsapp_business_messaging (lo pega una persona).
 *   WHATSAPP_PHONE_NUMBER_ID  identificador del número principal (WhatsApp Manager).
 *   WHATSAPP_OTROS_NUMEROS    identificadores de los demás números que atiende Ali,
 *                             separados por coma (opcional). Desde 20-11-2026:
 *                             1365363313337302 (+56 9 8257 9808).
 *   WHATSAPP_VERIFY_TOKEN     texto que se pone en la app de Meta al configurar
 *                             el webhook (si falta, META_VERIFY_TOKEN).
 *   ALI_WHATSAPP_ACTIVA       "false" apaga a Ali en WhatsApp (los mensajes se
 *                             siguen guardando y los ve el asesor).
 * La firma del webhook usa META_APP_SECRET, la misma app que IG/FB.
 */

export const WA_PLATFORM = "whatsapp";
const VERSION = process.env.WHATSAPP_API_VERSION || "v25.0";

const numeroPrincipal = () => (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();

/** Todos los números de la empresa que atiende el CRM: el principal primero. */
export function numerosWhatsapp(): string[] {
  const otros = (process.env.WHATSAPP_OTROS_NUMEROS || "").split(",").map((n) => n.trim()).filter(Boolean);
  return [numeroPrincipal(), ...otros].filter(Boolean);
}

/**
 * psid de la conversación: el número de WhatsApp del cliente con prefijo, para
 * no chocar con los de Meta. En el número principal queda "wa:<cliente>" (así
 * eran todas antes de tener dos números); en los demás se agrega
 * "@<id del número>", para que quien le escribe a los dos tenga dos chats y
 * cada respuesta salga del número al que escribió.
 */
export const psidWhatsapp = (waId: string, numeroEmpresa?: string | null) => {
  const cliente = `wa:${waId.replace(/\D/g, "")}`;
  return numeroEmpresa && numeroEmpresa !== numeroPrincipal() ? `${cliente}@${numeroEmpresa}` : cliente;
};
export const waIdDePsid = (psid: string) => psid.replace(/^wa:/, "").replace(/@.*$/, "");
/** Número de la empresa por el que va esa conversación (el principal si el psid no lo trae). */
export const numeroDePsid = (psid: string) => psid.match(/@(\d+)$/)?.[1] || numeroPrincipal();

export function whatsappConfigurado() {
  return Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
}

export function aliWhatsappActiva() {
  return whatsappConfigurado() && (process.env.ALI_WHATSAPP_ACTIVA || "").trim().toLowerCase() !== "false";
}

export class ErrorWhatsapp extends Error {
  detalle: { code?: number; error_subcode?: number; message?: string } | null;
  constructor(message: string, detalle: ErrorWhatsapp["detalle"]) {
    super(message);
    this.detalle = detalle;
  }
}

async function llamar(cuerpo: Record<string, unknown>, desde?: string | null) {
  const token = process.env.WHATSAPP_TOKEN;
  const numero = desde || numeroPrincipal();
  if (!token || !numero) throw new ErrorWhatsapp("WhatsApp no está configurado (faltan WHATSAPP_TOKEN o WHATSAPP_PHONE_NUMBER_ID).", null);
  const res = await fetch(`https://graph.facebook.com/${VERSION}/${numero}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ messaging_product: "whatsapp", ...cuerpo }),
    signal: AbortSignal.timeout(15000),
  });
  const d = (await res.json().catch(() => ({}))) as { messages?: { id: string }[]; error?: ErrorWhatsapp["detalle"] };
  if (!res.ok || d.error) {
    throw new ErrorWhatsapp(`WhatsApp respondió ${res.status}: ${d.error?.message || "sin detalle"}`, d.error ?? null);
  }
  return d;
}

/** Manda un texto desde `desde` (id del número; el principal si falta). Devuelve el id del mensaje en WhatsApp (wamid). */
export async function enviarTextoWhatsapp(waId: string, texto: string, desde?: string | null): Promise<string | null> {
  const d = await llamar(
    {
      recipient_type: "individual",
      to: waId.replace(/\D/g, ""),
      type: "text",
      text: { body: texto.slice(0, 4000), preview_url: false },
    },
    desde
  );
  return d.messages?.[0]?.id ?? null;
}

/**
 * Manda un texto con un botón que abre un enlace (mensaje interactivo
 * "cta_url"): Ali nunca manda enlaces sueltos por chat, solo como botón
 * (Nicolás, 15-12-2026). WhatsApp acepta un botón por mensaje, con un título de
 * hasta 20 caracteres. Devuelve el wamid.
 */
export async function enviarBotonWhatsapp(
  waId: string,
  texto: string,
  boton: { titulo: string; url: string },
  desde?: string | null
): Promise<string | null> {
  const d = await llamar(
    {
      recipient_type: "individual",
      to: waId.replace(/\D/g, ""),
      type: "interactive",
      interactive: {
        type: "cta_url",
        body: { text: texto.slice(0, 1024) },
        action: { name: "cta_url", parameters: { display_text: boton.titulo.slice(0, 20), url: boton.url } },
      },
    },
    desde
  );
  return d.messages?.[0]?.id ?? null;
}

/** Manda una imagen o un PDF por URL pública (planos, brochures). Devuelve el wamid. */
export async function enviarArchivoWhatsapp(
  waId: string,
  archivo: { nombre: string; tipo: "pdf" | "imagen"; url: string },
  desde?: string | null
): Promise<string | null> {
  const d = await llamar(
    {
      recipient_type: "individual",
      to: waId.replace(/\D/g, ""),
      ...(archivo.tipo === "imagen"
        ? { type: "image", image: { link: archivo.url, caption: archivo.nombre } }
        : { type: "document", document: { link: archivo.url, filename: `${archivo.nombre} - Alimin.pdf` } }),
    },
    desde
  );
  return d.messages?.[0]?.id ?? null;
}

/**
 * Sube un archivo a WhatsApp (API de medios) para mandarlo por su id. Lo usa el
 * CRM web cuando una persona adjunta una foto o un PDF propio. Devuelve el id.
 */
export async function subirMedioWhatsapp(datos: Uint8Array, mime: string, nombre: string, desde?: string | null): Promise<string> {
  const token = process.env.WHATSAPP_TOKEN;
  const numero = desde || numeroPrincipal();
  if (!token || !numero) throw new ErrorWhatsapp("WhatsApp no está configurado (faltan WHATSAPP_TOKEN o WHATSAPP_PHONE_NUMBER_ID).", null);
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mime);
  form.append("file", new Blob([datos as BlobPart], { type: mime }), nombre);
  const res = await fetch(`https://graph.facebook.com/${VERSION}/${numero}/media`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
    signal: AbortSignal.timeout(60000),
  });
  const d = (await res.json().catch(() => ({}))) as { id?: string; error?: ErrorWhatsapp["detalle"] };
  if (!res.ok || !d.id) {
    throw new ErrorWhatsapp(`WhatsApp no aceptó el archivo (${res.status}): ${d.error?.message || "sin detalle"}`, d.error ?? null);
  }
  return d.id;
}

/** Manda una imagen o un documento ya subido con subirMedioWhatsapp. Devuelve el wamid. */
export async function enviarMedioWhatsapp(
  waId: string,
  medio: { id: string; tipo: "imagen" | "pdf"; nombre: string; leyenda?: string | null },
  desde?: string | null
): Promise<string | null> {
  const leyenda = medio.leyenda?.trim() ? medio.leyenda.trim().slice(0, 1000) : undefined;
  const d = await llamar(
    {
      recipient_type: "individual",
      to: waId.replace(/\D/g, ""),
      ...(medio.tipo === "imagen"
        ? { type: "image", image: { id: medio.id, ...(leyenda ? { caption: leyenda } : {}) } }
        : { type: "document", document: { id: medio.id, filename: medio.nombre, ...(leyenda ? { caption: leyenda } : {}) } }),
    },
    desde
  );
  return d.messages?.[0]?.id ?? null;
}

/** Máximo que se guarda en la base de lo que manda el cliente (fotos, PDF, audios). */
const MAX_MEDIO_CLIENTE = 16 * 1024 * 1024;

/**
 * Descarga un archivo que mandó el cliente: primero se pide la URL con el id
 * del medio y después se baja con el mismo token (la URL vence en minutos).
 * Devuelve null si falla o si pesa demasiado. Nunca lanza.
 */
export async function descargarMedioWhatsapp(mediaId: string): Promise<{ datos: Buffer; mime: string } | null> {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) return null;
  try {
    const info = await fetch(`https://graph.facebook.com/${VERSION}/${mediaId}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });
    const d = (await info.json().catch(() => ({}))) as { url?: string; mime_type?: string; file_size?: number };
    if (!info.ok || !d.url) throw new Error(`media ${info.status}`);
    if (d.file_size && d.file_size > MAX_MEDIO_CLIENTE) {
      console.warn(`[whatsapp] El archivo ${mediaId} pesa ${d.file_size} bytes; no se guarda.`);
      return null;
    }
    const res = await fetch(d.url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`descarga ${res.status}`);
    const datos = Buffer.from(await res.arrayBuffer());
    if (datos.length > MAX_MEDIO_CLIENTE) return null;
    const mime = (d.mime_type || res.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
    return { datos, mime };
  } catch (error) {
    console.error(`[whatsapp] No se pudo descargar el archivo ${mediaId}:`, error instanceof Error ? error.message : error);
    return null;
  }
}

/** Marca el mensaje del cliente como leído y muestra "escribiendo…" mientras Ali piensa. Nunca lanza. */
export async function marcarLeidoWhatsapp(mensajeId: string, desde?: string | null) {
  try {
    await llamar({ status: "read", message_id: mensajeId, typing_indicator: { type: "text" } }, desde);
  } catch (error) {
    console.warn("[whatsapp] No se pudo marcar como leído:", (error as Error).message);
  }
}

/**
 * Explica en palabras del asesor por qué WhatsApp no dejó mandar el mensaje.
 * 131047: pasaron más de 24 h desde el último mensaje del cliente (hace falta
 * una plantilla aprobada). 131026: el número no puede recibir mensajes.
 */
export function motivoRechazoWhatsapp(detalle: ErrorWhatsapp["detalle"]) {
  const code = Number(detalle?.code);
  if (code === 131047 || /24 hours|re-engagement/i.test(detalle?.message || "")) {
    return "WhatsApp solo deja responder hasta 24 horas después del último mensaje del cliente, y ese plazo ya pasó. Para escribirle de nuevo hace falta una plantilla aprobada por Meta; mientras tanto, llámalo desde su ficha.";
  }
  if (code === 131026) return "Ese número no puede recibir mensajes de WhatsApp. Contáctalo por teléfono.";
  if (code === 190 || code === 10 || code === 200) return "WhatsApp rechazó el envío por un permiso o el token. Avísale a Nicolás.";
  if (code === 131056 || code === 130429 || code === 80007) return "WhatsApp está recibiendo demasiados mensajes. Espera un par de minutos y vuelve a intentar.";
  return "WhatsApp no aceptó el mensaje. Intenta de nuevo en un rato.";
}

/** Texto que se guarda para lo que no es texto (audio, foto…), igual que en IG/FB. */
export function describirMensajeWhatsapp(m: WhatsappMensaje): string | null {
  switch (m.type) {
    case "text":
      return m.text?.body ?? null;
    case "button":
      return m.button?.text ?? null;
    case "interactive":
      return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || null;
    case "audio":
      return "[Audio]";
    case "image":
      return m.image?.caption ? `[Imagen] ${m.image.caption}` : "[Imagen]";
    case "video":
      return "[Video]";
    case "document":
      return "[Archivo]";
    case "sticker":
      return "[Sticker]";
    case "location":
      return "[Ubicación]";
    case "reaction":
      return null; // Una reacción no es un mensaje nuevo.
    default:
      return "[Mensaje]";
  }
}

/** Lo que llega en value.messages[] del webhook (solo lo que usamos). */
export interface WhatsappMensaje {
  from: string;
  id: string;
  timestamp?: string;
  type: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  image?: { id?: string; mime_type?: string; caption?: string };
  audio?: { id?: string; mime_type?: string };
  video?: { id?: string; mime_type?: string; caption?: string };
  document?: { id?: string; mime_type?: string; filename?: string; caption?: string };
  /** Si llegó desde un anuncio de clic a WhatsApp. */
  referral?: { source_url?: string; source_id?: string; source_type?: string; headline?: string; body?: string; ctwa_clid?: string };
}
