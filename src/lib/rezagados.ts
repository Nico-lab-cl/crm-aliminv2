/**
 * Mensajes que el cliente mandó mientras Ali todavía enviaba su respuesta.
 *
 * Leandro Muñoz (Instagram, 29-12-2026): escribió "HolA", Ali empezó a mandar
 * tres mensajes seguidos y entre el primero y el segundo él preguntó "¿Están
 * reglamentados los terrenos??". Como el último mensaje del chat quedó siendo
 * de Ali, la pregunta se dio por respondida y nadie la contestó.
 *
 * Ahora se recuerda hasta qué mensaje del cliente llegó la última respuesta
 * de Ali; lo posterior sigue pendiente aunque después haya mensajes de ella.
 */

interface MensajeConHora {
  text: string;
  senderType: string;
  createdAt: Date;
}

/** Llega pegada a otros mensajes (el anuncio que abrió el chat): sola no es una pregunta. */
const PUBLICACION = "[Publicación compartida]";

/**
 * La conversación con lo pendiente al final, como si el cliente lo hubiera
 * escrito después de los mensajes de Ali: así Ali le responde a eso y no cree
 * que ya lo contestó. Null si no quedó nada pendiente, o si después escribió
 * un asesor (esa persona ya está atendiendo).
 */
export function conRezagadosAlFinal<T extends MensajeConHora>(conversacion: T[], respondidoHasta: Date | undefined): T[] | null {
  if (!respondidoHasta) return null;
  const pendientes = conversacion.filter((m) => m.senderType === "meta" && m.createdAt.getTime() > respondidoHasta.getTime());
  const preguntas = pendientes.filter((m) => m.text !== PUBLICACION);
  if (!preguntas.length) return null;
  const primera = preguntas[0].createdAt.getTime();
  if (conversacion.some((m) => m.senderType === "advisor" && m.createdAt.getTime() >= primera)) return null;
  // La publicación va antes: el último mensaje tiene que ser lo que hay que responder.
  const compartidas = pendientes.filter((m) => m.text === PUBLICACION);
  return [...conversacion.filter((m) => !pendientes.includes(m)), ...compartidas, ...preguntas];
}
