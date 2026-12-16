import { json, badRequest, requireRole } from "../../../_lib/helpers.js";
import { ROLES_CLIENTES } from "../../../_lib/clientes.js";

// POST /api/clientes/auditoria/finalizar   Body: { auditoria_id, esperadas }
export async function onRequestPost({ request, env }) {
  const no = await requireRole(env.DB, request, ROLES_CLIENTES);
  if (no) return no;
  const { auditoria_id, esperadas } = await request.json();
  const aud = await env.DB.prepare("SELECT * FROM auditorias WHERE id = ?").bind(Number(auditoria_id)).first();
  if (!aud) return badRequest("La auditoría no existe.");
  const n = Number(esperadas);
  if (!Number.isInteger(n) || n < 1) return badRequest("Cantidad de ONUs inválida.");

  await env.DB.prepare("UPDATE auditorias SET total_onus = ? WHERE id = ?").bind(n, aud.id).run();
  try { await caches.default.delete(new Request("https://cache.internal/clientes-olt-opciones")); } catch (e) {}

  return json({
    ok: true,
    auditoria: { id: aud.id, olt: aud.olt_nombre, tarjeta: aud.tarjeta, puerto: aud.puerto, fecha_local: aud.fecha_auditoria_local },
  });
}