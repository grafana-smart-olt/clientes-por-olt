import { json, badRequest, requireRole } from "../../../_lib/helpers.js";
import { ROLES_CLIENTES, normSerial, normCedula } from "../../../_lib/clientes.js";
import { claves, buscarClientes, cruzarUna, clasificar, normFechaCambio, basesDesactualizadas } from "../../../_lib/cruce.js";
import { contextoSucursales, normSuc } from "../../../_lib/sucursal.js";
import { registrarUso, escrituras, lecturas, lecturasHoy, LECT_SUAVE, revisarCupo } from "../../../_lib/uso-d1.js";
import { registrarMapa } from "../../../_lib/mapa-clientes.js";
import { asegurarColumnaTicket } from "../../../_lib/schema-ticket.js";

const MAX_LOTE = 800;
const t = (v, n = 200) => { const s = String(v ?? "").trim(); return s ? s.slice(0, n) : null; };
const ent = (v) => { const m = /^\s*(\d+)\s*$/.exec(String(v ?? "")); return m ? Number(m[1]) : null; };

export const SQL_INSERT_ONU =
  `INSERT INTO auditoria_onus (auditoria_id, carga_id, base_desactualizada, sn, sn_norm, olt_nombre, tarjeta, puerto, onu_num, name_smartolt,
     contact, status, last_status_change, zona, direccion_smartolt, clasificacion, cuenta, metodo_cruce,
     cli_nombre, cli_telefono, cli_cedula, cli_sector, cli_estado_contrato, cli_sucursal, cli_tel_casa, cli_tel_oficina, cli_ident_externo, ticket)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

// POST /api/clientes/auditoria/lote   Body: { auditoria_id, onus: [ {sn,name,olt,board,port,onu,zone,address,status,lsc,contact} ] }
export async function onRequestPost({ request, env }) {
  const no = await requireRole(env.DB, request, ROLES_CLIENTES);
  if (no) return no;
  await asegurarColumnaTicket(env.DB);
  const b = await request.json();
  const onus = Array.isArray(b.onus) ? b.onus : [];
  if (!onus.length) return badRequest("El lote viene vacío.");
  if (onus.length > MAX_LOTE) return badRequest(`El lote no puede pasar de ${MAX_LOTE} ONUs.`);
  { const sin = await revisarCupo(env.DB); if (sin) return json(sin, 429); }
  const aud = await env.DB.prepare("SELECT * FROM auditorias WHERE id = ?").bind(Number(b.auditoria_id)).first();
  if (!aud) return badRequest("La auditoría no existe.");

  // 1) Buscar primero en clientes_olt (clave = sn_norm, PRIMARY KEY: ~1 lectura por ONU)
  const sns = [...new Set(onus.map((o) => normSerial(o.sn)).filter(Boolean))];
  const yaCruzados = new Map();
  let leidasTotal = 0;
  if (sns.length) {
    const st = [];
    for (let i = 0; i < sns.length; i += 90) {
      const p = sns.slice(i, i + 90);
      st.push(env.DB.prepare(
        `SELECT clave, cuenta, sucursal, nombre, telefono_casa, telefono_oficina, cedula, sector, estado_contrato, correo, direccion, municipio, parroquia, estado_geo
           FROM clientes_olt WHERE clave IN (${p.map(() => "?").join(",")})`
      ).bind(...p));
    }
    const rs = await env.DB.batch(st);
    leidasTotal += lecturas(rs);
    rs.forEach((r) => r.results.forEach((x) => yaCruzados.set(x.clave, x)));
  }

  // 2) Validar que el registro previo de clientes_olt corresponda a una sucursal permitida para la OLT del archivo.
  // Si no coincide o es una ONU nueva, se busca exclusivamente en las tablas de las sucursales de esa OLT.
  const ctxSucursales = await contextoSucursales(env.DB);
  const pendientesIdx = [];
  onus.forEach((o, i) => {
    const sn = normSerial(o.sn);
    const oltFila = (t(o.olt, 80) || aud.olt_nombre).toUpperCase();
    const sucsOlt = new Set(ctxSucursales.sucursalesDe(oltFila).map((s) => normSuc(s)));
    const previo = sn ? yaCruzados.get(sn) : null;
    const sucursalValida = previo && sucsOlt.size > 0 && sucsOlt.has(normSuc(previo.sucursal));
    if (!sucursalValida) pendientesIdx.push(i);
  });

  let mapas = { lecturas: 0, sin_barrido: false };
  const cruces = new Array(onus.length);

  if (pendientesIdx.length) {
    const listaPend = pendientesIdx.map((i) => claves(onus[i]));
    const leidasHoy = await lecturasHoy(env.DB);
    mapas = await buscarClientes(env.DB, listaPend, {
      barrido: leidasHoy < LECT_SUAVE,
      sucursales: ctxSucursales,
      olts: pendientesIdx.map((i) => t(onus[i].olt, 80) || aud.olt_nombre),
    });
    leidasTotal += mapas.lecturas || 0;
    pendientesIdx.forEach((origIdx, j) => {
      const { cliente: c, metodo } = cruzarUna(listaPend[j], mapas);
      cruces[origIdx] = { c, metodo, desact: 0 };
    });
  }

  onus.forEach((o, i) => {
    if (cruces[i]) return;
    const c = yaCruzados.get(normSerial(o.sn));
    cruces[i] = {
      c: { ...c, carga_id: null, cedula_norm: c.cedula ? normCedula(c.cedula) : null },
      metodo: "serial",
      desact: 0,
    };
  });

  const ticket = aud.ticket || null;
  const stmts = onus.map((o, i) => {
    const { c, metodo, desact } = cruces[i];
    return env.DB.prepare(SQL_INSERT_ONU).bind(
      aud.id, c ? c.carga_id : null, desact, t(o.sn, 80), normSerial(o.sn) || null,
      (t(o.olt, 80) || aud.olt_nombre).toUpperCase(), ent(o.board), ent(o.port), t(o.onu, 20), t(o.name, 200),
      t(o.contact, 80), t(o.status, 30), normFechaCambio(o.lsc), t(o.zone, 150), t(o.address, 300), clasificar(o.status),
      c ? c.cuenta : null, metodo,
      c ? c.nombre : null, c ? (c.telefono_casa || c.telefono_oficina || null) : null, c ? c.cedula_norm : null, c ? c.sector : null,
      c ? c.estado_contrato : null, c ? c.sucursal : null, c ? c.telefono_casa || null : null, c ? c.telefono_oficina || null : null, c ? c.cedula || null : null,
      ticket);
  });
  let esc1 = 0;
  for (let i = 0; i < stmts.length; i += 100) {
    esc1 += escrituras(await env.DB.batch(stmts.slice(i, i + 100)));
  }
  const mp = await registrarMapa(env.DB, onus.map((o, i) => ({
    sn_norm: normSerial(o.sn) || null, cliente: cruces[i].c, olt: (t(o.olt, 80) || aud.olt_nombre).toUpperCase(), tarjeta: ent(o.board), puerto: ent(o.port),
    onu_num: t(o.onu, 20), status: t(o.status, 30), visto: aud.fecha_auditoria_local, ticket,
    ubicacion: [t(o.zone, 100), t(o.address, 200)].filter(Boolean).join(" — ") || null })));
    await registrarUso(env.DB, "auditoria", esc1);
  await registrarUso(env.DB, "lect_auditoria", leidasTotal);
  await registrarUso(env.DB, "mapa", mp.escrituras);
  return json({ guardadas: stmts.length, solo_serial: !!mapas.sin_barrido, lecturas: leidasTotal });
}