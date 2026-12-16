import { json, requireRole } from "../../_lib/helpers.js";
import { ROLES_CLIENTES } from "../../_lib/clientes.js";
import { asegurarColumnaTicket } from "../../_lib/schema-ticket.js";

// GET /api/clientes/auditorias -> últimas auditorías cargadas (sin leer auditoria_onus)
export async function onRequestGet({ request, env }) {
  const no = await requireRole(env.DB, request, ROLES_CLIENTES);
  if (no) return no;
  await asegurarColumnaTicket(env.DB);
  const { results } = await env.DB.prepare(
    `SELECT id, archivo, olt_nombre, tarjeta, puerto, estado_filtro, fecha_auditoria_local, usuario, fecha_subida, total_onus, ticket
       FROM auditorias
      WHERE total_onus > 0
      ORDER BY id DESC LIMIT 30`
  ).all();
  return json({ auditorias: results });
}