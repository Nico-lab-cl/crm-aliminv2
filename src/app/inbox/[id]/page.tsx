"use client";

import { useEffect, useState, useRef } from "react";
import {
  ArrowLeft, Send, User, Facebook, Instagram, ShieldCheck, MessageCircle, Globe,
  Paperclip, Mic, Trash2, Square, Loader2, AlertCircle, ThumbsUp, ThumbsDown,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { format } from "date-fns";
import { es } from "date-fns/locale";

/**
 * Formatos de audio que se intentan al grabar, en orden de preferencia.
 *
 * Android y Chrome graban en WEBM/Opus; iOS y Safari no lo soportan y caen a
 * MP4/AAC. Se prueban en orden porque MediaRecorder no negocia solo: si se le
 * pide un formato que no conoce, revienta en vez de elegir otro.
 */
const FORMATOS_DE_AUDIO = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

function formatoDeAudioSoportado(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  return FORMATOS_DE_AUDIO.find((f) => MediaRecorder.isTypeSupported(f)) || null;
}

/** "1:07" a partir de milisegundos. */
function duracion(ms: number) {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export default function ChatDetailPage({ params }: { params: { id: string } }) {
  const [conversation, setConversation] = useState<any>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sinAcceso, setSinAcceso] = useState(false);

  // 👍/👎 a las respuestas de Ali en redes y WhatsApp: llegan a Agentes IA →
  // Pruebas del equipo, donde se convierten en reglas (Nicolás, 22-11-2026).
  const [votos, setVotos] = useState<Record<string, { voto: "bien" | "mal"; correccion: string | null; autor: string | null }>>({});
  const [corrigiendo, setCorrigiendo] = useState<string | null>(null);
  const [correccion, setCorreccion] = useState("");
  const [guardandoVoto, setGuardandoVoto] = useState(false);
  const sePuedeCalificar = ["instagram", "facebook", "whatsapp"].includes(conversation?.platform);

  // Grabación de voz
  const [grabando, setGrabando] = useState(false);
  const [msGrabados, setMsGrabados] = useState(0);
  const grabadora = useRef<MediaRecorder | null>(null);
  const trozos = useRef<Blob[]>([]);
  const inicioGrabacion = useRef(0);
  const cronometro = useRef<ReturnType<typeof setInterval> | null>(null);
  const cancelada = useRef(false);

  const inputArchivo = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // El polling trae los mensajes cada 5 s. Solo se baja al final si el asesor
  // ya estaba abajo (o recién abre el chat, o acaba de enviar): antes lo
  // devolvía al final cada vez que subía a leer (Bárbara, 14-12-2026).
  const pegadoAbajo = useRef(true);
  const forzarBajada = useRef(true);
  const router = useRouter();

  useEffect(() => {
    if (sinAcceso) return; // Sin acceso no se sigue consultando.
    fetchChat();
    const interval = setInterval(fetchChat, 5000); // Polling cada 5 seg
    return () => clearInterval(interval);
  }, [params.id, sinAcceso]);

  useEffect(() => {
    const caja = scrollRef.current;
    if (!caja || messages.length === 0) return;
    if (forzarBajada.current || pegadoAbajo.current) {
      caja.scrollTop = caja.scrollHeight;
      forzarBajada.current = false;
      pegadoAbajo.current = true;
    }
  }, [messages]);

  const alScrollear = () => {
    const caja = scrollRef.current;
    if (!caja) return;
    pegadoAbajo.current = caja.scrollHeight - caja.scrollTop - caja.clientHeight < 80;
  };

  // Si el asesor sale de la pantalla con el micrófono abierto, hay que soltarlo:
  // el indicador de grabación quedaría encendido en el teléfono.
  useEffect(() => {
    return () => {
      if (cronometro.current) clearInterval(cronometro.current);
      grabadora.current?.stream.getTracks().forEach((t) => t.stop());
    };
  }, []);

  useEffect(() => {
    if (!sePuedeCalificar) return;
    fetch(`/api/messages/calificar?conversationId=${params.id}`)
      .then((r) => r.json())
      .then((d) => setVotos(d.votos || {}))
      .catch(() => {});
  }, [params.id, sePuedeCalificar]);

  const calificar = async (messageId: string, voto: "bien" | "mal" | null, texto?: string) => {
    setGuardandoVoto(true);
    try {
      const res = await fetch("/api/messages/calificar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: params.id, messageId, voto, correccion: texto }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(d.error || "No se pudo guardar la calificación.");
        return;
      }
      setVotos(d.votos || {});
      setCorrigiendo(null);
      setCorreccion("");
    } catch {
      setError("Sin conexión. Intenta de nuevo.");
    } finally {
      setGuardandoVoto(false);
    }
  };

  const fetchChat = async () => {
    try {
      const res = await fetch(`/api/messages/conversations/${params.id}`);
      // 404: el chat es de otro asesor o no es del chat web (ver filtroBandeja
      // en lib/ali.ts). No se muestra nada de la conversación.
      if (res.status === 404) {
        setSinAcceso(true);
        return;
      }
      const data = await res.json();
      setConversation(data);
      // Sin mensajes nuevos no se toca la lista: evita repintar y mover la vista.
      setMessages((previos) => {
        const nuevos = data.messages || [];
        return JSON.stringify(previos) === JSON.stringify(nuevos) ? previos : nuevos;
      });
    } catch (error) {
      console.error("Error loading chat", error);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputText.trim() || sending) return;

    setSending(true);
    setError(null);
    try {
      // Usamos el sourceType del último mensaje recibido para responder
      const lastMetaMessage = [...messages].reverse().find(m => m.senderType === "meta");
      const sourceType = lastMetaMessage?.sourceType || "DIRECT";
      const sourceId = lastMetaMessage?.sourceId;

      const res = await fetch("/api/messages/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: params.id,
          text: inputText,
          sourceType,
          sourceId,
        }),
      });

      if (res.ok) {
        setInputText("");
        forzarBajada.current = true;
        fetchChat();
      } else {
        // El servidor explica el rechazo de Meta en palabras del asesor
        // (motivoDelRechazoDeMeta en /api/messages/send).
        const datos = await res.json().catch(() => ({}));
        setError(
          datos.motivo ||
            (res.status === 404
              ? "Este chat ya no está a tu cargo: lo tiene asignado otro asesor."
              : "No se pudo enviar el mensaje por un problema del servidor. Intenta de nuevo en un momento.")
        );
      }
    } catch (error) {
      console.error("Error sending message", error);
      setError("Sin conexión. El mensaje no se envió.");
    } finally {
      setSending(false);
    }
  };

  /** Sube un archivo (foto, video o audio grabado) al chat. */
  const enviarAdjunto = async (archivo: File, durationMs?: number) => {
    setSending(true);
    setError(null);

    try {
      const cuerpo = new FormData();
      cuerpo.append("conversationId", params.id);
      cuerpo.append("file", archivo);
      if (inputText.trim()) cuerpo.append("text", inputText.trim());
      if (durationMs) cuerpo.append("durationMs", String(Math.round(durationMs)));

      const res = await fetch("/api/messages/media", { method: "POST", body: cuerpo });
      const datos = await res.json().catch(() => ({}));

      if (res.ok) {
        setInputText("");
        forzarBajada.current = true;
        fetchChat();
      } else {
        setError(datos.error || "No se pudo enviar el archivo.");
      }
    } catch (e) {
      console.error("Error enviando adjunto", e);
      setError("Sin conexión. El archivo no se envió.");
    } finally {
      setSending(false);
    }
  };

  const alElegirArchivo = (e: React.ChangeEvent<HTMLInputElement>) => {
    const archivo = e.target.files?.[0];
    // El input se limpia siempre: si no, elegir dos veces la misma foto no
    // dispara el evento la segunda vez.
    e.target.value = "";
    if (archivo) enviarAdjunto(archivo);
  };

  const empezarAGrabar = async () => {
    setError(null);

    const formato = formatoDeAudioSoportado();
    if (!formato) {
      setError("Este teléfono no puede grabar audio desde la app. Actualiza la aplicación.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream, { mimeType: formato });

      trozos.current = [];
      cancelada.current = false;
      inicioGrabacion.current = Date.now();

      rec.ondataavailable = (evento) => {
        if (evento.data.size > 0) trozos.current.push(evento.data);
      };

      rec.onstop = () => {
        // Soltar el micrófono apaga el indicador rojo del sistema. Va acá y no
        // en el botón porque hay dos caminos hacia el stop (enviar y cancelar).
        stream.getTracks().forEach((t) => t.stop());

        const ms = Date.now() - inicioGrabacion.current;
        const trozosGrabados = trozos.current;
        trozos.current = [];

        if (cancelada.current || trozosGrabados.length === 0) return;

        // Menos de un segundo es casi siempre un toque accidental en el botón.
        if (ms < 1000) {
          setError("La grabación fue muy corta.");
          return;
        }

        // El tipo se recorta antes del ";codecs=..." porque el servidor valida
        // contra una lista de tipos base.
        const tipoBase = formato.split(";")[0];
        const extension = tipoBase.includes("mp4") ? "m4a" : tipoBase.includes("ogg") ? "ogg" : "webm";
        const blob = new Blob(trozosGrabados, { type: tipoBase });

        enviarAdjunto(new File([blob], `audio-${Date.now()}.${extension}`, { type: tipoBase }), ms);
      };

      rec.start();
      grabadora.current = rec;
      setGrabando(true);
      setMsGrabados(0);

      cronometro.current = setInterval(() => {
        const transcurrido = Date.now() - inicioGrabacion.current;
        setMsGrabados(transcurrido);
        // Corte de seguridad: a los 5 minutos se envía solo, antes de acercarse
        // al límite de tamaño del servidor.
        if (transcurrido > 5 * 60 * 1000) detenerGrabacion(false);
      }, 200);
    } catch (e) {
      console.error("No se pudo abrir el micrófono", e);
      setError(
        "No se pudo usar el micrófono. Revisa que la app tenga permiso de grabación en los ajustes del teléfono."
      );
    }
  };

  const detenerGrabacion = (cancelar: boolean) => {
    cancelada.current = cancelar;
    if (cronometro.current) {
      clearInterval(cronometro.current);
      cronometro.current = null;
    }
    grabadora.current?.stop();
    grabadora.current = null;
    setGrabando(false);
    setMsGrabados(0);
  };

  if (sinAcceso) {
    return (
      <div className="p-8 flex flex-col items-center gap-4 text-center text-slate-500">
        <AlertCircle size={32} className="text-slate-300" />
        <p className="font-medium">Este chat no está disponible.</p>
        <p className="text-sm text-slate-400">Puede que lo tenga asignado otro asesor.</p>
        <button
          onClick={() => router.push("/inbox")}
          className="px-4 py-2 rounded-xl bg-slate-100 text-slate-600 text-sm font-bold hover:bg-slate-200"
        >
          Volver a la bandeja
        </button>
      </div>
    );
  }

  if (!conversation) return <div className="p-8 text-center text-slate-400">Cargando chat...</div>;

  // En el chat web sí sabemos si la persona sigue con la ventana abierta: el
  // widget marca su presencia cada vez que consulta por mensajes nuevos.
  const esChatWeb = conversation.platform === "web";
  const visitanteEnLinea =
    esChatWeb &&
    conversation.visitorLastSeenAt &&
    Date.now() - new Date(conversation.visitorLastSeenAt).getTime() < 60_000;

  // Los adjuntos solo viajan por el chat de la web. Messenger e Instagram
  // exigen subir el archivo a la API de Meta primero, que no está construido;
  // mostrar los botones ahí prometería algo que el servidor va a rechazar.
  const puedeAdjuntar = esChatWeb;

  // Messenger e Instagram solo dejan responder por mensaje privado hasta 24 h
  // después del último mensaje del cliente. Se avisa antes de que el asesor
  // escriba, en vez de dejarlo descubrirlo con un error. Si lo último del
  // cliente fue un comentario, la respuesta va al comentario y no hay plazo.
  const red = conversation.platform === "instagram" ? "Instagram" : conversation.platform === "whatsapp" ? "WhatsApp" : "Facebook";
  const ultimoDelCliente = esChatWeb ? null : [...messages].reverse().find((m) => m?.senderType === "meta");
  const horasDesdeElCliente =
    ultimoDelCliente?.sourceType === "DIRECT"
      ? (Date.now() - new Date(ultimoDelCliente.createdAt).getTime()) / 3_600_000
      : null;
  const ventanaCerrada = horasDesdeElCliente !== null && horasDesdeElCliente >= 24;
  const horasQueQuedan =
    horasDesdeElCliente !== null && !ventanaCerrada ? Math.max(1, Math.floor(24 - horasDesdeElCliente)) : null;

  return (
    <div className="flex flex-col h-screen bg-[#F5F7F9]">
      {/* Header */}
      <header className="bg-white px-4 py-4 border-b border-slate-100 flex items-center gap-3 sticky top-0 z-10 shadow-sm">
        <button onClick={() => router.back()} className="p-2 hover:bg-slate-100 rounded-full transition-colors">
          <ArrowLeft size={20} className="text-slate-600" />
        </button>

        <div className="w-10 h-10 rounded-xl bg-slate-100 flex items-center justify-center text-slate-400 relative overflow-hidden flex-shrink-0">
          {conversation.lead?.image || conversation.metaImage ? (
              <img src={conversation.lead?.image || conversation.metaImage} alt="Avatar" className="w-full h-full object-cover rounded-xl" />
          ) : (
              <User size={20} />
          )}
          <div className="absolute -bottom-1 -right-1 w-5 h-5 rounded-lg bg-white shadow-sm flex items-center justify-center ring-2 ring-white">
            {conversation.platform === "web" ? (
                <Globe size={10} className="text-emerald-600" />
            ) : conversation.platform === "facebook" ? (
                <Facebook size={10} className="text-[#1877F2]" fill="currentColor" />
            ) : conversation.platform === "instagram" ? (
                <Instagram size={10} className="text-[#E4405F]" />
            ) : conversation.platform === "whatsapp" ? (
                <MessageCircle size={10} className="text-[#25D366]" />
            ) : (
                <div className="text-black font-black text-[7px] leading-none">TT</div>
            )}
          </div>
        </div>

        <div className="flex-1 min-w-0">
          <h2 className="font-bold text-slate-800 truncate leading-tight">
            {conversation.lead ? `${conversation.lead.firstName} ${conversation.lead.lastName}` : (conversation.metaName || `Usuario Meta (${conversation.psid.slice(-4)})`)}
          </h2>
          <div className="flex items-center gap-1">
             {esChatWeb ? (
               <>
                 <div className={`w-1.5 h-1.5 rounded-full ${visitanteEnLinea ? "bg-green-500 animate-pulse" : "bg-slate-300"}`} />
                 <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                   {visitanteEnLinea ? "En la página ahora" : "Salió de la página"}
                 </span>
               </>
             ) : (
               <>
                 <div className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse" />
                 <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">En Línea</span>
               </>
             )}
          </div>
        </div>
      </header>

      {/* Messages List */}
      <div
        ref={scrollRef}
        onScroll={alScrollear}
        className="flex-1 overflow-y-auto p-4 flex flex-col gap-4 bg-[url('https://www.transparenttextures.com/patterns/cubes.png')] bg-opacity-5"
      >
        {messages.map((msg, i) => {
          if (!msg) return null;
          // Ali, la asistente con IA del chat web, va del lado del equipo pero
          // con otro color, para que nadie confunda lo que dijo con lo que dijo
          // un asesor.
          const esAli = msg.senderType === "ali";
          const isMe = msg.senderType === "advisor" || esAli;

          // Notas internas de la respuesta automática de IG/FB ("Abrió el
          // brochure..."): no se le mandaron al cliente, van al centro.
          if (msg.sourceType === "EVENTO") {
            return (
              <div key={msg.id || i} className="flex justify-center">
                <div className="px-3 py-1.5 rounded-full bg-slate-100 border border-slate-200 text-[11px] text-slate-600">
                  {msg.text}
                  {msg.createdAt && (
                    <span className="ml-2 text-slate-400">
                      {format(new Date(msg.createdAt), "dd/MM HH:mm", { locale: es })}
                    </span>
                  )}
                </div>
              </div>
            );
          }

          let formattedTime = "";
          try {
            if (msg.createdAt) {
               formattedTime = format(new Date(msg.createdAt), "HH:mm", { locale: es });
            }
          } catch (e) {
            console.error("Error formatting date", e);
          }

          // El tipo del adjunto viene de la tabla MessageMedia. Sin ella, lo que
          // tiene mediaUrl es una imagen, salvo los audios y videos de Instagram/Facebook llegan con la URL de Meta y
          // el texto "[Audio]"/"[Video]" (o la transcripción "🎤 (audio) …").
          const textoMsg = String(msg.text || "");
          const tipoAdjunto =
            msg.media?.kind ||
            (msg.mediaUrl
              ? /^(\[audio\]|🎤)/i.test(textoMsg)
                ? "audio"
                : /^\[video\]/i.test(textoMsg)
                  ? "video"
                  : "image"
              : null);

          return (
            <div key={msg.id || i} className={`flex flex-col ${isMe ? "items-end" : "items-start"}`}>
              {/* Message Bubble */}
              <div className={`
                max-w-[85%] px-4 py-3 rounded-2xl text-sm shadow-sm
                ${esAli
                  ? "bg-violet-50 text-slate-800 rounded-tr-none border border-violet-200"
                  : isMe
                  ? "bg-primary text-white rounded-tr-none"
                  : "bg-white text-slate-800 rounded-tl-none border border-slate-100 text-[15px]"}
              `}>
                {esAli && (
                  <div className="text-[10px] font-black uppercase text-violet-600 mb-1">
                    {msg.sourceType === "HANDOFF"
                      ? "Ali (IA) · pidió un asesor"
                      : msg.sourceType === "AUTO"
                      ? "Respuesta automática"
                      : "Ali (IA)"}
                  </div>
                )}
                {msg.sourceType === "COMMENT" && !isMe && (
                   <div className="text-[10px] font-black uppercase text-pink-500 mb-2 flex items-center gap-1">
                      <MessageCircle size={10} /> Comentario Público
                   </div>
                )}

                {msg.postContent && !isMe && (
                  <div className="mb-3 rounded-xl overflow-hidden border border-slate-100 bg-slate-50 shadow-sm transition-all hover:shadow-md cursor-pointer group">
                    {(() => {
                      try {
                        const content = JSON.parse(msg.postContent);
                        return (
                          <div className="flex flex-col">
                            {content.image && (
                              <div className="w-full aspect-video bg-slate-200 overflow-hidden relative">
                                <img src={content.image} alt="Post" className="w-full h-full object-cover transition-transform group-hover:scale-105" />
                                <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 to-transparent p-3">
                                   <p className="text-[10px] font-black text-white/90 uppercase tracking-widest">Publicación Referenciada</p>
                                </div>
                              </div>
                            )}
                            <div className="p-3">
                               <p className="text-[13px] text-slate-700 italic leading-relaxed border-l-2 border-slate-300 pl-3">
                                 "{content.text || "Publicación con imagen y sin texto"}"
                               </p>
                            </div>
                          </div>
                        );
                      } catch (e) {
                        return null;
                      }
                    })()}
                  </div>
                )}

                {tipoAdjunto === "image" && msg.mediaUrl && (
                  <div className="mb-2 rounded-xl overflow-hidden border border-slate-100 shadow-sm transition-all hover:scale-[1.02] cursor-zoom-in">
                    <img
                        src={msg.mediaUrl}
                        alt="Adjunto"
                        className="max-w-full h-auto object-contain bg-slate-50"
                        onClick={() => window.open(msg.mediaUrl, '_blank')}
                    />
                  </div>
                )}

                {tipoAdjunto === "audio" && msg.mediaUrl && (
                  <div className="mb-2 min-w-[220px]">
                    {/* Reproductor nativo a propósito: uno propio tendría que
                        resolver buffering, seek y formatos por su cuenta, y en
                        el WebView del APK el nativo es el que mejor se porta. */}
                    <audio
                      controls
                      preload="metadata"
                      src={msg.mediaUrl}
                      className="w-full h-10"
                    />
                    {msg.media?.durationMs ? (
                      <div className={`text-[10px] font-bold mt-1 ${isMe ? "text-white/70" : "text-slate-400"}`}>
                        {duracion(msg.media.durationMs)}
                      </div>
                    ) : null}
                  </div>
                )}

                {tipoAdjunto === "video" && msg.mediaUrl && (
                  <div className="mb-2 rounded-xl overflow-hidden border border-slate-100 shadow-sm">
                    <video
                      controls
                      preload="metadata"
                      src={msg.mediaUrl}
                      playsInline
                      className="max-w-full h-auto bg-black"
                    />
                  </div>
                )}

                <div className="leading-relaxed whitespace-pre-wrap break-words">
                  {msg.text}
                </div>
              </div>

              {/* Meta Info */}
              <div className="mt-1 flex items-center gap-2 px-1">
                <span className="text-[9px] font-bold text-slate-400 uppercase">
                   {formattedTime}
                </span>
                {isMe && !esAli && (
                  <div className="flex items-center gap-1 text-[9px] font-black text-primary uppercase">
                    <ShieldCheck size={10} /> {msg.sender?.name || "Asesor"}
                  </div>
                )}
                {esAli && sePuedeCalificar && msg.id && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={guardandoVoto}
                      onClick={() => calificar(msg.id, votos[msg.id]?.voto === "bien" ? null : "bien")}
                      aria-label="Ali respondió bien"
                      className={`p-1.5 rounded-full ${votos[msg.id]?.voto === "bien" ? "bg-emerald-100 text-emerald-700" : "text-slate-400"}`}
                    >
                      <ThumbsUp size={13} />
                    </button>
                    <button
                      type="button"
                      disabled={guardandoVoto}
                      onClick={() => {
                        if (votos[msg.id]?.voto === "mal" && corrigiendo !== msg.id) return calificar(msg.id, null);
                        setCorrigiendo(msg.id);
                        setCorreccion(votos[msg.id]?.correccion || "");
                      }}
                      aria-label="Ali respondió mal"
                      className={`p-1.5 rounded-full ${votos[msg.id]?.voto === "mal" ? "bg-rose-100 text-rose-700" : "text-slate-400"}`}
                    >
                      <ThumbsDown size={13} />
                    </button>
                    {votos[msg.id]?.autor && <span className="text-[9px] font-bold text-slate-400">{votos[msg.id]?.autor}</span>}
                  </div>
                )}
              </div>
              {esAli && votos[msg.id]?.voto === "mal" && votos[msg.id]?.correccion && corrigiendo !== msg.id && (
                <div className="mt-1 max-w-[85%] text-[11px] text-rose-700 bg-rose-50 border border-rose-100 rounded-xl px-3 py-1.5 whitespace-pre-wrap">
                  Debió decir: {votos[msg.id]?.correccion}
                </div>
              )}
              {esAli && corrigiendo === msg.id && (
                <div className="mt-1 w-[85%] bg-white border border-rose-200 rounded-xl p-2 space-y-2">
                  <textarea
                    value={correccion}
                    onChange={(e) => setCorreccion(e.target.value)}
                    rows={3}
                    maxLength={2000}
                    placeholder="¿Qué debió decir Ali? (opcional, pero ayuda mucho)"
                    className="w-full text-sm border border-slate-200 rounded-lg px-2 py-1.5 outline-none"
                  />
                  <div className="flex gap-2 justify-end">
                    <button type="button" onClick={() => setCorrigiendo(null)} className="text-xs font-bold text-slate-500 px-3 py-1.5">
                      Cancelar
                    </button>
                    <button
                      type="button"
                      disabled={guardandoVoto}
                      onClick={() => calificar(msg.id, "mal", correccion)}
                      className="text-xs font-bold text-white bg-rose-600 rounded-lg px-3 py-1.5 disabled:opacity-50"
                    >
                      {guardandoVoto ? "Guardando..." : "Guardar 👎"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {messages.some((m) => m?.senderType === "ali" && m.sourceType !== "AUTO" && m.sourceType !== "EVENTO") &&
        !messages.some((m) => m?.senderType === "advisor") && (
          <div className="mx-4 mb-2 px-3 py-2 rounded-xl bg-violet-50 border border-violet-200 text-[12px] text-violet-700">
            Ali (IA) está atendiendo este chat. Si respondes, Ali se desactiva y la conversación queda contigo.
          </div>
        )}

      {error && (
        <div className="mx-4 mb-2 px-3 py-2 rounded-xl bg-red-50 border border-red-100 flex items-start gap-2">
          <AlertCircle size={14} className="text-red-500 mt-0.5 flex-shrink-0" />
          <p className="text-[12px] text-red-700 leading-snug flex-1">{error}</p>
          <button onClick={() => setError(null)} className="text-[10px] font-black text-red-400 uppercase">
            Ok
          </button>
        </div>
      )}

      {!esChatWeb && !ventanaCerrada && (
        <div className="mx-4 mb-2 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-[12px] text-slate-600 leading-snug">
          {horasQueQuedan !== null && horasQueQuedan <= 6
            ? `⏳ Quedan ${horasQueQuedan === 1 ? "menos de 1 hora" : `${horasQueQuedan} horas`} para responderle por ${red}. Después ${red} no deja enviarle mensajes hasta que vuelva a escribir.`
            : `Por ${red} solo se puede responder con texto (fotos y audios funcionan solo en el chat web).`}
        </div>
      )}

      {/* Input Bar */}
      {ventanaCerrada ? (
        /* Pasadas las 24 h Meta rechaza cualquier mensaje: en vez de una
           caja de texto que va a fallar, se dice por qué y qué hacer. */
        <div className="p-4 bg-white border-t border-slate-100 pb-8 flex flex-col gap-3">
          <div className="px-3 py-3 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-2">
            <AlertCircle size={16} className="text-amber-500 mt-0.5 flex-shrink-0" />
            <p className="text-[12px] text-amber-800 leading-snug">
              <b>Ya no se le puede escribir por {red}.</b> {red} solo deja responder hasta 24 horas después del
              último mensaje del cliente, y ya pasaron. Llámalo o escríbele por WhatsApp desde su ficha. Si vuelve a
              escribir por {red}, aquí se habilita de nuevo la respuesta.
            </p>
          </div>
          {conversation.leadId && (
            <button
              type="button"
              onClick={() => router.push(`/dashboard/leads/${conversation.leadId}`)}
              className="w-full h-12 bg-primary text-white rounded-2xl text-sm font-bold shadow-lg shadow-primary/20 active:scale-95 transition-all"
            >
              Abrir ficha del lead
            </button>
          )}
        </div>
      ) : grabando ? (
        /* Barra de grabación: reemplaza la de escritura para que no quede
           ninguna duda de que el micrófono está abierto. */
        <div className="p-4 bg-white border-t border-slate-100 flex gap-3 items-center pb-8">
          <button
            type="button"
            onClick={() => detenerGrabacion(true)}
            aria-label="Descartar grabación"
            className="w-12 h-12 rounded-2xl bg-slate-100 text-slate-500 flex items-center justify-center active:scale-95 transition-all"
          >
            <Trash2 size={20} />
          </button>

          <div className="flex-1 flex items-center gap-3 bg-red-50 border border-red-100 rounded-2xl px-4 h-12">
            <div className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse flex-shrink-0" />
            <span className="text-sm font-bold text-red-700 tabular-nums">{duracion(msGrabados)}</span>
            <span className="text-[10px] font-black text-red-400 uppercase tracking-widest truncate">
              Grabando
            </span>
          </div>

          <button
            type="button"
            onClick={() => detenerGrabacion(false)}
            aria-label="Enviar grabación"
            className="w-12 h-12 bg-primary text-white rounded-2xl flex items-center justify-center shadow-lg shadow-primary/20 active:scale-95 transition-all"
          >
            <Square size={18} fill="currentColor" />
          </button>
        </div>
      ) : (
        <form
          onSubmit={handleSend}
          className="p-4 bg-white border-t border-slate-100 flex gap-2 items-center pb-8"
        >
          {puedeAdjuntar && (
            <>
              <input
                ref={inputArchivo}
                type="file"
                accept="image/*,video/*"
                className="hidden"
                onChange={alElegirArchivo}
              />
              <button
                type="button"
                onClick={() => inputArchivo.current?.click()}
                disabled={sending}
                aria-label="Adjuntar foto o video"
                className="w-12 h-12 rounded-2xl bg-slate-100 text-slate-500 flex items-center justify-center active:scale-95 transition-all disabled:opacity-50 flex-shrink-0"
              >
                <Paperclip size={20} />
              </button>
            </>
          )}

          <div className="flex-1 relative">
            <input
              type="text"
              placeholder={sending ? "Enviando..." : "Escribe tu respuesta..."}
              className="w-full bg-slate-50 border border-slate-200 rounded-2xl px-4 py-3 text-sm focus:bg-white focus:ring-4 focus:ring-primary/5 transition-all outline-none"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
            />
          </div>

          {/* El micrófono se cambia por el avión de papel apenas hay texto
              escrito, igual que en WhatsApp: en un teclado de teléfono no caben
              los dos y la acción esperada es siempre la del texto. */}
          {puedeAdjuntar && !inputText.trim() ? (
            <button
              type="button"
              onClick={empezarAGrabar}
              disabled={sending}
              aria-label="Grabar mensaje de voz"
              className="w-12 h-12 bg-primary text-white rounded-2xl flex items-center justify-center shadow-lg shadow-primary/20 active:scale-95 transition-all disabled:opacity-50 flex-shrink-0"
            >
              {sending ? <Loader2 size={20} className="animate-spin" /> : <Mic size={20} />}
            </button>
          ) : (
            <button
              type="submit"
              disabled={!inputText.trim() || sending}
              className="w-12 h-12 bg-primary text-white rounded-2xl flex items-center justify-center shadow-lg shadow-primary/20 active:scale-95 transition-all disabled:opacity-50 flex-shrink-0"
            >
              {sending ? <Loader2 size={20} className="animate-spin" /> : <Send size={20} />}
            </button>
          )}
        </form>
      )}
    </div>
  );
}
