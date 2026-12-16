// Mapa de clientes por OLT / tarjeta / puerto: cada ONU de SmartOLT (en cualquier estado) que cruza con Grafana se guarda aquí.
// Solo se escribe lo nuevo o lo que cambió de lugar, cuenta, estado o ticket (lo repetido no cuesta nada).
import { escrituras } from "./uso-d1.js";
const trozos = (a, n) => { const r = []; for (let i = 0; i < a.length; i += n) r.push(a.slice(i, i + n)); return r; };

const SQL_INSERTAR =
  `INSERT OR REPLACE INTO clientes_olt (clave, sn_norm, cuenta, olt, tarjeta, puerto, onu_num, estado_onu, visto, nombre, telefono_casa, telefono_oficina, correo, sector, direccion,
     municipio, parroquia, estado_contrato, sucursal, cedula, estado_geo, ubicacion, ticket) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
const SQL_MOVER =
  `UPDATE clientes_olt SET sn_norm = ?, cuenta = ?, olt = ?, tarjeta = ?, puerto = ?, onu_num = ?, estado_onu = ?, visto = ?,
     nombre = ?, telefono_casa = ?, telefono_oficina = ?, correo = ?, sector = ?, direccion = ?, municipio = ?, parroquia = ?,
     estado_contrato = ?, sucursal = ?, cedula = ?, estado_geo = ?, ubicacion = COALESCE(?, ubicacion), ticket = ?
   WHERE clave = ?`;
const SQL_ESTADO = "UPDATE clientes_olt SET estado_onu = ?, visto = ?, ubicacion = COALESCE(?, ubicacion), ticket = ? WHERE clave = ?";
const SQL_ESTADO_SIN_TKT = "UPDATE clientes_olt SET estado_onu = ?, visto = ?, ubicacion = COALESCE(?, ubicacion) WHERE clave = ?";
const SQL_CONTEO = "INSERT INTO olt_conteo (olt, n) VALUES (?, ?) ON CONFLICT(olt) DO UPDATE SET n = n + excluded.n";

const filaInsertar = (clave, it, c, olt, tar, pue, ubic, ticket) => [
  clave, it.sn_norm || null, c.cuenta, olt, tar, pue, it.onu_num || null, it.status || null, it.visto || null,
  c.nombre || null, c.telefono_casa || null, c.telefono_oficina || null, c.correo || null, c.sector || null, c.direccion || null,
  c.municipio || null, c.parroquia || null, c.estado_contrato || null, c.sucursal || null, c.cedula || null, c.estado_geo || "", ubic, ticket,
];

const filaMover = (clave, it, c, olt, tar, pue, ubic, ticket) => [
  it.sn_norm || null, c.cuenta, olt, tar, pue, it.onu_num || null, it.status || null, it.visto || null,
  c.nombre || null, c.telefono_casa || null, c.telefono_oficina || null, c.correo || null, c.sector || null, c.direccion || null,
  c.municipio || null, c.parroquia || null, c.estado_contrato || null, c.sucursal || null, c.cedula || null, c.estado_geo || "", ubic, ticket,
  clave,
];

// items: [{ sn_norm, cliente: {cuenta, nombre, ...}, olt, tarjeta, puerto, onu_num, status, visto, ticket }]  (solo ONUs que cruzaron)
export async function registrarMapa(db, items) {
  const porClave = new Map();
  for (const it of items) {
    if (!it || !it.cliente || !it.cliente.cuenta || !it.olt) continue;
    porClave.set(it.sn_norm || "C-" + it.cliente.cuenta, it);
  }
  if (!porClave.size) return { nuevos: 0, actualizados: 0, escrituras: 0 };
  const claves = [...porClave.keys()];
  const previas = new Map();
  const lecturas = trozos(claves, 90).map((p) => db.prepare(`SELECT clave, olt, tarjeta, puerto, cuenta, estado_onu, visto, estado_geo, ticket FROM clientes_olt WHERE clave IN (${p.map(() => "?").join(",")})`).bind(...p));
  (await db.batch(lecturas)).forEach((r) => r.results.forEach((x) => previas.set(x.clave, x)));

  const stmts = [], delta = new Map();
  let nuevos = 0, actualizados = 0;
  const sumar = (olt, n) => delta.set(olt, (delta.get(olt) || 0) + n);
  for (const [clave, it] of porClave) {
    const c = it.cliente, olt = String(it.olt).trim().toUpperCase();
    const tar = Number.isInteger(it.tarjeta) ? it.tarjeta : null, pue = Number.isInteger(it.puerto) ? it.puerto : null;
    const p = previas.get(clave);
    const ubic = it.ubicacion ? String(it.ubicacion).slice(0, 300) : null;
    const ticket = it.ticket ? String(it.ticket).trim() : null;
    if (p) {
      // Una auditoría más vieja que lo ya guardado no pisa el estado ni el ticket más reciente
      const vieja = it.visto && p.visto && String(it.visto) < String(p.visto);
      if (vieja) continue;
      const mismoLugar = p.olt === olt && p.tarjeta === tar && p.puerto === pue && p.cuenta === c.cuenta;
      const faltaDatos = p.estado_geo === null && c.estado_geo;
      const ticketNuevo = ticket || p.ticket || null;
      if (mismoLugar) {
        const cambioEstado = (it.status || null) !== (p.estado_onu || null);
        const cambioTicket = ticketNuevo !== (p.ticket || null);
        const dia = (s) => Date.parse(String(s).replace(" ", "T"));
        const nuevaFecha = it.visto && p.visto && (dia(it.visto) - dia(p.visto)) > 7 * 864e5;
        if (!cambioEstado && !faltaDatos && !cambioTicket && !nuevaFecha) continue;
        actualizados++;
        if (faltaDatos) {
          stmts.push(db.prepare(SQL_MOVER).bind(...filaMover(clave, it, c, olt, tar, pue, ubic, ticketNuevo)));
          continue;
        }
        if (cambioTicket) stmts.push(db.prepare(SQL_ESTADO).bind(it.status || null, it.visto || null, ubic, ticketNuevo, clave));
        else stmts.push(db.prepare(SQL_ESTADO_SIN_TKT).bind(it.status || null, it.visto || null, ubic, clave));
        continue;
      }
      actualizados++;
      if (p.olt !== olt) { sumar(p.olt, -1); sumar(olt, 1); }
      stmts.push(db.prepare(SQL_MOVER).bind(...filaMover(clave, it, c, olt, tar, pue, ubic, ticketNuevo)));
    } else {
      nuevos++; sumar(olt, 1);
      stmts.push(db.prepare(SQL_INSERTAR).bind(...filaInsertar(clave, it, c, olt, tar, pue, ubic, ticket)));
    }
  }
  for (const [olt, n] of delta) if (n) stmts.push(db.prepare(SQL_CONTEO).bind(olt, n));
  let esc = 0;
  for (const parte of trozos(stmts, 90)) esc += escrituras(await db.batch(parte));
  return { nuevos, actualizados, escrituras: esc };
}