"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { AlertTriangle, CalendarClock, CalendarX2, Check, ChevronRight, MapPin, RefreshCw, X } from "lucide-react";
import { MOTIVOS_CANCELAR, MOTIVOS_REPROGRAMAR } from "@/lib/motivosVisita";

/**
 * Tarjeta "Visita agendada" de la ficha y la hoja para reprogramarla o
 * cancelarla (15-12-2026). La agenda viene del Google Calendar del equipo,
 * el mismo que usan Ali y la web: verde = libre, gris = ocupado.
 */

const TZ = "America/Santiago";
const DIAS_POR_PAGINA = 14;

type Estado = "libre" | "ocupado" | "pasado" | "actual";
type Dia = { fecha: string; cerrado: boolean; bloques: { hora: string; estado: Estado }[] };

type Props = {
  lead: { id: string; visitDate?: string | null; visitProject?: string | null };
  puedeEditar: boolean;
  abrirAlInicio?: boolean;
  onCambio: (cambios: Record<string, any>) => void;
};

/** "2026-12-18" → partes del día sin que la zona del celular lo corra. */
function partesDia(fecha: string) {
  const d = new Date(`${fecha}T12:00:00Z`);
  const f = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString("es-CL", { timeZone: "UTC", ...o });
  return { semana: f({ weekday: "short" }).replace(".", ""), dia: f({ day: "numeric" }), mes: f({ month: "short" }).replace(".", ""), largo: f({ weekday: "long", day: "numeric", month: "long" }) };
}

