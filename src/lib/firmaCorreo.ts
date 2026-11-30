/**
 * Cuerpo y firma de los correos que responde Ali desde bienesraices@
 * (Nicolás, 29-11-2026: "que firme como Ali, del equipo Alimin").
 *
 * HTML de correo: solo tablas y estilos en línea (Gmail y Outlook ignoran
 * <style> y flexbox). Paleta del sitio: gris claro con borde verde, sin
 * navy ni dorado. El logo es PNG porque Outlook no muestra webp.
 */

const SITIO = "https://aliminspa.cl";
const LOGO = `${SITIO}/assets/venta-terrenos/logo-alimin-icon.png`;
const VERDE = "#4ba646";
const VERDE_TEXTO = "#3f8f3b";
const GRIS_FONDO = "#f4f6f4";
const TEXTO = "#2b2f2b";
const SUAVE = "#6b726b";
const FUENTE = "Arial, Helvetica, sans-serif";

const escapar = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Enlaces del texto como <a>, sin la puntuación final. */
function enlazar(s: string) {
  return s.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]]/g, (url) => {
    const visible = url.replace(/^https?:\/\//, "").replace(/\/$/, "");
    return `<a href="${url}" style="color:${VERDE_TEXTO};text-decoration:underline;">${visible}</a>`;
  });
}

export const FIRMA_TEXTO = ["--", "Ali", "Equipo Alimin · Terrenos en El Tabo", "aliminspa.cl · Agendar visita: aliminspa.cl/agendar-visita"].join("\n");

export const FIRMA_HTML = `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:28px;border-collapse:collapse;">
  <tr>
    <td style="border-left:3px solid ${VERDE};background:${GRIS_FONDO};padding:14px 18px 14px 16px;border-radius:0 8px 8px 0;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
        <tr>
          <td valign="middle" style="padding-right:14px;">
            <img src="${LOGO}" width="44" height="41" alt="Alimin" style="display:block;border:0;outline:none;width:44px;height:41px;">
          </td>
          <td valign="middle" style="font-family:${FUENTE};">
            <div style="font-size:16px;line-height:20px;font-weight:bold;color:${TEXTO};">Ali</div>
            <div style="font-size:13px;line-height:18px;color:${SUAVE};">Equipo Alimin &middot; Terrenos en El Tabo</div>
          </td>
        </tr>
        <tr>
          <td colspan="2" style="padding-top:10px;font-family:${FUENTE};font-size:13px;line-height:18px;">
            <a href="${SITIO}" style="color:${VERDE_TEXTO};text-decoration:none;font-weight:bold;">aliminspa.cl</a>
            <span style="color:#c3c9c3;">&nbsp;|&nbsp;</span>
            <a href="${SITIO}/agendar-visita" style="color:${VERDE_TEXTO};text-decoration:none;">Agendar visita</a>
            <span style="color:#c3c9c3;">&nbsp;|&nbsp;</span>
            <a href="${SITIO}/proyectos/lomas-del-mar" style="color:${VERDE_TEXTO};text-decoration:none;">Lomas del Mar</a>
            <span style="color:#c3c9c3;">&nbsp;|&nbsp;</span>
            <a href="${SITIO}/proyectos/arena-y-sol" style="color:${VERDE_TEXTO};text-decoration:none;">Arena y Sol</a>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>`.trim();

export interface Adjunto {
  nombre: string;
  url: string;
}

/**
 * Texto de Ali (párrafos separados por línea en blanco) → HTML del correo
 * con la firma. Los documentos que eligió Ali van como botones con enlace,
 * no como archivos pegados (una guía de 5 MB pesa y muchas veces rebota).
 */
export function correoHtml(cuerpo: string, documentos: Adjunto[] = [], firmaHtml: string = FIRMA_HTML) {
  const parrafos = cuerpo
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 14px 0;">${enlazar(escapar(p)).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
  const botones = documentos.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 4px 0;border-collapse:collapse;"><tr>${documentos
        .map(
          (d) =>
            `<td style="padding:0 8px 8px 0;"><a href="${escapar(d.url)}" style="display:inline-block;padding:9px 16px;border:1px solid ${VERDE};border-radius:6px;background:#ffffff;color:${VERDE_TEXTO};font-family:${FUENTE};font-size:14px;font-weight:bold;text-decoration:none;">${escapar(d.nombre)}</a></td>`
        )
        .join("")}</tr></table>`
    : "";
  return `<div style="font-family:${FUENTE};font-size:15px;line-height:22px;color:${TEXTO};max-width:600px;">
${parrafos}
${botones}
${firmaHtml}
</div>`;
}

export function correoTexto(cuerpo: string, documentos: Adjunto[] = [], firmaTexto: string = FIRMA_TEXTO) {
  const docs = documentos.map((d) => `${d.nombre}: ${d.url}`).join("\n");
  return [cuerpo.trim(), docs, firmaTexto].filter(Boolean).join("\n\n");
}
