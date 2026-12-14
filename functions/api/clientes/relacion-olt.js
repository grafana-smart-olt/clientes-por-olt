import { json, badRequest, requireRole } from "../../_lib/helpers.js";
import { ROLES_CLIENTES } from "../../_lib/clientes.js";
import { normSuc, TABLA_OK } from "../../_lib/sucursal.js";
import { mapaEquivalencias, canon } from "../../_lib/olt.js";

const CACHE_OPCIONES = new Request("https://cache.internal/clientes-olt-opciones");

// GET /api/clientes/relacion-olt
// Lista las sucursales detectadas en la aplicación, las relaciones OLT <-> Sucursal y las OLTs detectadas.
export async function onRequestGet({ request, env }) {
  const no = await requireRole(env.DB, request, ROLES_CLIENTES);
  if (no) return no;
  const db = env.DB;
  const eq = await mapaEquivalencias(db);

  const [cargasRes, tablasRes, cliOltSucRes, relRes, oltsCatRes, audOltsRes, onuOltsRes, cliOltsRes] = await Promise.all([
    db.prepare("SELECT sucursal, estado, fecha_base, COALESCE(total_acum, activos, 0) AS total FROM cargas_base ORDER BY id DESC").all(),
    db.prepare("SELECT sucursal, tabla, listo FROM sucursal_tablas").all().catch(() => ({ results: [] })),
    db.prepare("SELECT DISTINCT sucursal FROM clientes_olt WHERE sucursal IS NOT NULL AND TRIM(sucursal) != ''").all().catch(() => ({ results: [] })),
    db.prepare("SELECT olt, sucursal FROM olt_sucursal ORDER BY sucursal, olt").all().catch(() => ({ results: [] })),
    db.prepare("SELECT o.codigo, o.sucursal_grafana, f.nombre AS oficina FROM olts o LEFT JOIN oficinas f ON f.id = o.oficina_id WHERE o.activo = 1 ORDER BY o.codigo").all().catch(() => ({ results: [] })),
    db.prepare("SELECT DISTINCT olt_nombre AS olt FROM auditorias WHERE olt_nombre IS NOT NULL AND TRIM(olt_nombre) != ''").all().catch(() => ({ results: [] })),
    db.prepare("SELECT DISTINCT olt_nombre AS olt FROM auditoria_onus WHERE olt_nombre IS NOT NULL AND TRIM(olt_nombre) != ''").all().catch(() => ({ results: [] })),
    db.prepare("SELECT DISTINCT olt FROM clientes_olt WHERE olt IS NOT NULL AND TRIM(olt) != ''").all().catch(() => ({ results: [] })),
  ]);

  // Mapa de sucursales detectadas por clave normalizada (normSuc)
  const sucursalesMap = new Map();
  const asegurarSucursal = (nombreRaw, prioridad = 0) => {
    const limpio = String(nombreRaw || "").replace(/\s+/g, " ").trim();
    const clave = normSuc(limpio);
    if (!clave) return null;
    if (!sucursalesMap.has(clave)) {
      sucursalesMap.set(clave, {
        clave,
        sucursal: limpio,
        prioridad,
        tiene_base: false,
        clientes: 0,
        fecha_base: null,
        olts: new Set(),
      });
    } else {
      const item = sucursalesMap.get(clave);
      if (prioridad > item.prioridad) {
        item.sucursal = limpio;
        item.prioridad = prioridad;
      }
    }
    return sucursalesMap.get(clave);
  };

  for (const c of cargasRes.results) {
    const s = asegurarSucursal(c.sucursal, c.estado === "vigente" ? 3 : 2);
    if (s && c.estado === "vigente" && !s.tiene_base) {
      s.tiene_base = true;
      s.clientes = Number(c.total || 0);
      s.fecha_base = c.fecha_base || null;
    }
  }
  for (const t of tablasRes.results) {
    const s = asegurarSucursal(t.sucursal, 2);
    if (s && t.listo === 1 && TABLA_OK.test(t.tabla)) s.tiene_base = true;
  }
  for (const c of cliOltSucRes.results) {
    asegurarSucursal(c.sucursal, 1);
  }
  for (const o of oltsCatRes.results) {
    if (o.sucursal_grafana) {
      String(o.sucursal_grafana).split("/").forEach((part) => asegurarSucursal(part, 1));
    }
  }

  // Mapa de OLTs detectadas en la aplicación
  const oltsMap = new Map();
  const asegurarOlt = (codigoRaw, oficina = null) => {
    const codigo = String(codigoRaw || "").trim().toUpperCase();
    if (!codigo) return null;
    if (!oltsMap.has(codigo)) {
      oltsMap.set(codigo, {
        olt: codigo,
        canon: canon(codigo, eq) || codigo,
        oficina: oficina || null,
        sucursales: new Set(),
      });
    } else if (oficina && !oltsMap.get(codigo).oficina) {
      oltsMap.get(codigo).oficina = oficina;
    }
    return oltsMap.get(codigo);
  };

  for (const o of oltsCatRes.results) asegurarOlt(o.codigo, o.oficina);
  for (const a of audOltsRes.results) asegurarOlt(a.olt);
  for (const a of onuOltsRes.results) asegurarOlt(a.olt);
  for (const a of cliOltsRes.results) asegurarOlt(a.olt);

  const relaciones = [];
  for (const r of relRes.results) {
    const olt = String(r.olt || "").trim().toUpperCase();
    const s = asegurarSucursal(r.sucursal, 1);
    if (!olt || !s) continue;
    s.olts.add(olt);
    const o = asegurarOlt(olt);
    if (o) o.sucursales.add(s.sucursal);
    relaciones.push({ olt, sucursal: s.sucursal, sucursal_raw: r.sucursal });
  }

  // Vincular también por canon si la OLT usada en auditoría es equivalente (ej. CRC <-> CRP)
  const sucsPorCanon = new Map();
  for (const o of oltsMap.values()) {
    if (o.sucursales.size) {
      if (!sucsPorCanon.has(o.canon)) sucsPorCanon.set(o.canon, new Set());
      o.sucursales.forEach((s) => sucsPorCanon.get(o.canon).add(s));
    }
  }

  const sucursales = [...sucursalesMap.values()]
    .map((s) => ({
      sucursal: s.sucursal,
      clave: s.clave,
      tiene_base: s.tiene_base,
      clientes: s.clientes,
      fecha_base: s.fecha_base,
      olts: [...s.olts].sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => Number(b.tiene_base) - Number(a.tiene_base) || a.sucursal.localeCompare(b.sucursal));

  const oltsDetectadas = [...oltsMap.values()]
    .map((o) => {
      const sucsEfectivas = o.sucursales.size ? [...o.sucursales] : [...(sucsPorCanon.get(o.canon) || [])];
      return {
        olt: o.olt,
        canon: o.canon,
        oficina: o.oficina,
        sucursales: sucsEfectivas.sort((a, b) => a.localeCompare(b)),
      };
    })
    .sort((a, b) => a.olt.localeCompare(b.olt));

  const oltsSinSucursal = oltsDetectadas.filter((o) => o.sucursales.length === 0);

  return json({
    sucursales,
    relaciones,
    olts_detectadas: oltsDetectadas,
    olts_sin_sucursal: oltsSinSucursal,
  });
}

// POST /api/clientes/relacion-olt
// Body individual: { sucursal, olt }
// Body masivo:     { importar: [{ sucursal, olt }, ...] }
export async function onRequestPost({ request, env }) {
  const no = await requireRole(env.DB, request, ROLES_CLIENTES);
  if (no) return no;
  const db = env.DB;
  const body = await request.json().catch(() => ({}));

  // Nombres vigentes en cargas_base / sucursal_tablas para normalizar al nombre oficial si existe
  const oficiales = new Map();
  const [cargas, tablas] = await Promise.all([
    db.prepare("SELECT DISTINCT sucursal FROM cargas_base").all().catch(() => ({ results: [] })),
    db.prepare("SELECT sucursal FROM sucursal_tablas").all().catch(() => ({ results: [] })),
  ]);
  for (const r of [...tablas.results, ...cargas.results]) {
    const k = normSuc(r.sucursal);
    if (k) oficiales.set(k, r.sucursal);
  }

  const existentes = (await db.prepare("SELECT olt, sucursal FROM olt_sucursal").all().catch(() => ({ results: [] }))).results;
  const clavesExistentes = new Set(existentes.map((r) => `${String(r.olt || "").trim().toUpperCase()}|${normSuc(r.sucursal)}`));

  const entradas = Array.isArray(body.importar) ? body.importar : [{ sucursal: body.sucursal, olt: body.olt }];
  if (!Array.isArray(body.importar)) {
    const olt = String(body.olt || "").trim().toUpperCase();
    const suc = String(body.sucursal || "").replace(/\s+/g, " ").trim();
    if (!suc) return badRequest("Indica la sucursal.");
    if (!olt) return badRequest("Indica el código de la OLT.");
  }

  const stmts = [];
  let agregadas = 0;
  let omitidas = 0;

  for (const it of entradas) {
    const olt = String(it?.olt || "").trim().toUpperCase().slice(0, 80);
    const sucRaw = String(it?.sucursal || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const sucNorm = normSuc(sucRaw);
    if (!olt || !sucNorm) { omitidas++; continue; }

    const key = `${olt}|${sucNorm}`;
    if (clavesExistentes.has(key)) { omitidas++; continue; }
    clavesExistentes.add(key);

    const sucGuardar = oficiales.get(sucNorm) || sucRaw;
    stmts.push(db.prepare("INSERT OR IGNORE INTO olt_sucursal (olt, sucursal) VALUES (?, ?)").bind(olt, sucGuardar));
    agregadas++;
  }

  for (let i = 0; i < stmts.length; i += 90) {
    await db.batch(stmts.slice(i, i + 90));
  }

  try { await caches.default.delete(CACHE_OPCIONES); } catch (e) {}

  if (!Array.isArray(body.importar) && agregadas === 0) {
    return json({ ok: true, duplicada: true, agregadas: 0, omitidas: 1 });
  }
  return json({ ok: true, agregadas, omitidas }, agregadas > 0 ? 201 : 200);
}

// DELETE /api/clientes/relacion-olt
// Body: { sucursal, olt }
export async function onRequestDelete({ request, env }) {
  const no = await requireRole(env.DB, request, ROLES_CLIENTES);
  if (no) return no;
  const db = env.DB;
  const body = await request.json().catch(() => ({}));
  const olt = String(body.olt || "").trim().toUpperCase();
  const sucNorm = normSuc(body.sucursal);
  if (!olt || !sucNorm) return badRequest("Indica la OLT y la sucursal a eliminar.");

  const filas = (await db.prepare("SELECT olt, sucursal FROM olt_sucursal").all()).results;
  const aBorrar = filas.filter((f) => String(f.olt || "").trim().toUpperCase() === olt && normSuc(f.sucursal) === sucNorm);

  if (aBorrar.length) {
    const stmts = aBorrar.map((f) => db.prepare("DELETE FROM olt_sucursal WHERE olt = ? AND sucursal = ?").bind(f.olt, f.sucursal));
    await db.batch(stmts);
  }

  try { await caches.default.delete(CACHE_OPCIONES); } catch (e) {}
  return json({ ok: true, eliminadas: aBorrar.length });
}