const hoyChile = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const diaChile = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ });
const horaChile = (d: Date) => d.toLocaleTimeString("es-CL", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function sumarDias(fecha: string, n: number) {
  const d = new Date(`${fecha}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function textoCorto(d: Date) {
  const p = partesDia(diaChile(d));
  return `${capital(p.semana)} ${p.dia} ${p.mes}, ${horaChile(d)}`;
}

function relativo(d: Date) {
  const hoy = hoyChile();
  const dia = diaChile(d);
  if (dia === hoy) return "Hoy";
  if (dia === sumarDias(hoy, 1)) return "Mañana";
  const dias = Math.round((new Date(`${dia}T12:00:00Z`).getTime() - new Date(`${hoy}T12:00:00Z`).getTime()) / 864e5);
  return dias > 0 ? `En ${dias} días` : dias === -1 ? "Ayer" : `Hace ${-dias} días`;
}

export default function VisitaAgendada({ lead, puedeEditar, abrirAlInicio, onCambio }: Props) {
  const [hoja, setHoja] = useState<"reprogramar" | "cancelar" | null>(null);
  const abierta = useRef(false);

  useEffect(() => {
    if (abrirAlInicio && puedeEditar && lead.visitDate && !abierta.current) {
      abierta.current = true;
      setHoja("reprogramar");
    }
  }, [abrirAlInicio, puedeEditar, lead.visitDate]);

  if (!lead.visitDate) return null;
  const visita = new Date(lead.visitDate);
  const pasada = visita.getTime() < Date.now();
  const p = partesDia(diaChile(visita));

  return (
    <div className="px-4 mb-6">
      <div className={clsx("rounded-2xl border shadow-sm overflow-hidden", pasada ? "bg-slate-50 border-slate-200" : "bg-white border-primary/15")}>
        <div className="p-4 flex gap-4 items-center">
          <div className={clsx("w-14 h-16 rounded-xl flex flex-col items-center justify-center flex-shrink-0", pasada ? "bg-slate-200 text-slate-500" : "bg-primary text-white")}>
            <span className="text-[10px] font-black uppercase tracking-widest leading-none">{p.mes}</span>
            <span className="text-2xl font-black leading-none mt-1">{p.dia}</span>
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">{pasada ? "Visita pasada" : "Visita agendada"}</p>
              <span className={clsx("text-[10px] font-bold px-2 py-0.5 rounded-full", pasada ? "bg-slate-200 text-slate-500" : "bg-emerald-50 text-emerald-700")}>{relativo(visita)}</span>
            </div>
            <p className="text-slate-900 text-base font-bold leading-tight mt-1">{capital(p.largo)}</p>
            <p className="text-slate-500 text-sm mt-0.5 flex items-center gap-1 truncate">
              <CalendarClock size={14} /> {horaChile(visita)} hrs
              {lead.visitProject && (<><span className="mx-1">·</span><MapPin size={14} /> {lead.visitProject}</>)}
            </p>
          </div>
        </div>

        {puedeEditar ? (
          <div className="grid grid-cols-[1fr_auto] gap-2 px-4 pb-4">
            <button
              onClick={() => setHoja("reprogramar")}
              className="bg-primary text-white py-3 rounded-xl font-black text-xs uppercase tracking-widest shadow-lg shadow-primary/20 active:scale-[0.98] transition-all flex items-center justify-center gap-2"
            >
              <RefreshCw size={16} /> Reprogramar
            </button>
            {!pasada && (
              <button
                onClick={() => setHoja("cancelar")}
                className="px-4 py-3 rounded-xl font-black text-xs uppercase tracking-widest border border-red-200 text-red-600 bg-white active:scale-[0.98] transition-all flex items-center gap-2"
              >
                <CalendarX2 size={16} /> Cancelar
              </button>
            )}
          </div>
        ) : (
          <p className="px-4 pb-4 text-[11px] text-slate-400">Solo el asesor del lead o un administrador puede cambiar esta visita.</p>
        )}
      </div>

      {hoja === "reprogramar" && (
        <HojaReprogramar lead={lead} visita={visita} onCerrar={() => setHoja(null)} onCambio={onCambio} />
      )}
      {hoja === "cancelar" && (
        <HojaCancelar lead={lead} visita={visita} onCerrar={() => setHoja(null)} onCambio={onCambio} />
      )}
    </div>
  );
}

function Hoja({ titulo, subtitulo, onCerrar, children, pie }: { titulo: string; subtitulo: string; onCerrar: () => void; children: React.ReactNode; pie?: React.ReactNode }) {
  // Sin scroll del fondo mientras la hoja está abierta.
  useEffect(() => {
    const antes = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = antes; };
  }, []);
  return (
    // Encima de la barra de abajo (BottomNav usa zIndex 99991).
    <div className="fixed inset-0 flex items-end justify-center bg-black/50 animate-in fade-in duration-200" style={{ zIndex: 100000 }} onClick={onCerrar}>
      <div
        className="w-full max-w-lg bg-white rounded-t-3xl shadow-2xl max-h-[92vh] flex flex-col animate-in slide-in-from-bottom duration-300"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="pt-3 flex justify-center"><div className="w-10 h-1.5 rounded-full bg-slate-200" /></div>
        <div className="flex items-start justify-between px-5 pt-3 pb-3 border-b border-slate-100">
          <div>
            <h3 className="text-slate-900 text-lg font-black uppercase tracking-tight">{titulo}</h3>
            <p className="text-slate-500 text-xs mt-0.5">{subtitulo}</p>
          </div>
          <button onClick={onCerrar} className="p-2 -mr-2 rounded-full text-slate-400 hover:bg-slate-100" aria-label="Cerrar"><X size={22} /></button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {pie && <div className="border-t border-slate-100 px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))]">{pie}</div>}
      </div>
    </div>
  );
}

function Motivos({ lista, motivo, setMotivo, detalle, setDetalle }: { lista: string[]; motivo: string; setMotivo: (m: string) => void; detalle: string; setDetalle: (d: string) => void }) {
  return (
    <div>
      <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-2">Motivo</p>
      <div className="flex flex-wrap gap-2">
        {lista.map((m) => (
          <button
            key={m}
            onClick={() => setMotivo(m)}
            className={clsx(
              "px-3 py-2 rounded-full text-xs font-bold border transition-all active:scale-95",
              motivo === m ? "bg-primary text-white border-primary" : "bg-white text-slate-600 border-slate-200"
            )}
          >
            {m}
          </button>
        ))}
      </div>
      {motivo === "Otro" && (
        <textarea
          value={detalle}
          onChange={(e) => setDetalle(e.target.value)}
          maxLength={300}
          autoFocus
          placeholder="Escribe el motivo…"
          className="mt-3 w-full h-20 p-3 border border-slate-200 rounded-xl text-sm focus:border-primary outline-none"
        />
      )}
    </div>
  );
}

function Resultado({ ok, titulo, lineas, onListo }: { ok: boolean; titulo: string; lineas: string[]; onListo: () => void }) {
  return (
    <div className="flex flex-col items-center text-center py-6">
      <div className={clsx("w-16 h-16 rounded-full flex items-center justify-center mb-4", ok ? "bg-emerald-100 text-emerald-600" : "bg-amber-100 text-amber-600")}>
        {ok ? <Check size={32} /> : <AlertTriangle size={32} />}
      </div>
      <p className="text-slate-900 text-lg font-black">{titulo}</p>
      {lineas.map((l) => <p key={l} className="text-slate-500 text-sm mt-2">{l}</p>)}
      <button onClick={onListo} className="mt-6 w-full bg-primary text-white py-4 rounded-2xl font-black text-sm uppercase tracking-widest">Listo</button>
    </div>
  );
}

function avisoCanales(canales: string[], verbo: string) {
  return canales.length ? `Le avisamos al cliente por ${canales.join(" y ")}.` : `No pudimos avisarle al cliente (sin correo ni chat abierto). Llámalo para ${verbo}.`;
}

function HojaReprogramar({ lead, visita, onCerrar, onCambio }: { lead: Props["lead"]; visita: Date; onCerrar: () => void; onCambio: Props["onCambio"] }) {
  const [dias, setDias] = useState<Dia[]>([]);
  const [live, setLive] = useState(true);
  const [cargando, setCargando] = useState(true);
  const [errorAgenda, setErrorAgenda] = useState<string | null>(null);
  const [dia, setDia] = useState<string | null>(null);
  const [hora, setHora] = useState<string | null>(null);
  const [motivo, setMotivo] = useState("");
  const [detalle, setDetalle] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hecho, setHecho] = useState<{ canales: string[]; calendario: boolean; fecha: Date; asesorVisita?: string | null } | null>(null);
  // La visita la tiene otro asesor: el dueño del lead la puede tomar (viene del servidor).
  const [asesores, setAsesores] = useState<{ dueno: string; actual: string } | null>(null);
  const [tomar, setTomar] = useState(true);
  const pedido = useRef(0);
  const tira = useRef<HTMLDivElement>(null);

  const cargar = useCallback(async (desde: string, agregar: boolean, conTomar: boolean) => {
    // Si cambia de asesor mientras carga, solo vale la última respuesta.
    const n = ++pedido.current;
    setCargando(true);
    setErrorAgenda(null);
    try {
      const res = await fetch(`/api/leads/${lead.id}/visita-agenda?desde=${desde}&dias=${DIAS_POR_PAGINA}${conTomar ? "&tomar=1" : ""}`, { cache: "no-store" });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || "No se pudo leer la agenda");
      if (n !== pedido.current) return [];
      setLive(d.liveCalendar !== false);
      setAsesores(d.asesores || null);
      setDias((antes) => (agregar ? [...antes, ...d.dias] : d.dias));
      return d.dias as Dia[];
    } catch (e: any) {
      if (n === pedido.current) setErrorAgenda(e.message || "No se pudo leer la agenda");
      return [];
    } finally {
      if (n === pedido.current) setCargando(false);
    }
  }, [lead.id]);

  useEffect(() => {
    cargar(hoyChile(), false, tomar).then((lista) => {
      // Parte en el día de la visita actual si sigue teniendo horas libres; si no, en el primero que tenga.
      const actual = diaChile(visita);
      const conLibres = (d: Dia) => d.bloques.some((b) => b.estado === "libre");
      const elegido = lista.find((d) => d.fecha === actual && conLibres(d)) || lista.find(conLibres);
      if (elegido) setDia(elegido.fecha);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!dia || !tira.current) return;
    tira.current.querySelector(`[data-dia="${dia}"]`)?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
  }, [dia]);

  const diaActual = useMemo(() => dias.find((d) => d.fecha === dia) || null, [dias, dia]);
  const visibles = diaActual?.bloques.filter((b) => b.estado !== "pasado") || [];
  const listo = Boolean(dia && hora && motivo && (motivo !== "Otro" || detalle.trim()));

  const elegirAsesor = (dueno: boolean) => {
    if (dueno === tomar) return;
    setTomar(dueno);
    setHora(null);
    setError(null);
    setDias([]);
    cargar(hoyChile(), false, dueno);
  };

  const confirmar = async () => {
    if (!listo || enviando) return;
    setEnviando(true);
    setError(null);
    try {
      const res = await fetch(`/api/leads/${lead.id}/visita-agenda`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accion: "reprogramar", fecha: dia, hora, motivo, detalle, tomar: Boolean(asesores) && tomar }),
      });
      const d = await res.json();
      if (!res.ok) {
        setError(d.error || "No se pudo reprogramar");
        if (res.status === 409) {
          // Alguien tomó la hora: se recarga la agenda para que la vea ocupada.
          setHora(null);
          cargar(hoyChile(), false, tomar);
        }
        return;
      }
      const fecha = new Date(d.visitDate);
      onCambio({ visitDate: d.visitDate, status: "VISITA", visited: true, notas: d.notas });
      setHecho({ canales: d.canales || [], calendario: d.calendario !== false, fecha, asesorVisita: d.asesorVisita });
    } catch {
      setError("Sin conexión. Revisa tu internet e intenta de nuevo.");
    } finally {
      setEnviando(false);
    }
  };

  if (hecho) {
    return (
      <Hoja titulo="Reprogramar visita" subtitulo={lead.visitProject || ""} onCerrar={onCerrar}>
        <Resultado
          ok={hecho.canales.length > 0 && hecho.calendario}
          titulo="Visita reprogramada"
          lineas={[
            `Nueva fecha: ${textoCorto(hecho.fecha)} hrs`,
            ...(asesores && hecho.asesorVisita ? [`La visita la hace ${hecho.asesorVisita}.`] : []),
            avisoCanales(hecho.canales, "confirmarle la nueva hora"),
            ...(hecho.calendario ? [] : ["No se pudo actualizar el Google Calendar: revísalo a mano."]),
          ]}
          onListo={onCerrar}
        />
      </Hoja>
    );
  }

  const nuevo = dia && hora ? (() => { const p = partesDia(dia); return `${capital(p.semana)} ${p.dia} ${p.mes}, ${hora}`; })() : null;

  return (
    <Hoja
      titulo="Reprogramar visita"
      subtitulo={`Actual: ${textoCorto(visita)} hrs${lead.visitProject ? ` · ${lead.visitProject}` : ""}`}
      onCerrar={onCerrar}
      pie={
        <div>
          {error && <p className="mb-3 text-sm text-red-600 bg-red-50 border border-red-100 rounded-xl p-3">{error}</p>}
          <div className="flex items-center gap-2 text-xs text-slate-500 mb-3 min-h-[1rem]">
            {nuevo ? (<><span className="line-through">{textoCorto(visita)}</span><ChevronRight size={14} /><span className="font-black text-slate-900">{nuevo}</span></>) : "Elige un día y una hora libre"}
          </div>
          <button
            onClick={confirmar}
            disabled={!listo || enviando}
            className="w-full bg-primary text-white py-4 rounded-2xl font-black text-sm uppercase tracking-widest shadow-xl shadow-primary/20 active:scale-[0.98] transition-all disabled:opacity-40 flex items-center justify-center gap-2"
          >
            {enviando ? <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Check size={18} />}
            {enviando ? "Reprogramando…" : "Confirmar cambio"}
          </button>
        </div>
      }
    >
      {!live && (
        <p className="mb-4 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3 flex gap-2">
          <AlertTriangle size={16} className="flex-shrink-0" /> No pudimos leer el Google Calendar: las horas no muestran lo que ya está ocupado. Confirma con el equipo antes de elegir.
        </p>
      )}

      {asesores && (
        <div className="mb-5">
          <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-2">¿Quién hace la visita?</p>
          <div className="grid grid-cols-2 gap-2">
            {[{ dueno: true, nombre: asesores.dueno, detalle: "Asesor del lead" }, { dueno: false, nombre: asesores.actual, detalle: "La tiene ahora" }].map((o) => (
              <button
                key={o.detalle}
                onClick={() => elegirAsesor(o.dueno)}
                disabled={enviando}
                aria-pressed={tomar === o.dueno}
                className={clsx(
                  "rounded-xl border py-3 px-3 text-left transition-all active:scale-[0.98]",
                  tomar === o.dueno ? "bg-primary border-primary text-white" : "bg-white border-slate-200 text-slate-700"
                )}
              >
                <span className="block text-sm font-black">{o.nombre}</span>
                <span className={clsx("block text-[10px] mt-0.5", tomar === o.dueno ? "text-white/80" : "text-slate-400")}>{o.detalle}</span>
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-slate-400">Las horas libres son las de {tomar ? asesores.dueno : asesores.actual}.</p>
        </div>
      )}

      <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-2">Día</p>
      <div ref={tira} className="flex gap-2 overflow-x-auto pb-2 -mx-5 px-5 snap-x">
        {dias.map((d) => {
          const p = partesDia(d.fecha);
          const libres = d.bloques.filter((b) => b.estado === "libre").length;
          const activo = d.fecha === dia;
          return (
            <button
              key={d.fecha}
              data-dia={d.fecha}
              onClick={() => { setDia(d.fecha); setHora(null); setError(null); }}
              className={clsx(
                "snap-start flex-shrink-0 w-[4.25rem] rounded-2xl border py-2 flex flex-col items-center transition-all active:scale-95",
                activo ? "bg-primary border-primary text-white shadow-lg shadow-primary/20" : libres ? "bg-white border-slate-200 text-slate-900" : "bg-slate-50 border-slate-100 text-slate-400"
              )}
            >
              <span className="text-[10px] font-bold uppercase">{p.semana}</span>
              <span className="text-xl font-black leading-tight">{p.dia}</span>
              <span className="text-[10px] uppercase">{p.mes}</span>
              <span className={clsx("mt-1 text-[9px] font-black px-1.5 py-0.5 rounded-full", activo ? "bg-white/20" : d.cerrado || !libres ? "bg-slate-200 text-slate-500" : "bg-emerald-50 text-emerald-700")}>
                {d.cerrado ? "Cerrado" : libres ? `${libres} libre${libres === 1 ? "" : "s"}` : d.bloques.every((b) => b.estado === "pasado") ? "Sin horas" : "Lleno"}
              </span>
            </button>
          );
        })}
        {dias.length > 0 && dias.length < 42 && (
          <button
            onClick={() => cargar(sumarDias(dias[dias.length - 1].fecha, 1), true, tomar)}
            disabled={cargando}
            className="flex-shrink-0 w-[4.25rem] rounded-2xl border border-dashed border-slate-300 text-slate-500 text-[10px] font-black uppercase flex items-center justify-center text-center px-1"
          >
            Más días
          </button>
        )}
      </div>

      <div className="mt-4">
        <div className="flex items-center justify-between mb-2">
          <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">Hora</p>
          <div className="flex items-center gap-3 text-[10px] text-slate-500">
            <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />Libre</span>
            <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-full bg-slate-300" />Ocupado</span>
            <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-full bg-[#D4AF37]" />Actual</span>
          </div>
        </div>

        {cargando && dias.length === 0 ? (
          <div className="grid grid-cols-3 gap-2">{Array.from({ length: 9 }).map((_, i) => <div key={i} className="h-12 rounded-xl bg-slate-100 animate-pulse" />)}</div>
        ) : errorAgenda ? (
          <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-xl p-3">
            {errorAgenda}
            <button onClick={() => cargar(hoyChile(), false, tomar)} className="block mt-2 font-black text-xs uppercase underline">Reintentar</button>
          </div>
        ) : !diaActual ? (
          <p className="text-sm text-slate-400 py-4 text-center">Elige un día.</p>
        ) : diaActual.cerrado ? (
          <p className="text-sm text-slate-500 py-4 text-center">Ese día no hay visitas al terreno.</p>
        ) : visibles.length === 0 ? (
          <p className="text-sm text-slate-500 py-4 text-center">A este día ya no le quedan horas. Elige otro.</p>
        ) : (
          <div className="grid grid-cols-3 gap-2">
            {visibles.map((b) => {
              const elegida = hora === b.hora;
              const libre = b.estado === "libre";
              return (
                <button
                  key={b.hora}
                  disabled={!libre}
                  onClick={() => { setHora(b.hora); setError(null); }}
                  className={clsx(
                    "h-12 rounded-xl border text-sm font-black transition-all flex flex-col items-center justify-center leading-none",
                    elegida && "bg-emerald-600 border-emerald-600 text-white shadow-lg shadow-emerald-600/20 scale-[1.03]",
                    !elegida && libre && "bg-emerald-50 border-emerald-200 text-emerald-800 active:scale-95",
                    b.estado === "ocupado" && "bg-slate-100 border-slate-100 text-slate-400",
                    b.estado === "actual" && "bg-[#D4AF37]/10 border-[#D4AF37] text-[#9c7d1d]"
                  )}
                >
                  <span className={clsx(b.estado === "ocupado" && "line-through")}>{b.hora}</span>
                  {!libre && <span className="text-[9px] font-bold mt-1 uppercase">{b.estado === "actual" ? "Actual" : "Ocupado"}</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="mt-6">
        <Motivos lista={MOTIVOS_REPROGRAMAR} motivo={motivo} setMotivo={setMotivo} detalle={detalle} setDetalle={setDetalle} />
      </div>
      <p className="mt-4 text-[11px] text-slate-400 leading-snug">
        Al confirmar se mueve la visita en el Google Calendar del equipo y le avisamos al cliente la nueva fecha por correo (y por chat si escribió en las últimas 23 h).
      </p>
    </Hoja>
  );
}

function HojaCancelar({ lead, visita, onCerrar, onCambio }: { lead: Props["lead"]; visita: Date; onCerrar: () => void; onCambio: Props["onCambio"] }) {
  const [motivo, setMotivo] = useState("");
  const [detalle, setDetalle] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hecho, setHecho] = useState<{ canales: string[]; calendario: boolean; status?: string } | null>(null);
  const listo = Boolean(motivo && (motivo !== "Otro" || detalle.trim()));

  const cancelar = async () => {
    if (!listo || enviando) return;
    setEnviando(true);
    setError(null);
    try {
      const res = await fetch(`/api/leads/${lead.id}/visita-agenda`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accion: "cancelar", motivo, detalle }),
      });
      const d = await res.json();
      if (!res.ok) { setError(d.error || "No se pudo cancelar"); return; }
      setHecho({ canales: d.canales || [], calendario: d.calendario !== false, status: d.status });
    } catch {
      setError("Sin conexión. Revisa tu internet e intenta de nuevo.");
    } finally {
      setEnviando(false);
    }
  };

  const cerrar = () => {
    // La tarjeta desaparece recién al cerrar, para que el asesor alcance a leer el resultado.
    if (hecho) onCambio({ visitDate: null, visited: false, ...(hecho.status ? { status: hecho.status } : {}) });
    onCerrar();
  };

  if (hecho) {
    return (
      <Hoja titulo="Cancelar visita" subtitulo={lead.visitProject || ""} onCerrar={cerrar}>
        <Resultado
          ok={hecho.canales.length > 0}
          titulo="Visita cancelada"
          lineas={[
            "La hora quedó libre en la agenda del equipo.",
            avisoCanales(hecho.canales, "contarle"),
            ...(hecho.calendario ? [] : ["Revisa que la hora haya quedado libre en el Google Calendar."]),
          ]}
          onListo={cerrar}
        />
      </Hoja>
    );
  }

  return (
    <Hoja
      titulo="Cancelar visita"
      subtitulo={`${textoCorto(visita)} hrs${lead.visitProject ? ` · ${lead.visitProject}` : ""}`}
      onCerrar={onCerrar}
      pie={
        <div>
          {error && <p className="mb-3 text-sm text-red-600 bg-red-50 border border-red-100 rounded-xl p-3">{error}</p>}
          <button
            onClick={cancelar}
            disabled={!listo || enviando}
            className="w-full bg-red-600 text-white py-4 rounded-2xl font-black text-sm uppercase tracking-widest shadow-xl shadow-red-600/20 active:scale-[0.98] transition-all disabled:opacity-40 flex items-center justify-center gap-2"
          >
            {enviando ? <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <CalendarX2 size={18} />}
            {enviando ? "Cancelando…" : "Sí, cancelar visita"}
          </button>
        </div>
      }
    >
      <p className="text-sm text-slate-600 mb-5">
        Se libera la hora en la agenda del equipo, le avisamos al cliente y el lead vuelve a <b>Contactado</b>. Si el cliente quiere otro día, mejor usa <b>Reprogramar</b>.
      </p>
      <Motivos lista={MOTIVOS_CANCELAR} motivo={motivo} setMotivo={setMotivo} detalle={detalle} setDetalle={setDetalle} />
    </Hoja>
  );
}
