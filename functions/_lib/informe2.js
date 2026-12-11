// Informe 2: reporte general de clientes por Oficina → OLT → clientes.
// "Clientes conocidos de una OLT" = toda ONU que apareció en un archivo de SmartOLT (en cualquier estado) y cruzó con Grafana: tabla clientes_olt.
// Grafana no trae la OLT/tarjeta/puerto: esa ubicación solo la da SmartOLT, por eso el reporte crece con cada archivo de SmartOLT que se sube.
import { mapaEquivalencias, canon, numDe, variantes } from "./olt.js";
import { TABLA_OK } from "./sucursal.js";

const MAX_CLIENTES = 20000;
const trozos = (a, n) => { const r = []; for (let i = 0; i < a.length; i += n) r.push(a.slice(i, i + n)); return r; };
function filtroTicketSQL(tickets) {
  const lista = Array.isArray(tickets) ? tickets.filter(Boolean) : [];
  if (!lista.length) return { sql: "", params: [] };
  const sin = lista.includes("__SIN_TICKET__");
  const nums = lista.filter((t) => t !== "__SIN_TICKET__");
  if (sin && nums.length) {
    return { sql: "(ticket IS NULL OR ticket = '' OR ticket IN (SELECT value FROM json_each(?)))", params: [JSON.stringify(nums)] };
  }
  if (sin) return { sql: "(ticket IS NULL OR ticket = '')", params: [] };
  return { sql: "ticket IN (SELECT value FROM json_each(?))", params: [JSON.stringify(nums)] };
}
// Catálogo de OLTs con su oficina, indexado por código canónico (CRC y CRP son la misma OLT)
async function catalogo(db) {
  const eq = await mapaEquivalencias(db);
  const filas = (await db.prepare(
    `SELECT o.codigo, o.oficina_id, f.nombre AS oficina FROM olts o LEFT JOIN oficinas f ON f.id = o.oficina_id WHERE o.activo = 1`).all()).results;
  const porCanon = new Map();
  for (const r of filas) { const c = canon(r.codigo, eq); if (c && !porCanon.has(c)) porCanon.set(c, { codigo: r.codigo, canon: c, oficina_id: r.oficina_id, oficina: r.oficina || null }); }
  return { eq, porCanon };
}
const claveOlt = (nombre, cat) => { const c = canon(nombre, cat.eq); return c || String(nombre || "").trim().toUpperCase(); };
const infoOlt = (nombre, cat) => cat.porCanon.get(claveOlt(nombre, cat)) || { codigo: String(nombre || "").trim().toUpperCase(), canon: claveOlt(nombre, cat), oficina_id: null, oficina: null };

// Clientes conocidos por OLT (nombre tal como viene de SmartOLT) -> cantidad.
async function conteoPorOlt(db, tickets = []) {
  const ft = filtroTicketSQL(tickets);
  if (!ft.sql) return (await db.prepare("SELECT olt, n FROM olt_conteo WHERE n > 0").all()).results;
  return (await db.prepare(`SELECT olt, COUNT(*) AS n FROM clientes_olt WHERE ${ft.sql} GROUP BY olt`).bind(...ft.params).all()).results;
}

export async function nivelOficinas(db, tickets = []) {
  const cat = await catalogo(db);
  const porOficina = new Map();   // id|"sin" -> { id, nombre, olts:Set, clientes }
  const tomar = (id, nombre) => { const k = id ?? "sin"; if (!porOficina.has(k)) porOficina.set(k, { oficina_id: k, oficina: nombre || "Sin oficina asignada", olts: new Set(), olts_con_clientes: new Set(), clientes: 0 }); return porOficina.get(k); };
  for (const o of cat.porCanon.values()) { if (o.oficina_id) tomar(o.oficina_id, o.oficina).olts.add(o.canon); }
  for (const r of await conteoPorOlt(db, tickets)) {
    const i = infoOlt(r.olt, cat); const of = tomar(i.oficina_id, i.oficina);
    of.olts.add(i.canon); of.olts_con_clientes.add(i.canon); of.clientes += r.n;
  }
  let lista = [...porOficina.values()].map((o) => ({ oficina_id: o.oficina_id, oficina: o.oficina, olts: o.olts.size, olts_con_clientes: o.olts_con_clientes.size, clientes: o.clientes }))
    .sort((a, b) => (a.oficina_id === "sin") - (b.oficina_id === "sin") || a.oficina.localeCompare(b.oficina));
  if (tickets && tickets.length) lista = lista.filter((o) => o.clientes > 0);
  return { oficinas: lista };
}

