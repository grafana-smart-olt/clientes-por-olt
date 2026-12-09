import { json, badRequest, requireRole } from "../../../_lib/helpers.js";
import { ROLES_CLIENTES } from "../../../_lib/clientes.js";
import { tablaDe, TABLA_OK } from "../../../_lib/sucursal.js";

// POST /api/clientes/cola/accion   Body: { carga_id, accion: "confirmar" | "omitir_bajas" | "cancelar" }
//   confirmar   : autoriza las bajas que estaban esperando confirmación (se aplican en la siguiente corrida)
//   omitir_bajas: cierra la carga guardando nuevos y actualizados sin eliminar ningún cliente de la base
//   cancelar    : descarta la carga completa (la base de la sucursal queda como estaba, salvo lo ya escrito) y borra los trozos guardados
export async function onRequestPost({ request, env }) {
  const no = await requireRole(env.DB, request, ROLES_CLIENTES);
  if (no) return no;
  const b = await request.json();
  const db = env.DB, id = Number(b.carga_id);
  const q = await db.prepare("SELECT * FROM cola_cargas WHERE carga_id = ?").bind(id).first();
  if (!q) return badRequest("Esa carga no está en la cola.");
  if (b.accion === "confirmar") {
    if (q.estado !== "espera_confirmacion") return badRequest("Esta carga no está esperando confirmación.");
    await db.prepare("UPDATE cola_cargas SET estado = 'pendiente', confirmar = 1, actualizado = datetime('now') WHERE carga_id = ?").bind(id).run();
    return json({ ok: true });
  }
  if (b.accion === "omitir_bajas") {
    if (q.estado !== "espera_confirmacion") return badRequest("Esta carga no está esperando confirmación.");
    const c = await db.prepare("SELECT id, sucursal FROM cargas_base WHERE id = ?").bind(id).first();
    const tabla = c ? await tablaDe(db, c.sucursal) : null;
    const total = tabla && TABLA_OK.test(tabla)
      ? (await db.prepare(`SELECT COUNT(*) AS n FROM ${tabla}`).first()).n
      : (q.total_base || 0);
    await db.batch([
      db.prepare("UPDATE sucursal_tablas SET listo = 1 WHERE sucursal = ?").bind(c.sucursal),
      db.prepare("UPDATE cargas_base SET estado = 'reemplazada' WHERE sucursal = ? AND estado = 'vigente'").bind(c.sucursal),
      db.prepare("UPDATE cargas_base SET estado = 'vigente', nuevas = ?, cambiadas = ?, existentes = ?, bajas = 0, total_acum = ?, activos = ? WHERE id = ?")
        .bind(q.nuevas, q.cambiadas, q.existentes, total, total, id),
      db.prepare("UPDATE cola_cargas SET estado = 'lista', bajas = 0, total_base = ?, actualizado = datetime('now') WHERE carga_id = ?").bind(total, id),
      db.prepare("DELETE FROM cola_grafana WHERE carga_id = ?").bind(id),
    ]);
    return json({ ok: true });
  }
  if (b.accion === "cancelar") {
    if (!["subiendo", "pendiente", "espera_confirmacion"].includes(q.estado)) return badRequest("Esta carga ya terminó.");
    await db.batch([
      db.prepare("UPDATE cola_cargas SET estado = 'cancelada', actualizado = datetime('now') WHERE carga_id = ?").bind(id),
      db.prepare("UPDATE cargas_base SET estado = 'fallida' WHERE id = ? AND estado = 'cargando'").bind(id),
      db.prepare("DELETE FROM cola_grafana WHERE carga_id = ?").bind(id),
    ]);
    return json({ ok: true });
  }
  return badRequest("Acción no válida.");
}
