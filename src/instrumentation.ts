/**
 * Temporizador interno del CRM.
 *
 * Next.js ejecuta este archivo una vez al arrancar el servidor. Se usa para que
 * los recordatorios de leads sin contactar y el sync de leads web corran solos,
 * sin depender de n8n ni de un crontab en el VPS.
 *
 * Por que dentro del proceso y no afuera: el aviso mas corto es a los 5
 * minutos, asi que hace falta una pasada por minuto. Un agendador externo es un
 * cuarto punto de falla silencioso en un circuito de notificaciones que ya
 * tiene tres (el tipo del push, el token FCM y la asignacion del lead), y
 * ninguno avisa cuando se cae: el sintoma siempre llega por reporte de un
 * asesor, tarde. Si el CRM esta arriba, el cron esta arriba.
 *
 * Si algun dia el CRM corre replicado, esto se ejecuta en cada replica. No
 * duplica avisos igual: runLeadFollowups avanza el contador con un updateMany
 * condicionado al valor anterior, asi que solo una replica gana cada lead. Lo
 * unico que se duplica es el trabajo de leer, que es barato.
 *
 * La ruta /api/cron/lead-followups sigue existiendo para disparo manual y para
 * un agendador externo, si algun dia se prefiere ese camino.
 */

const CADA_MS = 60 * 1000;
const SYNC_CADA_MS = 2 * 60 * 1000;

