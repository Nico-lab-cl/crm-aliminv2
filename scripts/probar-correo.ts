/**
 * Prueba local de las piezas de lib/aliCorreo.ts que no tocan Gmail ni la
 * base: corte de citas, ruido, bajas, MIME y el HTML con la firma de Ali.
 *   npx ts-node -r tsconfig-paths/register --transpile-only -O '{"module":"commonjs","moduleResolution":"node"}' scripts/probar-correo.ts [salida.html]
 */
import { writeFileSync } from "fs";
import { armarMime, esCorreoPersonal, esTextoRepetido, loMandoAli, motivoDeRuido, pideBaja, respondeAvisoDeVisita, respuestaComercial, respuestaPostventa, separarCita } from "../src/lib/aliCorreo";
import { correoHtml } from "../src/lib/firmaCorreo";

let fallas = 0;
function igual(nombre: string, real: unknown, esperado: unknown) {
  const ok = JSON.stringify(real) === JSON.stringify(esperado);
  if (!ok) fallas++;
  console.log(`${ok ? "✔" : "✘"} ${nombre}${ok ? "" : `\n   esperado: ${JSON.stringify(esperado)}\n   real:     ${JSON.stringify(real)}`}`);
}

// Casos reales del buzón (29-11-2026), sin datos de contacto.
igual(
  "corta la cita de Gmail",
  separarCita("Quiero más información\n\nEl mié, 19 de ago de 2026, 3:52, Alimin Bienes Raíces <bienesraices@aliminspa.cl> escribió:\n> Tu terreno...").propio,
  "Quiero más información"
);
igual(
  "corta 'El … escribió' partido en dos líneas",
  separarCita("Me interesa\nEl lun, 9 nov 2026 11:02, Alimin\nBienes Raíces <x@y.cl> escribió:\ncita").propio,
  "Me interesa"
);
igual("corta firma de Outlook", separarCita("Hola...me llamas por favor\nObtener Outlook para Android\n\nDe: Alimin").propio, "Hola...me llamas por favor");

const base = { email: "persona@gmail.com", asunto: "Re: Terrenos a 10 min de la playa", texto: "Hola, ¿cuál es el valor?", etiquetas: ["INBOX", "CATEGORY_PERSONAL"], headers: {} as Record<string, string> };
igual("cliente real no es ruido", motivoDeRuido(base), null);
igual("rebote", motivoDeRuido({ ...base, email: "mailer-daemon@sa-east-1.amazonses.com" }), "remitente automático");
igual("queja de SES", motivoDeRuido({ ...base, email: "complaints@email-abuse.amazonses.com" }), "remitente automático");
igual("Hostinger (boletín)", motivoDeRuido({ ...base, email: "news@hostinger.com", headers: { "list-unsubscribe": "<mailto:x>" } }), "boletín");
igual("respuesta automática", motivoDeRuido({ ...base, asunto: "Respuesta automática : Me encuentro de vacaciones" }), "respuesta automática");
igual("Calendar aceptada", motivoDeRuido({ ...base, asunto: "Aceptada: Visita Lomas del Mar" }), "Calendar");
igual("nuestro propio correo", motivoDeRuido({ ...base, email: "bienesraices@aliminspa.cl" }), "es nuestro");