export async function nivelOlts(db, oficinaId, tickets = []) {
  const cat = await catalogo(db);
  const k = oficinaId === "sin" ? null : Number(oficinaId);
  const olts = new Map();
  for (const o of cat.porCanon.values()) { if ((o.oficina_id ?? null) === k) olts.set(o.canon, { olt: o.codigo, canon: o.canon, clientes: 0 }); }
  for (const r of await conteoPorOlt(db, tickets)) {
    const i = infoOlt(r.olt, cat);
    if ((i.oficina_id ?? null) !== k) continue;
    const x = olts.get(i.canon) || { olt: i.codigo, canon: i.canon, clientes: 0 }; x.clientes += r.n; olts.set(i.canon, x);
  }
  const nombre = k === null ? "Sin oficina asignada" : ([...cat.porCanon.values()].find((o) => o.oficina_id === k) || {}).oficina || "";
  let lista = [...olts.values()].sort((a, b) => a.olt.localeCompare(b.olt));
  if (tickets && tickets.length) lista = lista.filter((o) => o.clientes > 0);
  return { oficina_id: oficinaId, oficina: nombre, olts: lista };
}

// Lista de clientes de una o varias OLTs (códigos canónicos). Cada fila = un cliente (su ONU), con su última ubicación conocida.
export async function nivelClientes(db, canonOlts, tickets = []) {
  const cat = await catalogo(db);
  const nombres = new Set();
  for (const c of canonOlts) {
    variantes(c, cat.eq).forEach((v) => nombres.add(v));
    const i = cat.porCanon.get(c); if (i) variantes(canon(i.codigo, cat.eq) || c, cat.eq).forEach((v) => nombres.add(v)); nombres.add(c);
  }
  const lista = [...nombres];
  if (!lista.length) return { clientes: [], total: 0, truncado: false };
  const ph = lista.map(() => "?").join(",");
  const ft = filtroTicketSQL(tickets);

  const mapa = await db.prepare(
    `SELECT clave, sn_norm, ticket, sucursal, cuenta, olt, tarjeta, puerto, estado_onu, visto, nombre, telefono_casa, telefono_oficina, correo, sector, direccion, municipio, parroquia, estado_contrato
       FROM clientes_olt WHERE olt IN (${ph})${ft.sql ? " AND " + ft.sql : ""}`).bind(...lista, ...ft.params).all();

  const clientes = new Map();
  for (const r of mapa.results) {
    const k = r.sn_norm || r.cuenta;
    clientes.set(k, {
      k, sn: r.sn_norm || "", ticket: r.ticket ? String(r.ticket) : "", sucursal: r.sucursal || "", cuenta: String(r.cuenta ?? ""),
      olt: r.olt, tarjeta: r.tarjeta, puerto: r.puerto, estado_onu: r.estado_onu || "", fecha: r.visto || "",
      nombre: r.nombre, tel_casa: r.telefono_casa || "", tel_oficina: r.telefono_oficina || "", correo: r.correo || "", estado: "", ciudad: r.municipio || "", localidad: r.parroquia || "",
      sector: r.sector || "", direccion: r.direccion || "", estado_contrato: r.estado_contrato || "",
    });
  }
  const tablas = new Map();
  try { (await db.prepare("SELECT sucursal, tabla FROM sucursal_tablas WHERE listo = 1").all()).results.forEach((r) => { if (TABLA_OK.test(r.tabla)) tablas.set(r.sucursal, r.tabla); }); } catch (e) {}
  const COLS_G = "cuenta, nombre, telefono_casa, telefono_oficina, correo, estado_geo, municipio, parroquia, sector, direccion, estado_contrato, sucursal";
  const grafana = new Map();
  const porTabla = new Map(), viejos = [];
  for (const c of clientes.values()) {
    const t = tablas.get(c.sucursal);
    if (t && c.cuenta) { if (!porTabla.has(t)) porTabla.set(t, []); porTabla.get(t).push(c); } else if (c.sn) viejos.push(c.sn);
  }
  const lecturas = [];
  for (const [t, cs] of porTabla) for (const p of trozos(cs.map((c) => c.cuenta), 90)) lecturas.push([t, db.prepare(`SELECT ${COLS_G} FROM ${t} WHERE cuenta IN (${p.map(() => "?").join(",")})`).bind(...p)]);
  const lecV = trozos(viejos, 90).map((p) => db.prepare(
    `SELECT clave, ${COLS_G} FROM clientes_base WHERE clave IN (${p.map(() => "?").join(",")})`).bind(...p));
  const porCuentaT = new Map();
  if (lecturas.length) (await db.batch(lecturas.map((x) => x[1]))).forEach((r, i) => r.results.forEach((g) => porCuentaT.set(lecturas[i][0] + "|" + g.cuenta, g)));
  if (lecV.length) { try { (await db.batch(lecV)).forEach((r) => r.results.forEach((g) => grafana.set(g.clave, g))); } catch (e) {} }

  const fechasGrafana = new Map();
  const normSuc = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/\s+/g, " ").trim();
  try {
    const bs = (await db.prepare("SELECT sucursal, fecha_base FROM cargas_base WHERE estado = 'vigente'").all()).results;
    for (const b of bs) {
      if (b.sucursal && b.fecha_base) {
        fechasGrafana.set(b.sucursal, b.fecha_base);
        fechasGrafana.set(normSuc(b.sucursal), b.fecha_base);
      }
    }
  } catch (e) {}

  const salida = [];
  for (const c of clientes.values()) {
    const tb = tablas.get(c.sucursal);
    const g = (tb && porCuentaT.get(tb + "|" + c.cuenta)) || grafana.get(c.sn);
    if (g) Object.assign(c, {
      cuenta: g.cuenta ? String(g.cuenta) : c.cuenta,
      sucursal: g.sucursal || c.sucursal,
      nombre: g.nombre || c.nombre, tel_casa: g.telefono_casa || c.tel_casa, tel_oficina: g.telefono_oficina || c.tel_oficina, correo: g.correo || c.correo,
      estado: g.estado_geo || c.estado, ciudad: g.municipio || c.ciudad, localidad: g.parroquia || c.localidad, sector: g.sector || c.sector,
      direccion: g.direccion || c.direccion, estado_contrato: g.estado_contrato || c.estado_contrato,
    });
    const fechaGrafana = fechasGrafana.get(c.sucursal) || fechasGrafana.get(normSuc(c.sucursal)) || "";
    const i = infoOlt(c.olt, cat);
    salida.push({
      ticket: c.ticket ? c.ticket : "-",
      nombre: c.nombre || "",
      cuenta: String(c.cuenta ?? ""),
      sn: c.sn || "",
      telefono_casa: c.tel_casa, telefono_oficina: c.tel_oficina, correo: c.correo, estado: c.estado, ciudad: c.ciudad, localidad: c.localidad,
      sector: c.sector, direccion: c.direccion, oficina: i.oficina || "", olt: i.codigo, tarjeta: c.tarjeta, puerto: c.puerto, estado_contrato: c.estado_contrato,
      estado_onu: c.estado_onu || "",
      fecha_grafana: fechaGrafana,
      fecha_smartolt: c.fecha || "",
      ultima_actualizacion: c.fecha || "",
    });
  }
  salida.sort((a, b) => a.olt.localeCompare(b.olt) || (a.tarjeta ?? 0) - (b.tarjeta ?? 0) || (a.puerto ?? 0) - (b.puerto ?? 0) || a.nombre.localeCompare(b.nombre));
  const truncado = salida.length > MAX_CLIENTES;
  return { clientes: truncado ? salida.slice(0, MAX_CLIENTES) : salida, total: salida.length, truncado };
}

