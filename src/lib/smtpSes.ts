import tls from "node:tls";

/**
 * Envío por Amazon SES con SMTP (Nicolás, 01-12-2026: los correos que Ali
 * escribe por iniciativa propia salen por SES, como los masivos).
 *
 * Cliente SMTP mínimo y sin dependencias: nodemailer choca con las versiones
 * que piden next-auth (^6) y @auth/core (^7) y `npm ci` falla en EasyPanel.
 * SES acepta TLS implícito en el puerto 465, así que basta con EHLO, AUTH
 * LOGIN, MAIL FROM, RCPT TO y DATA.
 *
 * Credenciales: las mismas SMTP de SES que usa n8n para los masivos, en el
 * Entorno del CRM: SES_SMTP_HOST (p. ej. email-smtp.us-east-1.amazonaws.com),
 * SES_SMTP_USER, SES_SMTP_PASS y opcional SES_SMTP_PORT (465).
 */

const TIMEOUT_MS = 30_000;

/** Credenciales SMTP de SES directo en el CRM. */
export function smtpConfigurado() {
  return Boolean(process.env.SES_SMTP_HOST && process.env.SES_SMTP_USER && process.env.SES_SMTP_PASS);
}

/**
 * Sin acceso a la consola de AWS (01-12-2026), el correo sale por n8n, que ya
 * tiene guardada la credencial SMTP de SES de los masivos: flujo "Ali · correo
 * por SES" (Webhook → Send Email → responde el Message-ID). Su URL va en
 * ALI_CORREO_N8N_URL. Si están las dos vías, manda n8n.
 */
export function n8nConfigurado() {
  return Boolean(process.env.ALI_CORREO_N8N_URL);
}

export function sesConfigurado() {
  return n8nConfigurado() || smtpConfigurado();
}

/**
 * Manda por el flujo de n8n. El nodo "Send Email" de n8n no deja poner
 * In-Reply-To, así que devuelve el Message-ID que generó: con ese se guarda la
 * copia en Gmail y las respuestas del cliente caen en el mismo hilo.
 */
export async function enviarPorN8n(p: { para: string; nombre: string | null; asunto: string; html: string; texto: string; responderA: string }) {
  const res = await fetch(process.env.ALI_CORREO_N8N_URL as string, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: p.para, toName: p.nombre, subject: p.asunto, html: p.html, text: p.texto, replyTo: p.responderA }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const cuerpo = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`n8n respondió ${res.status}: ${cuerpo.slice(0, 200)}`);
  let d: Record<string, unknown> = {};
  try {
    const j = JSON.parse(cuerpo);
    d = (Array.isArray(j) ? j[0] : j) || {};
  } catch {}
  // SES reemplaza el Message-ID: el que llega al cliente es "<id-de-SES@región.amazonses.com>",
  // con el id que devuelve en "250 Ok <id>" (visto el 02-12-2026 en un correo real). Con ese
  // se guarda la copia en Gmail, para que la respuesta del cliente caiga en el mismo hilo.
  const region = (process.env.ALI_CORREO_SES_REGION || "sa-east-1").trim();
  const sesId = typeof d.response === "string" ? d.response.match(/\bOk\s+([0-9a-f-]{20,})/i)?.[1] : null;
  const messageId = sesId
    ? `<${sesId}@${region}.amazonses.com>`
    : typeof d.messageId === "string" && /^<[^<>\s]+@[^<>\s]+>$/.test(d.messageId)
      ? d.messageId
      : null;
  if (Array.isArray(d.rejected) && d.rejected.length) throw new Error(`SES rechazó el destinatario: ${String(d.response || "").slice(0, 200)}`);
  return { messageId, id: typeof d.response === "string" ? d.response.slice(0, 120) : null };
}

type Respuesta = { codigo: number; texto: string };

/** Lee respuestas SMTP completas (las multilínea terminan en "NNN texto"). */
function lector(socket: tls.TLSSocket) {
  let buffer = "";
  const esperando: { resolver: (r: Respuesta) => void; rechazar: (e: Error) => void }[] = [];
  let error: Error | null = null;

  const despachar = () => {
    while (esperando.length) {
      const lineas = buffer.split("\r\n");
      const fin = lineas.findIndex((l) => /^\d{3} /.test(l));
      if (fin < 0) return;
      const bloque = lineas.slice(0, fin + 1);
      buffer = lineas.slice(fin + 1).join("\r\n");
      esperando.shift()!.resolver({ codigo: Number(bloque[fin].slice(0, 3)), texto: bloque.join("\n") });
    }
  };
  const fallar = (e: Error) => {
    error = e;
    while (esperando.length) esperando.shift()!.rechazar(e);
  };

  socket.on("data", (d) => {
    buffer += d.toString("utf8");
    despachar();
  });
  socket.on("error", fallar);
  socket.on("close", () => fallar(new Error("SES cerró la conexión")));
  socket.on("timeout", () => {
    fallar(new Error("SES no respondió a tiempo"));
    socket.destroy();
  });

  return (): Promise<Respuesta> =>
    new Promise((resolver, rechazar) => {
      if (error) return rechazar(error);
      esperando.push({ resolver, rechazar });
      despachar();
    });
}

/**
 * Manda un correo ya armado (MIME con CRLF). Devuelve el id que da SES
 * ("250 Ok <id>"). Lanza si SES rechaza algo.
 */
export async function enviarPorSes(p: { de: string; para: string; mime: string }): Promise<string> {
  const host = process.env.SES_SMTP_HOST as string;
  const port = Number(process.env.SES_SMTP_PORT || 465);
  const usuario = process.env.SES_SMTP_USER as string;
  const clave = process.env.SES_SMTP_PASS as string;
  if (!smtpConfigurado()) throw new Error("Faltan SES_SMTP_HOST, SES_SMTP_USER o SES_SMTP_PASS en el Entorno del CRM.");
  if (/[\r\n<>]/.test(p.de + p.para)) throw new Error("Dirección inválida");

  const socket = tls.connect({ host, port, servername: host });
  socket.setTimeout(TIMEOUT_MS);
  const leer = lector(socket);
  const paso = async (comando: string | null, espera: number, nombre: string) => {
    if (comando !== null) socket.write(`${comando}\r\n`);
    const r = await leer();
    if (r.codigo !== espera) throw new Error(`SES rechazó ${nombre}: ${r.texto.slice(0, 200)}`);
    return r;
  };

  try {
    await paso(null, 220, "la conexión");
    await paso("EHLO aliminspa.cl", 250, "EHLO");
    await paso("AUTH LOGIN", 334, "AUTH");
    await paso(Buffer.from(usuario).toString("base64"), 334, "el usuario");
    await paso(Buffer.from(clave).toString("base64"), 235, "la clave");
    await paso(`MAIL FROM:<${p.de}>`, 250, "el remitente");
    await paso(`RCPT TO:<${p.para}>`, 250, "el destinatario");
    await paso("DATA", 354, "DATA");
    // Una línea que empieza con "." se duplica (RFC 5321 §4.5.2).
    const cuerpo = p.mime.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    socket.write(`${cuerpo}${cuerpo.endsWith("\r\n") ? "" : "\r\n"}.\r\n`);
    const r = await paso(null, 250, "el mensaje");
    socket.write("QUIT\r\n");
    return r.texto.match(/Ok\s+(\S+)/i)?.[1] || r.texto.slice(4, 80);
  } finally {
    socket.end();
  }
}