// Correos automáticos que no lo declaran y respuestas a avisos de visita (25-12-2026).
igual("acuse automático de Banchile", motivoDeRuido({ ...base, email: "certificaciones@empresa.cl", asunto: "Acuso de Recibo Certificación", texto: "Acuso recibo de la solicitud de certificación" }), "respuesta automática");
igual("'este es un correo automático'", motivoDeRuido({ ...base, texto: "Este es un correo generado automáticamente, por favor no responda este correo." }), "respuesta automática");
igual("remitente vacío (rebote o contestador)", motivoDeRuido({ ...base, headers: { "return-path": "<>" } }), "respuesta automática");
igual("👍 de Gmail", motivoDeRuido({ ...base, texto: "👍 Ana Pérez reaccionó a través de Gmail" }), "reacción de Gmail");
igual("cliente que nombra un correo automático no es ruido", motivoDeRuido({ ...base, texto: "Me llegó un correo automático de ustedes, ¿cuál es el valor?" }), null);
igual("cliente con n° de terreno no es ruido", motivoDeRuido({ ...base, asunto: "Solicitud terreno n° 30" }), null);
igual("reagendar no es ruido", motivoDeRuido({ ...base, asunto: "Re: Tu visita a Lomas del Mar es mañana sábado 26 de diciembre a las 11:00", texto: "Imposible  ay que reagendar" }), null);
igual("responde un aviso de visita", respondeAvisoDeVisita("Re: Te esperamos hoy a las 16:00 en Lomas del Mar"), true);
igual("no es aviso de visita", respondeAvisoDeVisita("Re: Fanny, ¿te faltó agendar tu visita?"), false);
igual("lo mandó Ali", loMandoAli("Ali · Equipo Alimin <bienesraices@aliminspa.cl>"), true);
igual("lo mandó Ali (codificado B)", loMandoAli(`=?UTF-8?B?${Buffer.from("Ali · Equipo Alimin").toString("base64")}?= <bienesraices@aliminspa.cl>`), true);
igual("lo mandó Ali (codificado Q)", loMandoAli("=?UTF-8?Q?Ali_=C2=B7_Equipo_Alimin?= <bienesraices@aliminspa.cl>"), true);
igual("lo mandó el equipo a mano", loMandoAli("Alimin Inmobiliaria <bienesraices@aliminspa.cl>"), false);
igual("lo mandó una persona desde el CRM web", loMandoAli("Marcela · Alimin <bienesraices@aliminspa.cl>"), false);
igual("correo personal", [esCorreoPersonal("a@hotmail.cl"), esCorreoPersonal("a@banchilepagos.cl")], [true, false]);
const robot = "Estimado cliente: su requerimiento folio 1234 fue ingresado a nuestro sistema y será revisado por un ejecutivo.";
igual("robot repite con otro folio", esTextoRepetido(robot.replace("1234", "5678"), [robot]), true);
igual("'Confirmo' dos veces no es un robot", esTextoRepetido("Confirmo, gracias", ["Confirmo, gracias"]), false);
igual("respuestas fijas con su texto", [/nuestra área de postventa, que/.test(respuestaPostventa(null)), /Ya avisamos a nuestro equipo comercial, que revisará su propuesta\. Si hay interés/.test(respuestaComercial(null)) && !/consulta/.test(respuestaComercial(null))], [true, true]);

igual("baja: 'No quiero más sus propaganda'", pideBaja("No quiero más sus propaganda, gracias"), true);
igual("baja: 'ese sueño ya fue'", pideBaja("Por favor ése sueño ya fue por favor no me envíes nada más 😴"), true);
igual("no es baja si deja teléfono", pideBaja("No me envíen más correos, llámenme al 9 8765 4321"), false);
igual("no es baja una consulta", pideBaja("Quiero más información"), false);

const mime = armarMime({ para: "Persona <persona@gmail.com>", asunto: "Re: Hola", inReplyTo: "<abc@mail.gmail.com>", references: "<z@x>", html: "<p>hola</p>", texto: "hola" });
igual("MIME responde en el hilo", /In-Reply-To: <abc@mail.gmail.com>/.test(mime) && /References: <z@x> <abc@mail.gmail.com>/.test(mime), true);
igual("MIME no duplica Re:", /Subject: Re: Hola\r\n/.test(mime), true);
igual("MIME remitente Ali", /^From: =\?UTF-8\?B\?.+\?= <bienesraices@aliminspa.cl>/.test(mime), true);

const ejemplo = [
  "Buenas tardes, María Teresa:",
  "Le escribe Ali, del equipo de Alimin. Disculpe la demora en responderle.",
  "Gracias por dejarnos su número: un asesor la contactará por WhatsApp a la brevedad para coordinar su visita a Lomas del Mar.",
  "Lomas del Mar está en la comuna de El Tabo, a unos 10 minutos en auto de la playa. Si prefiere elegir usted el día y la hora de la visita, puede hacerlo aquí: https://aliminspa.cl/agendar-visita",
  "Quedo atento a cualquier consulta.",
].join("\n\n");
const html = `<!doctype html><html><head><meta charset="utf-8"><title>Correo de Ali</title></head><body style="margin:0;padding:32px;background:#e9ece9;">
<div style="max-width:680px;margin:0 auto;background:#fff;padding:28px 32px;border-radius:8px;">${correoHtml(ejemplo, [{ nombre: "Guía de Lomas del Mar", url: "https://aliminspa.cl/brochure" }])}</div>
<div style="max-width:680px;margin:24px auto 0;background:#fff;padding:28px 32px;border-radius:8px;">${correoHtml(respuestaPostventa("benjamin"))}</div>
</body></html>`;
if (process.argv[2]) writeFileSync(process.argv[2], html);

console.log(fallas ? `\n${fallas} fallas` : "\nTodo OK");
process.exit(fallas ? 1 : 0);
