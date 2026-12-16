import { json, badRequest, requireRole } from "../../../_lib/helpers.js";
import { ROLES_CLIENTES, normSerial } from "../../../_lib/clientes.js";
import { claves, buscarClientes, cruzarUna, clasificar } from "../../../_lib/cruce.js";
import { contextoSucursales, normSuc } from "../../../_lib/sucursal.js";
import { registrarUso, lecturas, lecturasHoy, LECT_SUAVE, revisarCupo } from "../../../_lib/uso-d1.js";
import { registrarMapa } from "../../../_lib/mapa-clientes.js";
import { asegurarColumnaTicket } from "../../../_lib/schema-ticket.js";
import { catalogo, infoOlt } from "../../../_lib/informe2.js";

const MAX_LOTE = 800;
const t = (v, n = 200) => { const s = String(v ?? "").trim(); return s ? s.slice(0, n) : null; };
const ent = (v) => { const m = /^\s*(\d+)\s*$/.exec(String(v ?? "")); return m ? Number(m[1]) : null; };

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
        `SELECT clave, cuenta, sucursal, nombre, telefono_casa, telefono_oficina, cedula, sector, estado_contrato, correo, direccion, municipio, parroquia, estado_geo, ubicacion
           FROM clientes_olt WHERE clave IN (${p.map(() => "?").join(",")})`
      ).bind(...p));
    }
    const rs = await env.DB.batch(st);
    leidasTotal += lecturas(rs);
    rs.forEach((r) => r.results.forEach((x) => yaCruzados.set(x.clave, x)));
  }

  // 2) Validar que el registro previo corresponda a una sucursal permitida para la OLT del archivo.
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
      cruces[origIdx] = { c, metodo };
    });
  }

  onus.forEach((o, i) => {
    if (cruces[i]) return;
    const c = yaCruzados.get(normSerial(o.sn));
    cruces[i] = { c, metodo: "serial" };
  });

  const cat = await catalogo(env.DB);
  const ticket = aud.ticket || null;
  const identificados = [];
  const sin_cruzar_lista = [];
  const metodos = {};
  let cruzadas = 0, cruzadas_activas = 0, sin_cruzar = 0;
  let falla = 0, powerfail = 0, online = 0, otro = 0, falla_sin_cruzar = 0;

  const itemsMapa = onus.map((o, i) => {
    const { c, metodo } = cruces[i];
    const oltFila = (t(o.olt, 80) || aud.olt_nombre).toUpperCase();
    const tar = ent(o.board), pue = ent(o.port);
    const snNorm = normSerial(o.sn) || null;
    const status = t(o.status, 30);
    const clasif = clasificar(o.status);
    const ubic = [t(o.zone, 100), t(o.address, 200)].filter(Boolean).join(" — ") || null;

    if (clasif === "falla") falla++;
    else if (clasif === "powerfail") powerfail++;
    else if (clasif === "online") online++;
    else otro++;

    if (c && c.cuenta) {
      cruzadas++;
      if (String(c.estado_contrato || "").toLowerCase() === "activo") cruzadas_activas++;
      if (metodo) metodos[metodo] = (metodos[metodo] || 0) + 1;
      const info = infoOlt(oltFila, cat);
      identificados.push({
        ticket: ticket ? String(ticket) : "",
        nombre: c.nombre || "",
        telefono: c.telefono_casa || c.telefono_oficina || "",
        telefono_oficina: c.telefono_oficina || "",
        correo: c.correo || "",
        cuenta: String(c.cuenta ?? ""),
        cedula: c.cedula || "",
        sucursal: c.sucursal || "",
        estado: c.estado_geo || "",
        oficina: info.oficina || "",
        olt: info.codigo || oltFila,
        tarjeta: tar ?? "",
        puerto: pue ?? "",
        sector: c.sector || "",
        municipio: c.municipio || "",
        direccion: c.direccion || t(o.address, 300) || "",
        ubicacion: c.ubicacion || ubic || "",
        estatus_grafana: c.estado_contrato || "",
        estatus_olt: status || "",
        serial: snNorm || "",
        metodo_cruce: metodo || "",
        ultima_vez: aud.fecha_auditoria_local || "",
      });
    } else {
      sin_cruzar++;
      if (clasif === "falla") falla_sin_cruzar++;
      if (sin_cruzar_lista.length < 50) {
        sin_cruzar_lista.push({
          sn: t(o.sn, 80), name_smartolt: t(o.name, 200), contact: t(o.contact, 80),
          status, tarjeta: tar, puerto: pue, last_status_change: o.lsc || null,
        });
      }
    }

    return {
      sn_norm: snNorm, cliente: c, olt: oltFila, tarjeta: tar, puerto: pue,
      onu_num: t(o.onu, 20), status, visto: aud.fecha_auditoria_local, ticket, ubicacion: ubic,
    };
  });

  const mp = await registrarMapa(env.DB, itemsMapa);
  await registrarUso(env.DB, "lect_auditoria", leidasTotal);
  await registrarUso(env.DB, "mapa", mp.escrituras);

  return json({
    guardadas: onus.length,
    solo_serial: !!mapas.sin_barrido,
    lecturas: leidasTotal,
    identificados,
    resumen_lote: {
      total: onus.length, cruzadas, cruzadas_activas, sin_cruzar,
      falla, powerfail, online, otro, falla_sin_cruzar, metodos, sin_cruzar_lista,
    },
  });
}