export async function register() {
  // El import va DENTRO del if, y el if compara por igualdad en positivo.
  //
  // No es estilo: es la unica forma de que compile. Next construye este archivo
  // dos veces, una para Node y otra para el runtime edge, y reemplaza
  // process.env.NEXT_RUNTIME por una constante en cada build. Con la
  // comparacion en positivo, en el build de edge la condicion queda en false y
  // webpack borra el bloque entero, con import incluido.
  //
  // Con una guarda de salida temprana ("if (... !== 'nodejs') return") el
  // import queda fuera del if, webpack lo sigue igual, y el build falla al
  // intentar empaquetar firebase-admin para edge: esa libreria usa 'tls' y
  // 'stream', que en edge no existen.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // En desarrollo, Next recarga el modulo en cada cambio y se acumularian
    // temporizadores. La marca global sobrevive a la recarga; el proceso no.
    const global_ = globalThis as any;
    if (global_.__cronAlimin) return;
    global_.__cronAlimin = true;

    const { runLeadFollowups } = await import("./lib/followups");

    const pasada = async () => {
      try {
        const resultado = await runLeadFollowups();
        if (resultado.enviados > 0) {
          console.log(
            `[cron] Recordatorios de seguimiento: ${resultado.enviados} enviados de ${resultado.revisados} revisados.`
          );
        }
      } catch (error) {
        // Nunca se relanza: una excepcion aca mataria el temporizador y los
        // recordatorios se apagarian en silencio hasta el proximo reinicio.
        console.error("[cron] Fallo la pasada de recordatorios:", error);
      }
    };

    // La primera pasada ocurre recien al minuto, no al arrancar: asi no compite
    // con el arranque del servidor ni con una migracion que este corriendo.
    const timer = setInterval(pasada, CADA_MS);
    timer.unref?.();

    console.log("[cron] Recordatorios de leads sin contactar activos: una pasada por minuto.");

    // Avisos de leads al grupo de WhatsApp del equipo. Quedan apagados
    // mientras falten las variables de Evolution (ver avisosWhatsappLeads.ts).
    // Va en su propio temporizador: una pasada puede tardar ~30 s por la pausa
    // entre envios, y no debe atrasar los recordatorios push.
    const { runAvisosWhatsappLeads } = await import("./lib/avisosWhatsappLeads");
    const { runResumenesWhatsapp } = await import("./lib/resumenesWhatsapp");
    const { runAvisosLeadScore } = await import("./lib/avisosLeadScore");
    const { runPresupuestoMeta } = await import("./lib/presupuestoMeta");

    let avisoEnCurso = false;
    const pasadaWhatsapp = async () => {
      // Sin solapamiento dentro del proceso; entre replicas lo cubre la clave
      // unica de whatsapp_lead_avisos.
      if (avisoEnCurso) return;
      avisoEnCurso = true;
      try {
        const resultado = await runAvisosWhatsappLeads();
        if (resultado.enviados > 0) {
          console.log(`[cron] Avisos de leads a WhatsApp: ${resultado.enviados} enviados.`);
        }
      } catch (error) {
        console.error("[cron] Fallo la pasada de avisos de WhatsApp:", error);
      }
      // Resumen diario (11:00) y semanal (lunes 00:00). Va aparte para que un
      // fallo en los avisos no impida el resumen, ni al reves.
      try {
        const resumenes = await runResumenesWhatsapp();
        if (resumenes.enviados.length) {
          console.log(`[cron] Resumenes a WhatsApp enviados: ${resumenes.enviados.join(", ")}`);
        }
      } catch (error) {
        console.error("[cron] Fallo la pasada de resumenes de WhatsApp:", error);
      }
      // Avisos del lead score (lo calcula el CRM web en public.lead_score).
      // Apagados mientras falte LEAD_SCORE_AVISOS_DESDE.
      try {
        const score = await runAvisosLeadScore();
        if (score.enviados > 0) {
          console.log(`[cron] Avisos de lead score: ${score.enviados} enviados.`);
        }
      } catch (error) {
        console.error("[cron] Fallo la pasada de avisos de lead score:", error);
      }
      // Leads estancados en Contactado: push a cada asesor y resumen al grupo,
      // una vez al dia a las 9:00 (ver leadsEstancados.ts).
      try {
        const { runLeadsEstancados } = await import("./lib/leadsEstancados");
        const estancados = await runLeadsEstancados();
        if (estancados.push || estancados.grupo) {
          console.log(`[cron] Leads estancados: ${estancados.push} push, grupo ${estancados.grupo ? "sí" : "no"}.`);
        }
      } catch (error) {
        console.error("[cron] Fallo la pasada de leads estancados:", error);
      }
      // Analisis semanal del presupuesto de Meta, lunes 10:00, al grupo
      // "MKT | Alimin" (ver presupuestoMeta.ts). Apagado sin META_ADS_TOKEN.
      try {
        const presupuesto = await runPresupuestoMeta();
        if (presupuesto.enviado) console.log("[cron] Analisis de presupuesto de Meta enviado.");
      } catch (error) {
        console.error("[cron] Fallo el analisis de presupuesto de Meta:", error);
      } finally {
        avisoEnCurso = false;
      }
    };

    const timerWhatsapp = setInterval(pasadaWhatsapp, CADA_MS);
    timerWhatsapp.unref?.();

    // Ali en Instagram y Facebook (lib/aliRedes.ts): retoma las conversaciones
    // donde el asesor lleva 2 h sin responder. Con ALI_REDES_ACTIVA apagada la
    // pasada no hace nada.
    // También pasa a un asesor los leads de Ali que llegaron a 28 puntos o
    // tienen visita agendada.
    const { retomarPendientes, revisarPasesAlAsesor, recuperarSinRespuesta, seguimientosRedes } = await import("./lib/aliRedes");
    const { revisarCorreosSalientes } = await import("./lib/correoSaliente");
    const timerAliRedes = setInterval(async () => {
      try {
        const n = await retomarPendientes();
        if (n) console.log(`[ali-redes] Retomando ${n} conversaciones sin respuesta del asesor.`);
      } catch (error) {
        console.error("[ali-redes] Falló la revisión de conversaciones pendientes:", error);
      }
      // Mensajes que Ali no alcanzó a responder: reintenta 2 veces y después avisa a una persona.
      try {
        const r = await recuperarSinRespuesta();
        if (r.reintentos || r.aPersona) console.log(`[ali-redes] Sin respuesta: ${r.reintentos} reintentos, ${r.aPersona} pasados a una persona.`);
      } catch (error) {
        console.error("[ali-redes] Falló la recuperación de mensajes sin respuesta:", error);
      }
      try {
        const n = await revisarPasesAlAsesor();
        if (n) console.log(`[ali-redes] ${n} leads de Ali pasaron a un asesor.`);
      } catch (error) {
        console.error("[ali-redes] Falló la revisión de leads para pasar al asesor:", error);
      }
      // Seguimiento dentro de la ventana de 24 h de Meta (3 h y ~21 h), 01-12-2026.
      try {
        const n = await seguimientosRedes();
        if (n) console.log(`[ali-redes] ${n} seguimientos enviados.`);
      } catch (error) {
        console.error("[ali-redes] Falló la revisión de seguimientos:", error);
      }
      // Correo de Ali a quien dio su correo en IG/FB y seguimientos de los días 2 y 5.
      try {
        const r = await revisarCorreosSalientes();
        if (r.primeros || r.seguimientos) console.log(`[ali-correo-saliente] ${r.primeros} primeros correos y ${r.seguimientos} seguimientos.`);
      } catch (error) {
        console.error("[ali-correo-saliente] Falló la revisión de correos salientes:", error);
      }
    }, 10 * 60 * 1000);
    timerAliRedes.unref?.();

    // Ali en el correo bienesraices@ (lib/aliCorreo.ts): cada minuto lee la
    // bandeja y responde (o deja borrador, según ALI_CORREO_MODO). Sin la
    // cuenta conectada (/api/correo/conectar) la pasada no hace nada. Se
    // prefirió esto a un webhook de Gmail (Pub/Sub + "watch" que vence cada
    // 7 días): con un minuto de demora es lo mismo para el cliente y no hay
    // otra pieza que se pueda caer (Nicolás, 29-11-2026).
    const { revisarCorreos } = await import("./lib/aliCorreo");
    const timerCorreo = setInterval(async () => {
      try {
        const n = await revisarCorreos();
        if (n) console.log(`[ali-correo] ${n} correos atendidos.`);
      } catch (error) {
        console.error("[ali-correo] Falló la revisión del correo:", error);
      }
    }, 60 * 1000);
    timerCorreo.unref?.();

    // Lo que Ali aprendió de las respuestas manuales, al grupo "MKT | Alimin"
    // (lib/avisoAprendizaje.ts). Lo decide el CRM web.
    const { avisarAprendizajes } = await import("./lib/avisoAprendizaje");
    let aprendizajeEnCurso = false;
    const timerAprendizaje = setInterval(async () => {
      if (aprendizajeEnCurso) return;
      aprendizajeEnCurso = true;
      try {
        const n = await avisarAprendizajes();
        if (n) console.log(`[aprendizaje] Se avisaron ${n} aprendizajes de Ali al grupo.`);
      } catch (error) {
        console.error("[aprendizaje] Falló el aviso al grupo:", error);
      } finally {
        aprendizajeEnCurso = false;
      }
    }, CADA_MS);
    timerAprendizaje.unref?.();

    // ¿Llegó a la visita? (lib/visitaRealizada.ts): push al asesor 2 h
    // después de la hora de la visita para que lo marque. Una vez por visita.
    const { preguntarVisitasPasadas } = await import("./lib/visitaRealizada");
    // Lead con asesor que la IA marcó como calificado (lib/avisoCalificadoIA.ts):
    // push al asesor y aviso al grupo, una vez por lead cada 7 días.
    const { avisarCalificadosIA } = await import("./lib/avisoCalificadoIA");
    // Visitas que vienen (30-11-2026): recordatorio al cliente la víspera y el
    // mismo día (lib/recordatorioVisita.ts) y aviso al asesor para que la
    // confirme (runVisitReminders, que antes nadie llamaba).
    const { recordarVisitas } = await import("./lib/recordatorioVisita");
    const { runVisitReminders } = await import("./lib/cronJobs");
    const timerVisitas = setInterval(async () => {
      try {
        const n = await recordarVisitas();
        if (n) console.log(`[visitas] Se recordó la visita a ${n} clientes.`);
      } catch (error) {
        console.error("[visitas] Falló el recordatorio de visitas al cliente:", error);
      }
      try {
        await runVisitReminders();
      } catch (error) {
        console.error("[visitas] Falló el aviso de visitas al asesor:", error);
      }
      try {
        const n = await preguntarVisitasPasadas();
        if (n) console.log(`[visitas] Se preguntó a los asesores por ${n} visitas pasadas.`);
      } catch (error) {
        console.error("[visitas] Falló la revisión de visitas pasadas:", error);
      }
      try {
        const n = await avisarCalificadosIA();
        if (n) console.log(`[ia-calificado] Se avisó por ${n} leads calificados por la IA.`);
      } catch (error) {
        console.error("[ia-calificado] Falló el aviso de leads calificados:", error);
      }
    }, 10 * 60 * 1000);
    timerVisitas.unref?.();

    // Token de Instagram (lib/tokenInstagram.ts): se renueva solo antes de
    // vencer, así nunca expira. Una revisión al arrancar y después cada día.
    const { renovarTokenInstagram } = await import("./lib/tokenInstagram");
    const revisarToken = async () => {
      try {
        const r = await renovarTokenInstagram();
        if (r !== "vigente") console.log(`[token-instagram] Revisión: ${r}.`);
      } catch (error) {
        console.error("[token-instagram] Falló la revisión:", error);
      }
    };
    setTimeout(revisarToken, 5 * 60 * 1000).unref?.();
    setInterval(revisarToken, 24 * 60 * 60 * 1000).unref?.();

    // Leads del formulario de aliminspa.cl y visitas agendadas.
    //
    // Hasta ahora ningun temporizador los traia: el comentario de
    // /api/cron/process-backlog decia que si, pero este archivo nunca lo hizo.
    // Solo entraban cuando alguien abria el listado filtrado por la web, y
    // entonces llegaban todos juntos -- las "oleadas" que reportaron los asesores.
    //
    // Se leen solo los ultimos 3 dias de la base externa: lo anterior ya entro
    // por el sync completo del listado, y releer la tabla entera cada dos
    // minutos reescribiria miles de leads por nada.
    //
    // No se llama a runProcessBacklog a proposito: ademas de sincronizar, reparte
    // los leads viejos sin dueño de a uno, cada uno con su aviso, y eso seria
    // una oleada nueva de leads antiguos.
    const { syncExternalLeads, syncExternalBookings } = await import("./lib/syncLeads");

    const sincronizar = async () => {
      try {
        await syncExternalLeads({ ultimosDias: 3 });
      } catch (error) {
        console.error("[cron] Fallo el sync de leads web:", error);
      }
      try {
        await syncExternalBookings({ ultimosDias: 3 });
      } catch (error) {
        console.error("[cron] Fallo el sync de visitas agendadas:", error);
      }
    };

    const timerSync = setInterval(sincronizar, SYNC_CADA_MS);
    timerSync.unref?.();

    console.log("[cron] Sync de leads web y visitas activo: una pasada cada 2 minutos.");
  }
}
