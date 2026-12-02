/**
 * Carpetas de Google Drive con la guía y las fotos de cada proyecto
 * (Nicolás, 01-12-2026: "que el usuario no solo tenga las guías sino también
 * las imágenes del proyecto"). Están en el Drive de bienesraices@, carpeta
 * "Alimin | Guías y fotos de los proyectos", con acceso "cualquier persona con
 * el vínculo: lector". Cada carpeta de proyecto tiene la guía en PDF y la
 * subcarpeta "<Proyecto> | Fotos".
 *
 * Cuando Ali manda la guía de un proyecto (enviar_documento con
 * brochure_lomas_del_mar o brochure_arena_y_sol), en Instagram, Facebook y
 * correo el botón lleva a esta carpeta en vez del PDF suelto. Al cliente
 * siempre se le dice "guía", nunca "brochure".
 */

interface Carpeta {
  proyecto: string;
  url: string;
  /** La guía en aliminspa.cl: la que va en los correos (ver documentoParaCorreo). */
  guiaWeb: string;
}

const CARPETAS: Record<string, Carpeta> = {
  brochure_lomas_del_mar: {
    proyecto: "Lomas del Mar",
    url: "https://drive.google.com/drive/folders/1RZ2Xx41P4nZnuucEoRM7mpxk_zwBSD4j",
    guiaWeb: "https://aliminspa.cl/brochure/lomas-del-mar",
  },
  brochure_arena_y_sol: {
    proyecto: "Arena y Sol",
    url: "https://drive.google.com/drive/folders/1W6yfraIK0q8E5iYlTBdJOOqFJUkIElaq",
    guiaWeb: "https://aliminspa.cl/brochure/arena-y-sol",
  },
};

/**
 * En los correos la guía va a su página en aliminspa.cl, no al Drive
 * (02-12-2026): un enlace a una carpeta de Drive desde un remitente nuevo es
 * una señal de phishing para Gmail y el primer correo cayó en spam. El Drive
 * con fotos queda para Instagram y Facebook.
 */
export function documentoParaCorreo<T extends { nombre: string; url: string }>(d: T): T {
  const c = carpetaDeGuia(d.url);
  return c ? { ...d, nombre: `Ver la guía de ${c.proyecto}`, url: c.guiaWeb } : d;
}

/** Carpeta de Drive si la URL es la guía de un proyecto (/documentos/brochure_…); si no, null. */
export function carpetaDeGuia(url: string): Carpeta | null {
  const id = url.match(/\/documentos\/(brochure_[a-z_]+)/)?.[1];
  return id ? CARPETAS[id] ?? null : null;
}

/** El documento tal como se le muestra al cliente: la guía pasa a ser la carpeta con guía y fotos. */
export function documentoParaCliente<T extends { nombre: string; url: string }>(d: T): T {
  const c = carpetaDeGuia(d.url);
  return c ? { ...d, nombre: `Guía y fotos de ${c.proyecto}`, url: c.url } : d;
}