export async function oltsDeOficina(db, oficinaId, tickets = []) {
  const r = await nivelOlts(db, oficinaId, tickets);
  return r.olts.map((o) => o.canon);
}

export async function identificadosAuditoria(db, auditoriaId) {
  const cat = await catalogo(db);
  const rows = (await db.prepare(
    `SELECT ao.ticket, ao.cli_nombre, ao.cli_tel_casa, ao.cli_tel_oficina, ao.cli_telefono,
            ao.cli_ident_externo, ao.cli_cedula, ao.cli_sucursal, ao.cli_sector, ao.cli_estado_contrato,
            ao.cuenta, ao.olt_nombre, ao.tarjeta, ao.puerto, ao.sn_norm, ao.status,
            ao.metodo_cruce, ao.direccion_smartolt, ao.zona,
            a.fecha_auditoria_local,
            co.correo, co.estado_geo, co.municipio, co.direccion, co.ubicacion
       FROM auditoria_onus ao
       JOIN auditorias a ON a.id = ao.auditoria_id
       LEFT JOIN clientes_olt co ON co.clave = COALESCE(NULLIF(ao.sn_norm, ''), 'C-' || ao.cuenta)
      WHERE ao.auditoria_id = ? AND ao.cuenta IS NOT NULL
      ORDER BY ao.id`
  ).bind(Number(auditoriaId)).all()).results;

  return rows.map((r) => {
    const info = infoOlt(r.olt_nombre, cat);
    const ubicSmart = [r.zona, r.direccion_smartolt].filter(Boolean).join(" — ");
    return {
      ticket: r.ticket ? String(r.ticket) : "",
      nombre: r.cli_nombre || "",
      telefono: r.cli_tel_casa || r.cli_telefono || "",
      telefono_oficina: r.cli_tel_oficina || "",
      correo: r.correo || "",
      cuenta: String(r.cuenta ?? ""),
      cedula: r.cli_ident_externo || r.cli_cedula || "",
      sucursal: r.cli_sucursal || "",
      estado: r.estado_geo || "",
      oficina: info.oficina || "",
      olt: info.codigo || String(r.olt_nombre || ""),
      tarjeta: r.tarjeta ?? "",
      puerto: r.puerto ?? "",
      sector: r.cli_sector || "",
      municipio: r.municipio || "",
      direccion: r.direccion || r.direccion_smartolt || "",
      ubicacion: r.ubicacion || ubicSmart || "",
      estatus_grafana: r.cli_estado_contrato || "",
      estatus_olt: r.status || "",
      serial: r.sn_norm || "",
      metodo_cruce: r.metodo_cruce || "",
      ultima_vez: r.fecha_auditoria_local || "",
    };
  });
}

export { canon as canonOlt, mapaEquivalencias, catalogo, infoOlt, variantes };
