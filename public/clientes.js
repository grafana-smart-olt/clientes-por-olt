// ---------------------------------------------------------------
// CLIENTES POR OLT — carga de la base de clientes (Grafana "Detalle de Cuentas")
// Solo administrador y supervisor (el servidor lo vuelve a validar en cada llamada).
// ---------------------------------------------------------------
// CLI-PURE-START (sin DOM: se prueba aparte)
const CLI_COLUMNAS = {
  cuenta: "numero de cuenta", estado_contrato: "estado del contrato", fecha_creacion: "fecha de creacion de la cuenta",
  sucursal: "sucursal", cedula: "identificacion externo", tipo_cliente: "tipo de cliente", nombre: "nombre / compania",
  genero: "genero", telefono_casa: "telefono de casa", telefono_oficina: "telefono de oficina", correo: "correo electronico",
  correo_iptv: "correo iptv", serial_onu: "serial onu", estado_geo: "estado", direccion: "direccion", municipio: "municipio",
  parroquia: "parroquia", sector: "sector", plan: "plan de internet",
};
const CLI_OBLIGATORIAS = ["cuenta", "estado_contrato", "sucursal", "cedula", "nombre", "serial_onu", "sector"];

function cliNormEncabezado(s) {
  return String(s ?? "").replace(/^﻿/, "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

// Decodifica los bytes del archivo: Grafana "Descargar para Excel" = UTF-16 LE con BOM; también acepta UTF-16 BE y UTF-8.
function cliDecodificar(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u[0] === 0xFF && u[1] === 0xFE) return new TextDecoder("utf-16le").decode(u);
  if (u[0] === 0xFE && u[1] === 0xFF) return new TextDecoder("utf-16be").decode(u);
  return new TextDecoder("utf-8").decode(u);
}

// Parte UNA línea en campos (con comillas). Devuelve null si la línea está mal formada (comillas sin cerrar).
function cliPartirLinea(linea, delim) {
  const campos = [];
  let i = 0;
  const n = linea.length;
  while (i <= n) {
    if (linea[i] === '"') {
      let j = i + 1, txt = "";
      for (;;) {
        if (j >= n) return null;                                  // comilla sin cerrar
        if (linea[j] === '"') { if (linea[j + 1] === '"') { txt += '"'; j += 2; continue; } break; }
        txt += linea[j++];
      }
      j++;                                                         // comilla de cierre
      if (j < n && linea[j] !== delim) return null;                // basura después de la comilla
      campos.push(txt); i = j + 1;
    } else {
      let j = linea.indexOf(delim, i);
      if (j === -1) j = n;
      campos.push(linea.slice(i, j)); i = j + 1;
    }
    if (i > n) break;
  }
  return campos;
}

// Nombre del archivo de Grafana -> fecha y hora de la base EN HORA DE CARACAS. Ej: "Detalle de Cuentas-data-2026-10-28 20_05_28"
// La hora del nombre viene en UTC (igual que SmartOLT): se le restan 4 horas (Caracas, sin horario de verano).
function cliFechaDeNombre(nombre) {
  const m = /(\d{4})-(\d{2})-(\d{2})[ T_](\d{2})[_:.](\d{2})[_:.](\d{2})/.exec(String(nombre || ""));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 4 * 3600 * 1000);
  return d.toISOString().slice(0, 19);
}

// Serial normalizado (mismo criterio del servidor) y llave de la base: serial, o SIN-SN-<cuenta> si no tiene
function cliSerialDesdeCientifico(v) {
  let s = String(v ?? "").trim().replace(/^=?\s*"?'?/, "").replace(/"$/, "").trim();
  const m = /^([+-]?)(\d+)(?:[.,](\d+))?[eE]([+-]?)(\d+)$/.exec(s);
  if (m && (m[3] !== undefined || m[4] === "+")) {
    const frac = m[3] || "", exp = m[4] === "-" ? -Number(m[5]) : Number(m[5]);
    if (exp >= frac.length) return { texto: m[2] + frac + "0".repeat(exp - frac.length), cientifico: true };
  }
  const d = /^(\d+)[.,]0+$/.exec(s);
  if (d) s = d[1];
  return { texto: s, cientifico: false };
}
function cliSerialEsCientifico(v) { return cliSerialDesdeCientifico(v).cientifico; }
function cliNormSerial(v) {
  const n = String(cliSerialDesdeCientifico(v).texto).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /^\d+$/.test(n) ? n.replace(/^0+(?=\d)/, "") : n;
}
// Número de cuenta limpio (la llave de cada tabla de sucursal)
function cliCuenta(f) { const c = String(f.cuenta ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, 40); return c || null; }
function cliClave(f) { const c = String(f.cuenta ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, 40); return c ? (cliNormSerial(f.serial_onu) || "SIN-SN-" + c) : null; }
// "15-03-2023" o "2023-03-15" -> "2023-03-15" (para comparar fechas de contrato como texto)
function cliFechaContrato(v) { const s = String(v ?? "").trim(); const m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/.exec(s); if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`; const n = /^(\d{4})-(\d{2})-(\d{2})/.exec(s); return n ? n[0] : ""; }

// Texto completo -> { filas, leidas, malformadas:[{linea,texto}], sinCuenta, repetidas, conteos, conSerial, sucursales, faltantes, noActivas, duplicadas }
// Solo entran los clientes con Estado del contrato "Activo". Si una misma ONU (serial) aparece en dos o más cuentas ACTIVAS se conserva la de
// fecha de contrato más reciente (si empatan, la de número de cuenta mayor) y las demás se anotan en "duplicadas" para avisar.
function cliParsearBase(texto) {
  const lineas = texto.replace(/^﻿/, "").split(/\r\n|\n|\r/);
  while (lineas.length && !lineas[0].trim()) lineas.shift();
  if (!lineas.length) throw new Error("El archivo está vacío.");
  const delim = lineas[0].includes("\t") ? "\t" : lineas[0].includes(";") ? ";" : ",";
  const enc = cliPartirLinea(lineas[0], delim);
  if (!enc) throw new Error("No se pudo leer la fila de encabezados.");
  const idx = {};
  const normEnc = enc.map(cliNormEncabezado);
  for (const [k, nombre] of Object.entries(CLI_COLUMNAS)) { const p = normEnc.indexOf(nombre); if (p >= 0) idx[k] = p; }
  const faltantes = CLI_OBLIGATORIAS.filter((k) => idx[k] === undefined).map((k) => CLI_COLUMNAS[k]);
  if (faltantes.length) throw new Error("Faltan columnas en el archivo: " + faltantes.join(", ") + ". ¿Es el \"Detalle de Cuentas\" de Grafana?");

  const res = { filas: [], leidas: 0, malformadas: [], sinCuenta: 0, repetidas: 0, conSerial: 0, noActivas: 0, duplicadas: [],
    conteos: { activo: 0, suspendido: 0, prospecto: 0, otros: 0 }, estados: {}, sucursales: {}, serialesRepetidos: [] };
  const vistas = new Set();
  for (let i = 1; i < lineas.length; i++) {
    const ln = lineas[i];
    if (!ln.trim()) continue;
    res.leidas++;
    const c = cliPartirLinea(ln, delim);
    if (!c || c.length !== enc.length) { res.malformadas.push({ linea: i + 1, texto: ln.slice(0, 120) }); continue; }
    const fila = {};
    for (const k of Object.keys(idx)) fila[k] = String(c[idx[k]] ?? "").trim();
    if (!fila.cuenta) { res.sinCuenta++; continue; }
    if (vistas.has(fila.cuenta)) { res.repetidas++; continue; }
    vistas.add(fila.cuenta);
    const e = fila.estado_contrato.toLowerCase();
    const eNom = fila.estado_contrato || "(vacío)"; res.estados[eNom] = (res.estados[eNom] || 0) + 1;
    if (e === "activo") res.conteos.activo++; else if (e === "suspendido") res.conteos.suspendido++; else if (e === "prospecto") res.conteos.prospecto++; else res.conteos.otros++;
    if (e !== "activo") res.noActivas++;
    const s = fila.sucursal || "(vacía)";
    res.sucursales[s] = (res.sucursales[s] || 0) + 1;
    res.filas.push(fila);
  }
  // ONU repetida entre cuentas activas: gana la de contrato más reciente
  const porSerial = new Map();
  for (const f of res.filas) {
    if (f.estado_contrato.toLowerCase() !== "activo") continue;
    const sn = cliNormSerial(f.serial_onu);
    if (sn) { if (!porSerial.has(sn)) porSerial.set(sn, []); porSerial.get(sn).push(f); }
  }
  const pierde = new Set();
  for (const [sn, lista] of porSerial) {
    if (lista.length < 2) continue;
    const orden = lista.slice().sort((a, b) => {
      const fa = cliFechaContrato(a.fecha_creacion), fb = cliFechaContrato(b.fecha_creacion);
      if (fa !== fb) return fa < fb ? 1 : -1;
      return (Number(b.cuenta) || 0) - (Number(a.cuenta) || 0);
    });
    orden.slice(1).forEach((f) => pierde.add(f));
    res.duplicadas.push({ serial: sn, conservada: orden[0], descartadas: orden.slice(1) });
  }
  if (pierde.size) res.filas = res.filas.filter((f) => !pierde.has(f));
  // conteos finales sobre lo que realmente entra
  res.sucursales = {};
  res.conteos.activo = 0;
  for (const f of res.filas) {
    const s = f.sucursal || "(vacía)";
    res.sucursales[s] = (res.sucursales[s] || 0) + 1;
    if (cliNormSerial(f.serial_onu)) res.conSerial++;
    if (f.estado_contrato.toLowerCase() === "activo") res.conteos.activo++;
  }
  return res;
}

// ---- Auditoría SmartOLT ----
const SM_COLUMNAS = { sn: "sn", name: "name", olt: "olt", board: "board", port: "port", onu: "allocated onu", zone: "zone", address: "address",
  status: "status", lsc: "last status change", contact: "contact", oltid: "olt id" };
const SM_OBLIGATORIAS = ["sn", "olt", "board", "port", "status"];

// SmartOLT_oltid_58_board_6_port_11_status_los_onus_list_2026-10-19_22_01_26.470019.csv
// La hora del nombre viene en UTC: se convierte a hora de Caracas (UTC-4, sin horario de verano).
function cliParsearNombreSmartolt(nombre) {
  const m = /SmartOLT_oltid_(\d+)(.*?)_onus_list_(\d{4})-(\d{2})-(\d{2})[_ T](\d{2})[_:](\d{2})[_:](\d{2})/i.exec(String(nombre || ""));
  if (!m) return null;
  const extra = m[2] || "";
  const b = /(?:^|_)board_([\d,]+)/i.exec(extra);
  const p = /(?:^|_)port_([\d,]+)/i.exec(extra);
  const st = /(?:^|_)status_([A-Za-z_ ]+?)(?=_(?:board|port|signal|zone|odb|type|speed|vlan|onu)|$)/i.exec(extra);
  const sig = /(?:^|_)signal_([A-Za-z_ ]+?)(?=_(?:board|port|status|zone|odb|type|speed|vlan|onu)|$)/i.exec(extra);
  const utc = Date.UTC(+m[3], +m[4] - 1, +m[5], +m[6], +m[7], +m[8]);
  const f = (ms) => new Date(ms).toISOString().slice(0, 19);
  // Con varias tarjetas o puertos (board_3,13_port_6,7,8) no hay un único número: se guarda vacío y el texto completo para mostrarlo
  const uno = (t) => (t && /^\d+$/.test(t) ? +t : null);
  const tarTxt = b ? b[1] : null, pueTxt = p ? p[1] : null;
  const filtros = [];
  if (st) filtros.push(st[1].replace(/_/g, " ").toLowerCase());
  if (sig) filtros.push("signal " + sig[1].replace(/_/g, " ").toLowerCase());
  if (!filtros.length && extra) {
    const limpio = extra.replace(/(?:^|_)board_[\d,]+/gi, "").replace(/(?:^|_)port_[\d,]+/gi, "").replace(/^_+|_+$/g, "");
    if (limpio) filtros.push(limpio.replace(/_/g, " ").toLowerCase());
  }
  return {
    oltid: m[1],
    tarjeta: uno(tarTxt),
    puerto: uno(pueTxt),
    tarjetaTxt: tarTxt,
    puertoTxt: pueTxt,
    estado: filtros.length ? filtros.join(", ").slice(0, 30) : null,
    utc: f(utc),
    local: f(utc - 4 * 3600 * 1000),
  };
}

function cliParsearAuditoria(texto) {
  const lineas = texto.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  while (lineas.length && !lineas[0].trim()) lineas.shift();
  if (!lineas.length) throw new Error("El archivo está vacío.");
  const delim = lineas[0].includes(";") ? ";" : lineas[0].includes("\t") ? "\t" : ",";
  const enc = cliPartirLinea(lineas[0], delim);
  if (!enc) throw new Error("No se pudo leer la fila de encabezados.");
  const norm = enc.map(cliNormEncabezado);
  const idx = {};
  for (const [k, nombre] of Object.entries(SM_COLUMNAS)) { const p = norm.indexOf(nombre); if (p >= 0) idx[k] = p; }
  const faltan = SM_OBLIGATORIAS.filter((k) => idx[k] === undefined).map((k) => SM_COLUMNAS[k]);
  if (faltan.length) throw new Error("Faltan columnas en el archivo: " + faltan.join(", ") + ". ¿Es el exporte de ONUs de SmartOLT?");
  const res = { onus: [], leidas: 0, malformadas: [], olts: {}, estados: {} };
  for (let i = 1; i < lineas.length; i++) {
    const ln = lineas[i];
    if (!ln.trim()) continue;
    res.leidas++;
    const c = cliPartirLinea(ln, delim);
    if (!c || c.length !== enc.length) { res.malformadas.push({ linea: i + 1, texto: ln.slice(0, 120) }); continue; }
    const o = {};
    for (const k of Object.keys(idx)) o[k] = String(c[idx[k]] ?? "").trim();
    res.onus.push(o);
    res.olts[o.olt] = (res.olts[o.olt] || 0) + 1;
    res.estados[o.status] = (res.estados[o.status] || 0) + 1;
  }
  return res;
}

// Estructura jerárquica para el modal de orientación (OLT -> Tarjetas -> Puertos)
function cliResumenEstructuraSmartolt(onus) {
  const porOlt = new Map();
  for (const o of onus || []) {
    const olt = String(o.olt || "").trim().toUpperCase() || "(Sin OLT)";
    const tar = String(o.board ?? "").trim() || "(Sin tarjeta)";
    const pue = String(o.port ?? "").trim();
    if (!porOlt.has(olt)) porOlt.set(olt, { olt, onus: 0, tarjetas: new Map() });
    const g = porOlt.get(olt);
    g.onus++;
    if (!g.tarjetas.has(tar)) g.tarjetas.set(tar, new Set());
    if (pue !== "") g.tarjetas.get(tar).add(pue);
  }
  const ordNat = (a, b) => {
    const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
    if (na && nb) return Number(a) - Number(b);
    if (na !== nb) return na ? -1 : 1;
    return a.localeCompare(b);
  };
  return [...porOlt.values()].map((g) => ({
    olt: g.olt,
    onus: g.onus,
    tarjetas: [...g.tarjetas.entries()]
      .sort(([a], [b]) => ordNat(a, b))
      .map(([tarjeta, puertos]) => ({ tarjeta, puertos: [...puertos].sort(ordNat) })),
  }));
}
// ---- Repositorio Excel: Ticket <-> nombre de archivo SmartOLT ----
function cliLimpiarTicket(v) {
  let s = String(v ?? "").trim();
  if (/^\d+[.,]0+$/.test(s)) s = s.replace(/[.,]0+$/, "");
  return { ticket: s, valido: /^[0-9]+$/.test(s) };
}

function cliNormNombreArchivoSmartolt(nombre) {
  const base = String(nombre ?? "").trim().split(/[/\\]/).pop().trim();
  const minusc = base.toLowerCase();
  const sinExt = minusc.replace(/\.(csv|txt)$/i, "");
  return { exacto: base, minusc, sinExt };
}

function cliParsearRepositorioTicketsAOA(aoa) {
  if (!Array.isArray(aoa) || !aoa.length) {
    throw new Error("El archivo del repositorio de tickets está vacío.");
  }
  const ALIAS_TICKET = new Set(["ticket", "numero de ticket", "nro de ticket", "nro ticket", "n ticket", "no ticket", "num ticket"]);
  const ALIAS_SMARTOLT = new Set(["smartolt", "smart olt", "smart_olt", "nombre smartolt", "archivo smartolt", "nombre archivo", "archivo"]);
  let headerIdx = -1, idxTicket = -1, idxSmartolt = -1;
  const maxScan = Math.min(aoa.length, 15);
  for (let r = 0; r < maxScan; r++) {
    const row = Array.isArray(aoa[r]) ? aoa[r] : [];
    const norm = row.map((c) => cliNormEncabezado(c));
    let it = norm.indexOf("ticket");
    if (it < 0) it = norm.findIndex((h) => ALIAS_TICKET.has(h));
    let is = norm.indexOf("smartolt");
    if (is < 0) is = norm.indexOf("smart olt");
    if (is < 0) is = norm.findIndex((h) => ALIAS_SMARTOLT.has(h));
    if (it >= 0 && is >= 0 && it !== is) {
      headerIdx = r; idxTicket = it; idxSmartolt = is;
      break;
    }
  }
  if (headerIdx < 0) {
    throw new Error('El archivo debe contener dos columnas llamadas "Ticket" y "SmartOLT".');
  }
  const porClave = new Map();
  const invalidas = [];
  let totalFilas = 0, duplicados = 0;
  for (let r = headerIdx + 1; r < aoa.length; r++) {
    const row = Array.isArray(aoa[r]) ? aoa[r] : [];
    const tRaw = row[idxTicket];
    const sRaw = row[idxSmartolt];
    const sNorm = cliNormNombreArchivoSmartolt(sRaw);
    const tStr = String(tRaw ?? "").trim();
    if (!tStr && !sNorm.exacto) continue;
    totalFilas++;
    if (!sNorm.exacto) {
      invalidas.push({ fila: r + 1, ticket: tStr, smartolt: "", motivo: "Falta el nombre de SmartOLT" });
      continue;
    }
    const tLimpio = cliLimpiarTicket(tRaw);
    if (!tLimpio.valido) {
      invalidas.push({ fila: r + 1, ticket: tStr, smartolt: sNorm.exacto, motivo: "El Ticket debe contener solo dígitos (0-9)" });
      continue;
    }
    const clave = sNorm.sinExt || sNorm.minusc;
    if (porClave.has(clave)) duplicados++;
    porClave.set(clave, {
      ticket: tLimpio.ticket,
      smartolt: sNorm.exacto,
      claveMinusc: sNorm.minusc,
      claveSinExt: sNorm.sinExt,
      fila: r + 1,
    });
  }
  return { mapeos: [...porClave.values()], totalFilas, invalidas, duplicados };
}

function cliParsearRepositorioTicketsBuffer(buffer, xlsxLib) {
  if (!xlsxLib || typeof xlsxLib.read !== "function") {
    throw new Error("No está disponible el lector de Excel (XLSX).");
  }
  const wb = xlsxLib.read(buffer, { type: "array" });
  if (!wb || !Array.isArray(wb.SheetNames) || !wb.SheetNames.length) {
    throw new Error("El archivo Excel no contiene hojas.");
  }
  let ultimoError = null;
  for (const nombreHoja of wb.SheetNames) {
    const ws = wb.Sheets[nombreHoja];
    if (!ws) continue;
    const aoa = xlsxLib.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });
    try {
      const res = cliParsearRepositorioTicketsAOA(aoa);
      return { ...res, hoja: nombreHoja };
    } catch (err) {
      ultimoError = err;
    }
  }
  throw ultimoError || new Error('El archivo debe contener dos columnas llamadas "Ticket" y "SmartOLT".');
}

function cliBuscarTicketEnRepositorio(nombreArchivo, mapeos) {
  if (!nombreArchivo || !Array.isArray(mapeos) || !mapeos.length) return null;
  const n = cliNormNombreArchivoSmartolt(nombreArchivo);
  if (!n.exacto) return null;
  for (const m of mapeos) {
    if (String(m.smartolt || "").trim() === n.exacto) {
      return { ticket: m.ticket, smartolt: m.smartolt, coincidencia: "exacta" };
    }
  }
  for (const m of mapeos) {
    const cm = String(m.claveMinusc || String(m.smartolt || "").trim().toLowerCase());
    if (cm === n.minusc) {
      return { ticket: m.ticket, smartolt: m.smartolt, coincidencia: "nombre" };
    }
  }
  for (const m of mapeos) {
    const se = String(m.claveSinExt || String(m.smartolt || "").trim().toLowerCase().replace(/\.(csv|txt)$/i, ""));
    if (se && se === n.sinExt) {
      return { ticket: m.ticket, smartolt: m.smartolt, coincidencia: "sin_extension" };
    }
  }
  return null;
}

function cliAgruparIdentificadosPorTicket(registros) {
  if (!Array.isArray(registros) || !registros.length) return [];
  const grupos = new Map();
  let seq = 0;
  for (const r of registros) {
    if (!r) continue;
    const tRaw = r.ticket === null || r.ticket === undefined ? "" : String(r.ticket).trim();
    if (!tRaw || tRaw === "-") continue;
    if (!grupos.has(tRaw)) grupos.set(tRaw, new Map());
    const porUsuario = grupos.get(tRaw);
    const sn = String(r.serial || r.sn_norm || r.sn || "").trim();
    const cuenta = String(r.cuenta || "").trim();
    const key = (sn || cuenta) ? `${sn}|${cuenta}` : `row-${++seq}`;
    porUsuario.set(key, {
      "Número de ticket": tRaw,
      "Nombre": r.nombre || r.cli_nombre || "",
      "Nro. de contrato": cuenta,
      "Cédula": r.cedula || r.cli_ident_externo || r.cli_cedula || "",
      "Teléfono": r.telefono || r.cli_tel_casa || r.cli_telefono || "",
      "Teléfono oficina": r.telefono_oficina || r.cli_tel_oficina || "",
      "Correo": r.correo || "",
      "Sucursal": r.sucursal || r.cli_sucursal || "",
      "Estado": r.estado || r.estado_geo || "",
      "Oficina": r.oficina || "",
      "OLT": r.olt || r.olt_nombre || "",
      "Tarjeta": r.tarjeta ?? "",
      "Puerto": r.puerto ?? "",
      "Sector": r.sector || r.cli_sector || "",
      "Municipio": r.municipio || "",
      "Dirección": r.direccion || r.direccion_smartolt || "",
      "Ubicación (SmartOLT)": r.ubicacion || "",
      "Estatus Grafana": r.estatus_grafana || r.cli_estado_contrato || "",
      "Estatus SmartOLT": r.estatus_olt || r.status || "",
      "Serial ONU": sn,
      "Método de cruce": r.metodo_cruce || "",
      "Visto en SmartOLT": r.ultima_vez || r.fecha_auditoria_local || "",
    });
  }
  return [...grupos.entries()]
    .sort(([a], [b]) => (Number(a) || 0) - (Number(b) || 0) || a.localeCompare(b))
    .map(([ticket, mapa]) => {
      const filas = [...mapa.values()];
      return {
        ticket,
        archivo: `${ticket}.xlsx`,
        total: filas.length,
        filas,
      };
    });
}
// CLI-PURE-END
if (typeof module !== "undefined") module.exports = { cliNormSerial, cliSerialEsCientifico, cliClave, cliFechaContrato, cliDecodificar, cliPartirLinea, cliParsearBase, cliFechaDeNombre, cliParsearNombreSmartolt, cliParsearAuditoria, cliResumenEstructuraSmartolt, cliLimpiarTicket, cliNormNombreArchivoSmartolt, cliParsearRepositorioTicketsAOA, cliParsearRepositorioTicketsBuffer, cliBuscarTicketEnRepositorio, cliAgruparIdentificadosPorTicket };
function cliInfoAntiguedad(fechaBase) {
  const iso = String(fechaBase || "").trim().replace(" ", "T");
  if (!iso) return { nivel: "", clase: "", dias: null, texto: "" };
  const ahoraCcs = new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 19);
  const tBase = Date.parse(iso + "Z");
  const tHoy = Date.parse(ahoraCcs + "Z");
  if (!Number.isFinite(tBase) || !Number.isFinite(tHoy)) return { nivel: "", clase: "", dias: null, texto: "" };
  const dias = Math.max(0, (tHoy - tBase) / 86400000);
  const dRed = Math.floor(dias);
  const texto = dRed === 0 ? "Hoy" : `Hace ${dRed} ${dRed === 1 ? "día" : "días"}`;
  const nivel = dias <= 7 ? "verde" : dias <= 14 ? "amarillo" : dias <= 21 ? "naranja" : "rojo";
  const clase = "sem-" + nivel.toUpperCase();
  return { nivel, clase, dias: dRed, texto };
}
// ---------------- Interfaz (solo navegador) ----------------
if (typeof document !== "undefined" && document.getElementById("cli_archivo")) {
  const CLI_COLA_FILAS = 200, CLI_COLA_CUENTAS = 8000;   // trozos de la cola nocturna
  const CLI_LOTE = 250, CLI_PARALELO = 4, CLI_TOPE_DIA = 79000;   // tope diario de clientes nuevos (plan gratuito de D1: 100.000 escrituras/día; el resto lo usa la app)                          // filas por envío al servidor
  let cliAnalisis = null, cliNombreArchivo = "", cliFechaBase = "";
  const el = (id) => document.getElementById(id);
  const fmtFecha = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || ""); return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : (iso || ""); };
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const pausa = () => new Promise((r) => setTimeout(r, 0));
  const ahoraCaracas = () => new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 19);

  async function cliCargarUso() {
    const u = el("cli_uso_hoy"); if (!u) return;
    try {
      const d = await apiGet("/clientes/uso-hoy");
      u.innerHTML = `Escrituras de D1 de hoy (todo lo que se sube): <strong>${formatearMiles(d.usado)} de ${formatearMiles(d.tope)}</strong> (quedan ${formatearMiles(d.quedan)}). Se reinicia a las 8:00 pm, hora de Caracas.` +
        (d.detalle && d.detalle.length ? `<br>` + d.detalle.map((x) => `${x.nombre}: ${formatearMiles(x.filas)}`).join(" · ") : "") +
        (d.lecturas ? `<br>Lecturas de D1 de hoy: <strong>${formatearMiles(d.lecturas.usado)} de ${formatearMiles(d.lecturas.tope)}</strong>` + (d.lecturas.detalle.length ? " (" + d.lecturas.detalle.map((x) => `${x.nombre.replace("Lecturas: ", "")}: ${formatearMiles(x.filas)}`).join(" · ") + ")" : "") : "");
    } catch (e) { u.textContent = ""; }
  }
  async function cliCargarBases() {
    cliCargarUso();
    if (window.cliCargarCola) window.cliCargarCola();
    const cont = el("cli_bases");
    try {
      const d = await apiGet("/clientes/bases");
      cont.innerHTML = d.vigentes.length
        ? `<table class="rows-table"><thead><tr><th>Sucursal</th><th>Clientes en la base</th><th>Última carga</th><th>Cambios en esa carga</th><th>Archivo</th><th>Subida por</th></tr></thead><tbody>${
            d.vigentes.map((b) => {
              const ant = cliInfoAntiguedad(b.fecha_base);
              return `<tr>
                <td>${esc(b.sucursal)}</td>
                <td>${formatearMiles(b.total_acum || 0)}</td>
                <td class="${ant.clase}" title="${esc(ant.texto)}">${fmtFecha(b.fecha_base)}${ant.texto ? ` <small>(${esc(ant.texto)})</small>` : ""}</td>
                <td>+${formatearMiles(b.nuevas || 0)}${b.cambiadas ? ` · ${formatearMiles(b.cambiadas)} actualizadas` : ""}${b.bajas ? ` · ${formatearMiles(b.bajas)} bajas` : ""}</td>
                <td>${esc(b.archivo)}</td>
                <td>${esc(b.usuario)}</td>
              </tr>`;
            }).join("")}</tbody><tfoot><tr><td><strong>Total</strong></td><td><strong>${formatearMiles(d.vigentes.reduce((t, b) => t + (b.total_acum || 0), 0))}</strong></td><td colspan="4"></td></tr></tfoot></table>
            <p class="hint" style="margin-top:8px;">
              Antigüedad de la base:
              <span class="cli-sem sem-VERDE">≤ 1 semana</span>
              <span class="cli-sem sem-AMARILLO">2 semanas</span>
              <span class="cli-sem sem-NARANJA">3 semanas</span>
              <span class="cli-sem sem-ROJO">4+ semanas</span>
            </p>`
        : '<p class="hint">Todavía no hay ninguna base cargada.</p>';
    } catch (err) { cont.innerHTML = `<p class="msg error">${esc(err.message)}</p>`; }
  }
  window.cliCargarBases = cliCargarBases;
  window.cliCargarUso = cliCargarUso;


  // Aviso de ONU repetidas entre cuentas activas (se conserva la de contrato más reciente) + descarga del detalle
  let cliAvisoDup = [];
  function cliFilasDuplicadas(lista) {
    const out = [];
    for (const d of lista) {
      const fila = (x, resultado) => ({ "Serial ONU": d.serial, "Resultado": resultado, "Cuenta": x.cuenta, "Nombre": x.nombre || "", "Cédula": x.cedula || "", "Sucursal": x.sucursal || "",
        "Fecha de contrato": x.fecha_creacion || "", "Teléfono": x.telefono_casa || "", "Dirección": x.direccion || "" });
      out.push(fila(d.conservada, "SE CONSERVA (contrato más reciente)"));
      d.descartadas.forEach((x) => out.push(fila(x, "DESCARTADA")));
    }
    return out;
  }
  function cliMostrarDuplicadas(lista, origen) {
    cliAvisoDup = lista;
    const cont = el("cli_duplicadas");
    if (!lista.length) { cont.innerHTML = ""; return; }
    const ej = lista.slice(0, 5).map((d) => `<li>${esc(d.serial)}: se conserva la cuenta ${esc(d.conservada.cuenta)} (${esc(d.conservada.fecha_creacion || "sin fecha")}); descartada${d.descartadas.length > 1 ? "s" : ""}: ${d.descartadas.map((x) => esc(x.cuenta) + " (" + esc(x.fecha_creacion || "sin fecha") + ")").join(", ")}</li>`).join("");
    cont.innerHTML = `<div class="cli-aviso"><h4>⚠ ${formatearMiles(lista.length)} ONU repetida(s) en cuentas activas ${esc(origen)}</h4>
      <p>Una misma ONU no debería estar en dos cuentas activas. Se conservó la de <strong>fecha de contrato más reciente</strong>. Descarga el detalle y repórtalo a tu jefe para que se corrija en el sistema comercial.</p>
      <ul>${ej}${lista.length > 5 ? `<li>… y ${lista.length - 5} más (están en la descarga)</li>` : ""}</ul>
      <button id="cli_dup_xlsx" class="btn-secondary" type="button">Descargar detalle (Excel)</button></div>`;
    el("cli_dup_xlsx").onclick = () => {
      const filas = cliFilasDuplicadas(cliAvisoDup);
      const nombre = `onu_repetidas_${new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 10)}`;
      if (typeof XLSX !== "undefined") { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(filas), "ONU repetidas"); XLSX.writeFile(wb, nombre + ".xlsx"); }
      else { const cab = Object.keys(filas[0]); const csv = [cab, ...filas.map((f) => cab.map((k) => f[k]))].map((r) => r.map((v) => '"' + String(v ?? "").replace(/"/g, '""') + '"').join(";")).join("\n");
        const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" })); a.download = nombre + ".csv"; a.click(); }
    };
  }

  const cliAnalizarGrafana = async () => {
    const msg = el("cli_msg_analisis");
    el("cli_preview").classList.add("hidden"); el("cli_resultado").innerHTML = "";
    const f = el("cli_archivo").files[0];
    if (!f) { showMsg(msg, "Elige primero el archivo CSV de Grafana.", false); return; }
    try {
      showMsg(msg, "Leyendo el archivo… (puede tardar unos segundos)", true);
      await pausa();
      const texto = cliDecodificar(new Uint8Array(await f.arrayBuffer()));
      await pausa();
      const a = cliParsearBase(texto);
      cliAnalisis = a; cliNombreArchivo = f.name;
      const deNombre = cliFechaDeNombre(f.name);
      cliFechaBase = deNombre || ahoraCaracas();
      const sucs = Object.entries(a.sucursales).sort((x, y) => y[1] - x[1]);
      el("cli_sucursal").value = sucs.map(([n, c]) => `${n} (${formatearMiles(c)})`).join(" · ");
      const nCient = a.filas.filter((f) => cliSerialEsCientifico(f.serial_onu)).length;
      el("cli_aviso_sucursal").textContent = "Cada sucursal del archivo reemplaza a la suya; las demás no se tocan." + (nCient ? ` Ojo: ${nCient} serial(es) venían en notación científica (p. ej. 4.85E+15); se convirtieron a número completo, pero si Excel los redondeó al guardar el CSV pueden estar incompletos.` : "");
      cliMostrarDuplicadas(a.duplicadas, "de este archivo");
      el("cli_fecha_base").textContent = fmtFecha(cliFechaBase) + (deNombre ? " (del nombre del archivo, convertida a hora de Caracas)" : " (el nombre del archivo no la trae: se usa la hora de subida)");
      el("cli_prev_leidas").textContent = a.leidas;
      el("cli_prev_validas").textContent = a.filas.length;
      el("cli_prev_desc").textContent = a.malformadas.length + a.sinCuenta + a.repetidas;
      el("cli_prev_det_desc").textContent = `${a.malformadas.length} mal formadas · ${a.sinCuenta} sin número de cuenta · ${a.repetidas} cuentas repetidas`;
      el("cli_prev_activos").textContent = a.conteos.activo;
      el("cli_prev_estados").textContent = `(también entran para actualizar estado: Suspendidos ${formatearMiles(a.conteos.suspendido)} · Prospectos ${formatearMiles(a.conteos.prospecto)} · Otros ${formatearMiles(a.conteos.otros)}; y ${a.duplicadas.reduce((t, d) => t + d.descartadas.length, 0)} ONU repetida(s) activas descartadas)`;
      el("cli_prev_serial").textContent = a.filas.length ? Math.round(100 * a.conSerial / a.filas.length) + " %" : "—";
      el("cli_prev_malas").innerHTML = a.malformadas.length
        ? "<p class=\"hint\">Filas descartadas por estar mal formadas (se pueden corregir en Grafana y volver a cargar):</p><ul>" + a.malformadas.slice(0, 20).map((m) => `<li>Línea ${m.linea}: ${esc(m.texto)}…</li>`).join("") + (a.malformadas.length > 20 ? `<li>… y ${a.malformadas.length - 20} más</li>` : "") + "</ul>"
        : "";
      el("cli_preview").classList.remove("hidden");
      const sinSuc = a.sucursales["(vacía)"] || 0;
      el("cli_btn_cargar").disabled = false;
      if (sinSuc) {
        el("cli_btn_cargar").disabled = true;
        showMsg(msg, `No se puede cargar este archivo: trae ${formatearMiles(sinSuc)} cuentas sin sucursal.`, false);
      } else if (!a.filas.length) {
        el("cli_btn_cargar").disabled = true;
        showMsg(msg, "El archivo no trae ningún cliente válido.", false);
      } else showMsg(msg, "Archivo analizado. Revisa el resumen y confirma la carga.", true);
    } catch (err) { showMsg(msg, err.message, false); }
  };
  el("cli_btn_analizar").addEventListener("click", cliAnalizarGrafana); window.cliAnalizarGrafana = cliAnalizarGrafana;

  async function cliPurgar() {
    for (let i = 0; i < 100; i++) { const r = await apiSend("/clientes/carga/purgar", "POST", {}); if (!r.pendientes) break; }
  }

  function confirmarBajasModal(sucursal, bajas, total) {
    return new Promise((resolve) => {
      const ov = document.createElement("div");
      ov.className = "modal-overlay";
      ov.innerHTML = `<div class="modal-box" role="dialog" aria-modal="true">
        <h3>Eliminar clientes que no están en el archivo</h3>
        <p>En <strong>${esc(String(sucursal).toUpperCase())}</strong> hay <strong>${formatearMiles(bajas)}</strong> de <strong>${formatearMiles(total)}</strong> clientes en la base de datos que no aparecen en este archivo.</p>
        <p>¿Deseas eliminarlos de la base de datos? Si eliges <strong>No</strong>, se guardarán los cambios del archivo sin borrar ningún cliente.</p>
        <div class="modal-botones">
          <button type="button" class="btn-modal-si" id="bajas_si">Sí</button>
          <button type="button" class="btn-modal-no" id="bajas_no">No</button>
        </div>
      </div>`;
      document.body.appendChild(ov);
      const fin = (v) => { ov.remove(); resolve(v); };
      ov.querySelector("#bajas_si").addEventListener("click", () => fin(true));
      ov.querySelector("#bajas_no").addEventListener("click", () => fin(false));
      ov.querySelector("#bajas_no").focus();
    });
  }

  // ---- Cola nocturna: el archivo se guarda comprimido en trozos y la app lo aplica de noche (12:00 am Caracas) ----
  const gzipB64 = async (obj) => {
    const flujo = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream("gzip"));
    const u = new Uint8Array(await new Response(flujo).arrayBuffer());
    let b = ""; for (let i = 0; i < u.length; i += 0x8000) b += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(b);
  };
  const cliEncolarGrafana = async (lista, a) => {
    const msg = el("cli_msg_carga"), btn = el("cli_btn_cargar");
    if (typeof CompressionStream === "undefined") return showMsg(msg, "Este navegador no puede comprimir el archivo. Desmarca «Aplicar de noche» o usa Chrome/Edge actualizado.", false);
    const eliminarFaltantes = !!(el("cli_eliminar_faltantes") && el("cli_eliminar_faltantes").checked);
    if (!confirm(`Se guardará el archivo (${formatearMiles(a.filas.length)} clientes de ${lista.length} sucursal(es): ${lista.map(([n]) => n.toUpperCase()).join(", ")}) en la cola.\n\nDe noche (12:00 am, hora de Caracas) la app lo aplica solo, hasta ${formatearMiles(60000)} cambios por noche; si falta, continúa la noche siguiente.\n\nSi para alguna sucursal ya había un archivo esperando en la cola, este lo reemplaza. ¿Continuar?`)) return false;
    btn.disabled = true;
    const hechas = []; let cargaId = null;
    try {
      for (let g = 0; g < lista.length; g++) {
        const [sucursal, filas] = lista[g];
        const etiqueta = `Sucursal ${g + 1} de ${lista.length} (${sucursal})`;
        const ini = await apiSend("/clientes/carga/iniciar", "POST", { sucursal, archivo: cliNombreArchivo, fecha_base: cliFechaBase, filas_leidas: filas.length, filas_descartadas: 0, cola: true });
        cargaId = ini.carga_id;
        await apiSend("/clientes/cola/subir", "POST", { carga_id: cargaId, abrir: true });
        const trozos = []; for (let i = 0; i < filas.length; i += CLI_COLA_FILAS) trozos.push(filas.slice(i, i + CLI_COLA_FILAS));
        const cuentas = eliminarFaltantes ? filas.map(cliCuenta).filter(Boolean) : [];
        const tcuentas = []; for (let i = 0; i < cuentas.length; i += CLI_COLA_CUENTAS) tcuentas.push(cuentas.slice(i, i + CLI_COLA_CUENTAS));
        const tareas = trozos.map((t, seq) => ({ tipo: "filas", seq, datos: t })).concat(tcuentas.map((t, seq) => ({ tipo: "cuentas", seq, datos: t })));
        let sig = 0, subidos = 0;
        const trabajador = async () => {
          while (sig < tareas.length) {
            const t = tareas[sig++];
            await apiSend("/clientes/cola/subir", "POST", { carga_id: cargaId, tipo: t.tipo, seq: t.seq, n: t.datos.length, datos: await gzipB64(t.datos) });
            subidos++;
            showMsg(msg, `${etiqueta}: guardando en la cola… ${formatearMiles(subidos)} de ${formatearMiles(tareas.length)} trozos`, true);
          }
        };
        await Promise.all(Array.from({ length: Math.min(CLI_PARALELO, tareas.length) }, trabajador));
        await apiSend("/clientes/cola/encolar", "POST", { carga_id: cargaId, total_chunks: trozos.length, cuentas_chunks: tcuentas.length, completa: eliminarFaltantes, filas: filas.length });
        cargaId = null;
        hechas.push(`${sucursal}: ${formatearMiles(filas.length)} clientes en cola`);
      }
      el("cli_archivo").value = ""; el("cli_preview").classList.add("hidden"); cliAnalisis = null;
      showMsg(msg, `Archivo guardado en la cola. ${hechas.join(" · ")}. Se aplica solo esta noche (12:00 am, hora de Caracas); puedes ver el avance abajo, en «Cola nocturna de Grafana».`, true);
      cliCargarCola();
      return true;
    } catch (err) {
      if (cargaId) { try { await apiSend("/clientes/cola/accion", "POST", { carga_id: cargaId, accion: "cancelar" }); } catch (e) { /* nada */ } }
      showMsg(msg, `No se pudo guardar en la cola: ${err.message}. ` + (hechas.length ? `Ya guardadas: ${hechas.join(" · ")}. ` : "") + "Vuelve a intentarlo con el mismo archivo.", false);
      cliCargarCola();
      return false;
    } finally { btn.disabled = false; }
  };

  const ESTADO_COLA = { subiendo: "Subiendo", pendiente: "Esperando la noche", espera_confirmacion: "Espera tu confirmación", lista: "Aplicada", error: "Descartada", cancelada: "Cancelada" };
  async function cliCargarCola() {
    const cont = el("cli_cola"); if (!cont) return;
    try {
      const d = await apiGet("/clientes/cola/estado");
      const filas = d.cargas.map((c) => {
        const avance = c.estado === "lista" ? "100 %" : c.total_chunks ? Math.min(100, Math.round(100 * c.sig / c.total_chunks)) + " %" : "—";
        const cambios = `+${formatearMiles(c.nuevas)} nuevos` + (c.cambiadas ? `, ${formatearMiles(c.cambiadas)} actualizados` : "") + (c.estado === "lista" && c.bajas ? `, ${formatearMiles(c.bajas)} bajas` : "");
        let accion = "";
        if (c.estado === "espera_confirmacion") accion = `<span class="hint">Deja fuera a ${formatearMiles(c.bajas)} de ${formatearMiles(c.total_base)} clientes.</span> <button type="button" data-cola="revisar_bajas" data-id="${c.carga_id}" data-suc="${esc(c.sucursal)}" data-bajas="${c.bajas}" data-total="${c.total_base}">Responder bajas</button> <button type="button" data-cola="cancelar" data-id="${c.carga_id}">Cancelar carga</button>`;
        else if (c.estado === "pendiente") accion = `<button type="button" data-cola="cancelar" data-id="${c.carga_id}">Cancelar</button>`;
        else if (c.error) accion = `<span class="hint">${esc(c.error)}</span>`;
        return `<tr><td>${esc(c.sucursal)}</td><td>${esc(c.archivo || "")}</td><td>${ESTADO_COLA[c.estado] || c.estado}</td><td>${avance}</td><td>${cambios}</td><td>${accion}</td></tr>`;
      }).join("");
      const hayPend = d.cargas.some((c) => c.estado === "pendiente");
      cont.innerHTML = (filas ? `<table class="tabla"><thead><tr><th>Sucursal</th><th>Archivo</th><th>Estado</th><th>Avance</th><th>Cambios</th><th></th></tr></thead><tbody>${filas}</tbody></table>` : `<p class="hint">No hay archivos en la cola.</p>`) +
        `<p class="hint">Hoy la cola ha escrito ${formatearMiles(d.usado_noche)} de ${formatearMiles(d.tope_noche)} cambios (quedan ${formatearMiles(d.quedan)}).` + (d.cron_configurado ? "" : ` <strong>Aún no está configurado el proceso automático de la noche (CRON_TOKEN): mientras tanto usa «Procesar ahora».</strong>`) + `</p>` +
        (hayPend ? `<button type="button" id="cli_cola_ahora">Procesar ahora</button> <span id="cli_cola_msg" class="hint"></span>` : "");
      const ahora = el("cli_cola_ahora");
      if (ahora) ahora.addEventListener("click", cliProcesarCola);
    } catch (e) { cont.textContent = ""; }
  }
  async function cliProcesarCola() {
    const b = el("cli_cola_ahora"), m = el("cli_cola_msg"); b.disabled = true;
    try {
      for (let i = 0; i < 2000; i++) {
        const r = await apiSend("/clientes/cola/procesar", "POST", {});
        if (m) m.textContent = r.sucursal ? `${r.sucursal}: trozo ${r.sig || 0} de ${r.total_chunks || "?"}` : "";
        if (!r.seguir) { if (m) m.textContent = r.motivo === "sin_cupo" ? "Se acabó el cupo de cambios de hoy; continúa mañana." : "Listo."; break; }
        if (r.motivo === "espera_confirmacion") { await cliCargarCola(); if (el("cli_cola_msg")) el("cli_cola_msg").textContent = "Una carga espera tu confirmación de bajas."; }
      }
    } catch (e) { if (m) m.textContent = "Se detuvo: " + e.message; }
    cliCargarCola(); cliCargarBases();
  }
  document.addEventListener("click", async (ev) => {
    const t = ev.target.closest && ev.target.closest("[data-cola]"); if (!t) return;
    const accion = t.dataset.cola, id = Number(t.dataset.id);
    if (accion === "revisar_bajas") {
      const eliminar = await confirmarBajasModal(t.dataset.suc, Number(t.dataset.bajas), Number(t.dataset.total));
      t.disabled = true;
      try { await apiSend("/clientes/cola/accion", "POST", { carga_id: id, accion: eliminar ? "confirmar" : "omitir_bajas" }); } catch (e) { alert(e.message); }
      cliCargarCola(); cliCargarBases();
      return;
    }
    if (accion === "cancelar" && !confirm("¿Cancelar esta carga? La base de la sucursal queda como estaba (lo ya aplicado no se deshace).")) return;
    t.disabled = true;
    try { await apiSend("/clientes/cola/accion", "POST", { carga_id: id, accion }); } catch (e) { alert(e.message); }
    cliCargarCola();
  });
  window.cliCargarCola = cliCargarCola;

  const cliCargarGrafana = async () => {
    const msg = el("cli_msg_carga"), btn = el("cli_btn_cargar");
    if (!cliAnalisis) return showMsg(msg, "Analiza primero el archivo.", false);
    const a = cliAnalisis;
    if (!a.filas.length || a.filas.some((f) => !f.sucursal)) return showMsg(msg, "El archivo no tiene clientes con sucursal: no se puede cargar.", false);
    const grupos = new Map();
    a.filas.forEach((f) => { if (!grupos.has(f.sucursal)) grupos.set(f.sucursal, []); grupos.get(f.sucursal).push(f); });
    const lista = [...grupos.entries()];
    if (el("cli_encolar") && el("cli_encolar").checked) return cliEncolarGrafana(lista, a);
    const eliminarFaltantes = !!(el("cli_eliminar_faltantes") && el("cli_eliminar_faltantes").checked);
    let uso = null; try { uso = await apiGet("/clientes/uso-hoy"); } catch (e) { /* si falla, se confirma sin el dato */ }
    const lineaUso = uso
      ? `\n\nHoy llevas ${formatearMiles(uso.usado)} de ${formatearMiles(uso.tope)} cambios (quedan ${formatearMiles(uso.quedan)}). Este archivo escribe como máximo ${formatearMiles(a.filas.length)} (los clientes que ya estén iguales en la base no cuentan).` +
        (uso.usado + a.filas.length > uso.tope ? ` Con este archivo podrías pasar el límite: la carga se detiene al llegar y continúas mañana subiendo el MISMO archivo.` : "") +
        ` El contador se reinicia a las 8:00 pm (hora de Caracas).`
      : "";
    if (!confirm(`Se actualizará la base de ${lista.length} sucursal(es) con este archivo (${formatearMiles(a.filas.length)} clientes): ${lista.map(([n]) => n.toUpperCase()).join(", ")}.\n\nSolo se escribe lo que cambió. Máximo ${formatearMiles(CLI_TOPE_DIA)} cambios por día (límite del plan gratuito).${lineaUso}\n\n¿Continuar?`)) return;
    btn.disabled = true;
    const hechas = [], conflictos = [];
    let cargaId = null, cambiosHoy = 0, tope = false;
    try {
      for (let g = 0; g < lista.length && !tope; g++) {
        const [sucursal, filas] = lista[g];
        const etiqueta = `Sucursal ${g + 1} de ${lista.length} (${sucursal})`;
        const ini = await apiSend("/clientes/carga/iniciar", "POST", {
          sucursal, archivo: cliNombreArchivo, fecha_base: cliFechaBase, filas_leidas: filas.length, filas_descartadas: 0,
        });
        cargaId = ini.carga_id;
        if (ini.usado_hoy > cambiosHoy) cambiosHoy = ini.usado_hoy;   // lo que ya se cargó hoy cuenta para el tope
        const lotes = []; for (let i = 0; i < filas.length; i += CLI_LOTE) lotes.push(filas.slice(i, i + CLI_LOTE));
        let siguiente = 0, revisadas = 0;
        const t = { nuevas: 0, cambiadas: 0, existentes: 0 };
        const trabajador = async () => {
          while (siguiente < lotes.length && !tope) {
            const mio = lotes[siguiente++];
            const r = await apiSend("/clientes/carga/lote", "POST", { carga_id: cargaId, filas: mio });
            t.nuevas += r.nuevas; t.cambiadas += r.cambiadas; t.existentes += r.existentes;
            (r.conflictos || []).forEach((x) => conflictos.push(x));
            cambiosHoy += r.nuevas + r.cambiadas; revisadas += mio.length;
            if (cambiosHoy >= CLI_TOPE_DIA) tope = true;
            showMsg(msg, `${etiqueta}: revisadas ${formatearMiles(revisadas)} de ${formatearMiles(filas.length)} · cambios hoy: ${formatearMiles(cambiosHoy)} de ${formatearMiles(CLI_TOPE_DIA)}`, true);
          }
        };
        await Promise.all(Array.from({ length: Math.min(CLI_PARALELO, lotes.length) }, trabajador));
        const completa = !tope && revisadas >= filas.length;
        const cuerpo = {
          carga_id: cargaId,
          ...t,
          completa,
          eliminar_faltantes: eliminarFaltantes,
          claves: completa && eliminarFaltantes ? filas.map(cliCuenta).filter(Boolean) : undefined,
          claves_tipo: "cuenta",
        };
        let fin = await apiSend("/clientes/carga/finalizar", "POST", cuerpo);
        if (fin.requiere_confirmacion) {
          const eliminar = await confirmarBajasModal(sucursal, fin.bajas, fin.total);
          fin = await apiSend("/clientes/carga/finalizar", "POST", {
            ...cuerpo,
            eliminar_faltantes: eliminar,
            confirmar_bajas: eliminar,
            claves: eliminar ? cuerpo.claves : undefined,
          });
        }
        cargaId = null;
        hechas.push(`${fin.sucursal}: +${formatearMiles(t.nuevas)} nuevos${t.cambiadas ? `, ${formatearMiles(t.cambiadas)} actualizados` : ""}${fin.bajas ? `, ${formatearMiles(fin.bajas)} bajas` : ""} (total ${formatearMiles(fin.filas)})`);
      }
      el("cli_archivo").value = ""; el("cli_preview").classList.add("hidden");
      const dups = [...a.duplicadas, ...conflictos.map((c) => ({ serial: c.serial, conservada: c.conservada, descartadas: [c.descartada] }))];
      cliMostrarDuplicadas(dups, conflictos.length ? "(del archivo y contra otras sucursales ya cargadas)" : "del archivo");
      if (tope) {
        showMsg(msg, `Se llegó al tope de hoy (${formatearMiles(cambiosHoy)} cambios). ${hechas.join(" · ")}. MAÑANA vuelve a subir el MISMO archivo: continúa donde quedó (lo ya cargado se salta y las bajas se aplican al terminar).`, true);
      } else {
        showMsg(msg, `Base actualizada al ${fmtFecha(cliFechaBase)}. ${hechas.join(" · ")}.`, true);
        cliAnalisis = null;
      }
      cliCargarBases();
      return !tope;
    } catch (err) {
      if (cargaId) { try { await apiSend("/clientes/carga/abortar", "POST", { carga_id: cargaId }); } catch (e) { /* nada */ } }
      showMsg(msg, `La carga se detuvo: ${err.message}. Lo ya cargado quedó guardado (no se pierde). ` + (hechas.length ? `Ya terminadas: ${hechas.join(" · ")}. ` : "") + "Si es el límite diario de Cloudflare, vuelve a subir el MISMO archivo mañana: continúa donde quedó.", false);
      cliCargarBases();
    } finally { btn.disabled = false; }
  };
  el("cli_btn_cargar").addEventListener("click", cliCargarGrafana); window.cliCargarGrafana = cliCargarGrafana;
}

if (typeof window !== "undefined") {
  window.cliTicketsSesion = window.cliTicketsSesion || new Set();
}
function cliExportarExcel(datos, hoja, archivo, camposTexto = ["Nro. de contrato", "Número de ticket", "Serial ONU"]) {
  const ws = XLSX.utils.json_to_sheet(datos);
  if (datos.length && ws["!ref"]) {
    const headers = Object.keys(datos[0]);
    const idxs = camposTexto.map((h) => headers.indexOf(h)).filter((i) => i >= 0);
    for (let r = 1; r <= datos.length; r++) {
      for (const c of idxs) {
        const addr = XLSX.utils.encode_cell({ r, c });
        if (ws[addr]) { ws[addr].t = "s"; ws[addr].v = String(ws[addr].v ?? ""); ws[addr].z = "@"; }
      }
    }
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, hoja);
  XLSX.writeFile(wb, archivo);
}

// ---------------- Auditoría SmartOLT (UI) ----------------
if (typeof document !== "undefined" && document.getElementById("cli_aud_archivo")) {
  const LOTE_AUD = 800;
  const REPO_STORAGE_KEY = "cli_ticket_smartolt_repo_v1";
  let audAnalisis = null, audNombre = "", audMeta = null, audTicket = null, audTicketOrigen = null, audLote = [];
  let audIdentificadosAcum = [];
  let repoMapeos = [], repoNombreArchivo = "";
  const el = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmt = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || ""); return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : (iso || ""); };
  const NOMBRE_METODO = { serial: "serial (SN)", contact: "Contact = cuenta", cuenta_en_name: "cuenta en Name", cedula_en_name: "cédula en Name", nombre: "nombre exacto único" };
  async function cliVerificarRelacionOlts(listaOlts) {
    const res = { texto: "—", advertencias: [] };
    try {
      const data = await apiGet("/clientes/relacion-olt");
      const mapaOlts = new Map((data.olts_detectadas || []).map((o) => [String(o.olt || "").toUpperCase(), o]));
      const mapaSucs = new Map((data.sucursales || []).map((s) => [String(s.sucursal || "").toUpperCase(), s]));
      const norm = (v) => String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/\s+/g, " ").trim();
      const sucsByNorm = new Map((data.sucursales || []).map((s) => [norm(s.sucursal), s]));
      const sucsDetectadas = new Set();

      for (const raw of listaOlts) {
        const olt = String(raw || "").trim().toUpperCase();
        if (!olt) continue;
        const info = mapaOlts.get(olt);
        const sucs = info && info.sucursales ? info.sucursales : [];
        if (!sucs.length) {
          res.advertencias.push(`La OLT ${olt} no tiene sucursal asignada en Administración › Relación Sucursales - OLT (sus ONUs no se cruzarán).`);
        } else {
          sucs.forEach((s) => {
            sucsDetectadas.add(s);
            const infoSuc = mapaSucs.get(s.toUpperCase()) || sucsByNorm.get(norm(s));
            if (!infoSuc || !infoSuc.tiene_base) {
              res.advertencias.push(`La sucursal "${s}" (asignada a ${olt}) todavía no tiene base de Grafana cargada.`);
            }
          });
        }
      }
      res.texto = sucsDetectadas.size ? [...sucsDetectadas].join(", ") : "Sin sucursal asignada";
    } catch (e) {
      res.texto = "No se pudo consultar la relación";
    }
    return res;
  }
  function guardarRepoStorage() {
    try {
      if (!repoMapeos.length) localStorage.removeItem(REPO_STORAGE_KEY);
      else localStorage.setItem(REPO_STORAGE_KEY, JSON.stringify({ archivo: repoNombreArchivo, mapeos: repoMapeos }));
    } catch (e) {}
  }

  function renderRepoEstado(avisoExtra = null) {
    const box = el("cli_ticket_repo_estado");
    const btnLimpiar = el("cli_ticket_repo_limpiar");
    if (!box) return;
    if (btnLimpiar) btnLimpiar.classList.toggle("hidden", !repoMapeos.length);
    if (!repoMapeos.length && !avisoExtra) {
      box.innerHTML = `<span class="hint">Sin repositorio Excel cargado. Si no subes ninguno, se te preguntará el ticket archivo por archivo.</span>`;
      return;
    }
    const avisoHtml = avisoExtra ? `<div class="msg ${avisoExtra.ok ? "ok" : "error"}" style="margin-top:6px;">${esc(avisoExtra.texto)}</div>` : "";
    if (!repoMapeos.length) {
      box.innerHTML = avisoHtml;
      return;
    }
    const filasPrev = repoMapeos.slice(0, 50).map((m) =>
      `<tr><td>${esc(m.ticket)}</td><td class="col-mono" style="word-break:break-all;">${esc(m.smartolt)}</td></tr>`
    ).join("");
    box.innerHTML = `${avisoHtml}
      <div class="cli-repo-resumen">
        <strong>${formatearMiles(repoMapeos.length)} mapeo(s) activos</strong>${repoNombreArchivo ? ` <small>(${esc(repoNombreArchivo)})</small>` : ""}
      </div>
      <details class="cli-repo-detalles">
        <summary>Ver mapeos declarados (${formatearMiles(repoMapeos.length)})</summary>
        <div class="table-scroll" style="max-height:180px;margin-top:6px;">
          <table class="rows-table" style="margin:0;">
            <thead><tr><th>Ticket</th><th>SmartOLT</th></tr></thead>
            <tbody>${filasPrev}${repoMapeos.length > 50 ? `<tr><td colspan="2" class="hint">… y ${formatearMiles(repoMapeos.length - 50)} más</td></tr>` : ""}</tbody>
          </table>
        </div>
      </details>`;
  }

  function cargarRepoStorage() {
    try {
      const raw = localStorage.getItem(REPO_STORAGE_KEY);
      if (!raw) { renderRepoEstado(); return; }
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.mapeos) && parsed.mapeos.length) {
        repoMapeos = parsed.mapeos;
        repoNombreArchivo = String(parsed.archivo || "");
      }
    } catch (e) {}
    renderRepoEstado();
  }

  const inpRepo = el("cli_ticket_repo_archivo");
  if (inpRepo) {
    inpRepo.addEventListener("change", async () => {
      const f = inpRepo.files && inpRepo.files[0];
      if (!f) return;
      try {
        if (typeof XLSX === "undefined") throw new Error("El lector de Excel (XLSX) aún no cargó.");
        const buf = new Uint8Array(await f.arrayBuffer());
        const res = cliParsearRepositorioTicketsBuffer(buf, XLSX);
        if (!res.mapeos.length) {
          const det = res.invalidas.length ? ` (${res.invalidas.length} fila(s) inválidas: ${res.invalidas[0].motivo})` : "";
          throw new Error(`No se encontraron filas válidas en el archivo.${det}`);
        }
        repoMapeos = res.mapeos;
        repoNombreArchivo = f.name;
        guardarRepoStorage();
        const avisos = [];
        if (res.invalidas.length) avisos.push(`${res.invalidas.length} fila(s) ignoradas por datos inválidos`);
        if (res.duplicados) avisos.push(`${res.duplicados} SmartOLT repetido(s) (se tomó la última fila)`);
        renderRepoEstado({
          ok: true,
          texto: `Repositorio cargado: ${formatearMiles(repoMapeos.length)} mapeo(s) Ticket ↔ SmartOLT` + (avisos.length ? ` (${avisos.join(" · ")})` : "") + ".",
        });
      } catch (err) {
        renderRepoEstado({ ok: false, texto: err.message });
      }
    });
  }

  const btnPlantillaRepo = el("cli_ticket_repo_plantilla");
  if (btnPlantillaRepo) {
    btnPlantillaRepo.addEventListener("click", () => {
      if (typeof XLSX === "undefined") return;
      const ws = XLSX.utils.aoa_to_sheet([
        ["Ticket", "SmartOLT"],
        ["123456", "SmartOLT_oltid_58_board_6_port_11_status_los_onus_list_2026-10-19_22_01_26.470019.csv"],
      ]);
      ws["!cols"] = [{ wch: 16 }, { wch: 74 }];
      const addrT = XLSX.utils.encode_cell({ r: 1, c: 0 });
      if (ws[addrT]) { ws[addrT].t = "s"; ws[addrT].z = "@"; }
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Tickets_SmartOLT");
      XLSX.writeFile(wb, "plantilla_tickets_smartolt.xlsx");
    });
  }

  const btnLimpiarRepo = el("cli_ticket_repo_limpiar");
  if (btnLimpiarRepo) {
    btnLimpiarRepo.addEventListener("click", () => {
      repoMapeos = [];
      repoNombreArchivo = "";
      if (inpRepo) inpRepo.value = "";
      guardarRepoStorage();
      renderRepoEstado({ ok: true, texto: "Repositorio limpiado." });
    });
  }
  cargarRepoStorage();

  let ultimosGruposTickets = [];
  function descargarExcelsPorTicket(identificados, ticketsSinCruce = []) {
    const grupos = cliAgruparIdentificadosPorTicket(identificados);
    ultimosGruposTickets = grupos;
    grupos.forEach((g, idx) => {
      setTimeout(() => {
        cliExportarExcel(
          g.filas,
          "Usuarios identificados",
          g.archivo,
          ["Número de ticket", "Nro. de contrato", "Cédula", "Teléfono", "Teléfono oficina", "Serial ONU"]
        );
      }, idx * 280);
    });
    const sinUsuarios = ticketsSinCruce.filter((t) => t && !grupos.some((g) => g.ticket === t));
    if (!grupos.length && !sinUsuarios.length) return "";
    const botones = grupos.map((g, i) =>
      `<button type="button" class="btn-secondary cli-descargar-ticket" data-idx="${i}">Descargar ${esc(g.archivo)} (${formatearMiles(g.total)} usuario${g.total === 1 ? "" : "s"})</button>`
    ).join("");
    const notaSin = sinUsuarios.length
      ? `<p class="hint" style="margin:6px 0 0;">Ticket(s) sin usuarios identificados en el cruce: ${sinUsuarios.map(esc).join(", ")}.</p>`
      : "";
    return `<div class="cli-aviso-tickets" style="margin-top:12px;">
      <h4>Archivos Excel generados por ticket (${grupos.length})</h4>
      ${grupos.length ? `<p class="hint" style="margin:4px 0 8px;">Se inició la descarga automática de un archivo Excel por cada ticket identificado (nombrado con el número de ticket). También puedes descargarlos individualmente aquí:</p><div class="cli-descargas-tickets">${botones}</div>` : ""}
      ${notaSin}
    </div>`;
  }

  document.addEventListener("click", (ev) => {
    const btn = ev.target.closest && ev.target.closest(".cli-descargar-ticket");
    if (!btn) return;
    const g = ultimosGruposTickets[Number(btn.dataset.idx)];
    if (!g) return;
    cliExportarExcel(
      g.filas,
      "Usuarios identificados",
      g.archivo,
      ["Número de ticket", "Nro. de contrato", "Cédula", "Teléfono", "Teléfono oficina", "Serial ONU"]
    );
  });

  function pedirTicketSmartolt({ nombre, onus, indice, total }) {
    return new Promise((resolve) => {
      const est = cliResumenEstructuraSmartolt(onus);
      const bloques = est.map((g) => {
        const items = g.tarjetas.map((t) => {
          const p = t.puertos.length ? `Puerto${t.puertos.length === 1 ? "" : "s"} ${t.puertos.join(", ")}` : "Sin puertos";
          const lbl = t.tarjeta === "(Sin tarjeta)" ? t.tarjeta : `Tarjeta ${t.tarjeta}`;
          return `<li><strong>${esc(lbl)}:</strong> ${esc(p)}</li>`;
        }).join("");
        return `<div class="smo-tkt-olt">OLT: ${esc(g.olt)} <small>(${formatearMiles(g.onus)} ONUs)</small></div>` +
          `<ul class="smo-tkt-tarjetas">${items}</ul>`;
      }).join("");

      const ov = document.createElement("div");
      ov.className = "modal-overlay";
      ov.innerHTML = `<div class="modal-box smo-tkt-modal" role="dialog" aria-modal="true">
        ${total > 1 ? `<div class="smo-tkt-paso">Archivo ${indice} de ${total}</div>` : ""}
        <h3>Asociar carga de Smart OLT</h3>
        <div class="smo-tkt-archivo">${esc(nombre)}</div>
        <div class="smo-tkt-resumen">
          ${est.length > 1 ? `<p class="hint" style="margin:0 0 8px;">Se detectaron varias OLTs en este archivo: el mismo número de ticket aplicará a todo el archivo.</p>` : ""}
          ${bloques}
        </div>
        <p class="smo-tkt-pregunta">¿Deseas vincular esta carga a un número de ticket?</p>
        <div class="field">
          <label for="smo_tkt_input">Número de ticket <small>(solo dígitos 0-9)</small></label>
          <input id="smo_tkt_input" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="Ej. 123456" />
        </div>
        <div id="smo_tkt_msg" class="msg"></div>
        <div class="modal-botones">
          <button type="button" class="btn-secondary" id="smo_tkt_omitir">Omitir / Sin ticket</button>
          <button type="button" class="btn-primary" id="smo_tkt_asociar" disabled>Asociar y continuar</button>
        </div>
      </div>`;
      document.body.appendChild(ov);

      const inp = ov.querySelector("#smo_tkt_input");
      const msg = ov.querySelector("#smo_tkt_msg");
      const btnAsoc = ov.querySelector("#smo_tkt_asociar");
      const btnOmitir = ov.querySelector("#smo_tkt_omitir");

      const aviso = (texto) => { msg.className = "msg error"; msg.textContent = texto; };
      const limpiarAviso = () => { msg.className = "msg"; msg.textContent = ""; };
      const sync = () => { btnAsoc.disabled = !/^[0-9]+$/.test(inp.value); };

      inp.addEventListener("beforeinput", (e) => {
        if (e.data && /\D/.test(e.data)) {
          e.preventDefault();
          aviso("Solo se permiten dígitos del 0 al 9.");
        }
      });
      inp.addEventListener("paste", (e) => {
        e.preventDefault();
        const raw = (e.clipboardData || window.clipboardData).getData("text") || "";
        const digitos = raw.replace(/\D+/g, "");
        if (!digitos) {
          aviso("El texto pegado no contiene dígitos (0-9).");
          return;
        }
        const s = inp.selectionStart ?? inp.value.length;
        const fin = inp.selectionEnd ?? inp.value.length;
        inp.setRangeText(digitos, s, fin, "end");
        if (digitos !== raw) aviso("Se limpiaron caracteres no numéricos; solo se permiten dígitos (0-9).");
        else limpiarAviso();
        sync();
      });
      inp.addEventListener("input", () => {
        const limpio = inp.value.replace(/\D+/g, "");
        if (limpio !== inp.value) {
          inp.value = limpio;
          aviso("Solo se permiten dígitos del 0 al 9.");
        } else {
          limpiarAviso();
        }
        sync();
      });
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (/^[0-9]+$/.test(inp.value)) btnAsoc.click();
          else aviso("Ingresa un número de ticket (solo dígitos) o pulsa «Omitir / Sin ticket».");
        }
      });

      const cerrar = (ticket) => {
        if (ticket && window.cliTicketsSesion) window.cliTicketsSesion.add(ticket);
        ov.remove();
        resolve({ ticket });
      };
      btnAsoc.addEventListener("click", () => {
        const v = inp.value;
        if (!/^[0-9]+$/.test(v)) {
          aviso("Ingresa un número de ticket válido (solo dígitos 0-9) o pulsa «Omitir / Sin ticket».");
          inp.focus();
          return;
        }
        cerrar(v);
      });
      btnOmitir.addEventListener("click", () => cerrar(null));
      inp.focus();
    });
  }

  function pintarResumen(r, info, avisos) {
    const m = r.metodos || {};
    const porMetodo = Object.keys(NOMBRE_METODO).filter((k) => m[k]).map((k) => `${NOMBRE_METODO[k]}: ${m[k]}`).join(" · ") || "—";
    el("cli_aud_resultado").innerHTML = `
      <h4>Resultado: ${esc(info.olt)}${info.tarjeta ? (String(info.tarjeta).includes(",") ? " · tarjetas " : " · tarjeta ") + String(info.tarjeta).replace(/,/g, ", ") : ""}${info.puerto ? (String(info.puerto).includes(",") ? " · puertos " : " · puerto ") + String(info.puerto).replace(/,/g, ", ") : ""} · auditoría del ${fmt(info.fecha_local)}${info.ticket ? ` · Ticket ${esc(info.ticket)}` : " · Sin ticket"}</h4>
      ${(avisos || []).map((a) => `<p class="msg error">${esc(a)}</p>`).join("")}
      <div class="kv">
        <div><span>ONUs en el archivo:</span> <strong>${r.total}</strong></div>
        <div><span>Cruzadas con un cliente:</span> <strong>${r.cruzadas} de ${r.total}</strong> <small>(${r.cruzadas_activas} con contrato activo)</small></div>
        <div><span>Por método:</span> <strong>${porMetodo}</strong></div>
        <div><span>Afectadas por falla (LOS / Offline):</span> <strong>${r.falla}</strong></div>
        <div><span>Sin electricidad (Power fail):</span> <strong>${r.powerfail}</strong></div>
        <div><span>Online:</span> <strong>${r.online}</strong>${r.otro ? ` <small>· otros estados: ${r.otro}</small>` : ""}</div>
        <div><span>ONUs sin cruzar:</span> <strong>${r.sin_cruzar}</strong> <small>(${r.falla_sin_cruzar} de ellas en falla)</small></div>
      </div>
      ${r.sin_cruzar_lista && r.sin_cruzar_lista.length ? `<details><summary>Ver ONUs sin cruzar (primeras ${r.sin_cruzar_lista.length})</summary>
        <table class="rows-table"><thead><tr><th>SN</th><th>Name</th><th>Contact</th><th>Estado</th><th>Tarjeta</th><th>Puerto</th><th>Último cambio</th></tr></thead><tbody>${
          r.sin_cruzar_lista.map((o) => `<tr><td>${esc(o.sn)}</td><td>${esc(o.name_smartolt)}</td><td>${esc(o.contact)}</td><td>${esc(o.status)}</td><td>${o.tarjeta ?? ""}</td><td>${o.puerto ?? ""}</td><td>${fmt(o.last_status_change)}</td></tr>`).join("")}</tbody></table></details>` : ""}`;
  }

  async function cargarAuditorias() {
    const cont = el("cli_auditorias");
    try {
      const d = await apiGet("/clientes/auditorias");
      cont.innerHTML = d.auditorias.length
        ? `<table class="rows-table"><thead><tr><th>Fecha de auditoría</th><th>Ticket</th><th>OLT</th><th>Tarj.</th><th>Puerto</th><th>ONUs</th><th>Subida por</th></tr></thead><tbody>${
          d.auditorias.map((a) => `<tr><td>${fmt(a.fecha_auditoria_local)}</td><td>${a.ticket ? esc(a.ticket) : "—"}</td><td>${esc(a.olt_nombre)}</td><td>${a.tarjeta ?? "—"}</td><td>${a.puerto ?? "—"}</td><td>${formatearMiles(a.total_onus)}</td><td>${esc(a.usuario)}</td></tr>`).join("")}</tbody></table>`
        : '<p class="hint">Todavía no hay auditorías cargadas.</p>';
    } catch (err) { cont.innerHTML = `<p class="msg error">${esc(err.message)}</p>`; }
  }
  window.cliCargarAuditorias = () => { cargarAuditorias(); };

  async function recruzar(id, btn) {
    const msg = el("cli_aud_msg_carga");
    btn.disabled = true;
    try {
      let desde = 0, hechas = 0, r;
      for (;;) {
        r = await apiSend("/clientes/auditoria/recruzar", "POST", { auditoria_id: id, desde_id: desde });
        if (r.siguiente === null) break;
        desde = r.siguiente; hechas += r.procesadas;
        showMsg(msg, `Re-cruzando… ${hechas} ONUs`, true);
      }
      showMsg(msg, `Auditoría re-cruzada con las bases actuales: ${r.resumen.cruzadas} de ${r.resumen.total} ONUs cruzadas.`, true);
      pintarResumen(r.resumen, { olt: "Re-cruce", fecha_local: "" }, []);
      cargarAuditorias();
    } catch (err) { showMsg(msg, err.message, false); } finally { btn.disabled = false; }
  }

  const audAnalizar = async () => {
    const msg = el("cli_aud_msg_analisis");
    el("cli_aud_preview").classList.add("hidden"); el("cli_aud_resultado").innerHTML = ""; el("cli_aud_lote").innerHTML = "";
    audLote = []; audAnalisis = null; audTicket = null; audTicketOrigen = null; audIdentificadosAcum = [];
    const archivos = Array.from(el("cli_aud_archivo").files);
    if (!archivos.length) return showMsg(msg, "Elige primero el archivo CSV de SmartOLT.", false);
    if (archivos.length > 1) return audAnalizarVarios(archivos, msg);
    el("cli_aud_fecha").closest(".field").classList.remove("hidden");
    const f = archivos[0];
    try {
      const a = cliParsearAuditoria(cliDecodificar(new Uint8Array(await f.arrayBuffer())));
      if (!a.onus.length) throw new Error("El archivo no trae ninguna ONU legible.");
      const meta = cliParsearNombreSmartolt(f.name);
      if (!meta) throw new Error("El nombre del archivo no tiene el formato de SmartOLT (SmartOLT_oltid_…_onus_list_AAAA-MM-DD_HH_MM_SS…). No se puede saber la hora de la auditoría.");
      const matchRepo = cliBuscarTicketEnRepositorio(f.name, repoMapeos);
      let ticketElegido = null;
      if (matchRepo) {
        ticketElegido = matchRepo.ticket;
        audTicketOrigen = "repositorio";
        if (window.cliTicketsSesion) window.cliTicketsSesion.add(ticketElegido);
      } else {
        const tkt = await pedirTicketSmartolt({ nombre: f.name, onus: a.onus, indice: 1, total: 1 });
        ticketElegido = tkt.ticket;
        audTicketOrigen = ticketElegido ? "manual" : null;
      }
      audAnalisis = a; audNombre = f.name; audMeta = meta; audTicket = ticketElegido;
      const olts = Object.entries(a.olts).sort((x, y) => y[1] - x[1]);
      el("cli_aud_olt").textContent = olts.map(([o, n]) => `${o} (${n})`).join(", ");
      const relInfo = await cliVerificarRelacionOlts(olts.map(([o]) => o));
      if (el("cli_aud_sucursales")) el("cli_aud_sucursales").textContent = relInfo.texto;
      const nCientS = a.onus.filter((x) => cliSerialEsCientifico(x.sn)).length;
      const avisosRel = relInfo.advertencias.length ? " " + relInfo.advertencias.join(" ") : "";
      el("cli_aud_aviso_olt").textContent = (olts.length > 1 ? "Ojo: el archivo trae más de una OLT. " : "") + (nCientS ? `Ojo: ${nCientS} serial(es) venían en notación científica; se convirtieron a número completo, pero si Excel los redondeó pueden estar incompletos.` : "") + avisosRel;
      el("cli_aud_filtro").textContent = `${meta.tarjetaTxt ? (meta.tarjetaTxt.includes(",") ? "tarjetas " : "tarjeta ") + meta.tarjetaTxt.replace(/,/g, ", ") : "toda la OLT"}${meta.puertoTxt ? (meta.puertoTxt.includes(",") ? ", puertos " : ", puerto ") + meta.puertoTxt.replace(/,/g, ", ") : ""}${meta.estado ? ", estado " + meta.estado : ""}`;
      el("cli_aud_onus").textContent = `${a.onus.length}${a.malformadas.length ? " (+" + a.malformadas.length + " filas mal formadas descartadas)" : ""}`;
      el("cli_aud_estados").textContent = Object.entries(a.estados).map(([k, v]) => `${k}: ${v}`).join(" · ");
      el("cli_aud_utc").textContent = fmt(meta.utc) + " (UTC)";
      el("cli_aud_ticket").textContent = audTicket
        ? `${audTicket}${audTicketOrigen === "repositorio" ? " (del repositorio Excel)" : ""}`
        : "Sin ticket";
      el("cli_aud_fecha").value = meta.local.slice(0, 16);
      el("cli_aud_preview").classList.remove("hidden");
      if (relInfo.advertencias.length) {
        showMsg(msg, relInfo.advertencias.join(" "), false);
      } else {
        showMsg(msg, audTicketOrigen === "repositorio"
          ? `Archivo analizado. Ticket ${audTicket} asignado automáticamente desde el repositorio Excel. Confirma la carga.`
          : "Archivo analizado. Confirma la hora de la auditoría (hora de Caracas) y carga.", true);
      }
    } catch (err) { showMsg(msg, err.message, false); }
  };
  async function audAnalizarVarios(archivos, msg) {
    const vistos = new Set(), items = [], problemas = [];
    for (let i = 0; i < archivos.length; i++) {
      const f = archivos[i];
      showMsg(msg, `Leyendo archivos… ${i + 1} de ${archivos.length}`, true);
      await pausa2();
      if (vistos.has(f.name)) { problemas.push(`${f.name}: repetido, se ignora`); continue; }
      vistos.add(f.name);
      try {
        const a = cliParsearAuditoria(cliDecodificar(new Uint8Array(await f.arrayBuffer())));
        if (!a.onus.length) throw new Error("no trae ninguna ONU legible");
        const meta = cliParsearNombreSmartolt(f.name);
        if (!meta) throw new Error("el nombre no tiene el formato de SmartOLT");
        const olt = Object.entries(a.olts).sort((x, y) => y[1] - x[1])[0][0];
        items.push({ nombre: f.name, a, meta, olt, ticket: null, ticketOrigen: null });
      } catch (err) { problemas.push(`${f.name}: ${err.message}`); }
    }
    if (!items.length) return showMsg(msg, "Ninguno de los archivos se pudo leer. " + problemas.slice(0, 5).join(" · "), false);
    let yaCargados = 0;
    try {
      const ya = new Set((await apiSend("/clientes/auditoria/existentes", "POST", { archivos: items.map((x) => x.nombre) })).cargados || []);
      yaCargados = items.filter((x) => ya.has(x.nombre)).length;
      for (let i = items.length - 1; i >= 0; i--) if (ya.has(items[i].nombre)) items.splice(i, 1);
    } catch (e) {}
    if (!items.length) { audLote = []; return showMsg(msg, `Los ${yaCargados} archivos ya estaban cargados: no queda nada por subir.`, true); }
    items.sort((x, y) => String(x.meta.utc).localeCompare(String(y.meta.utc)));
    let autoMapeados = 0;
    const pendientesManual = [];
    for (const it of items) {
      const matchRepo = cliBuscarTicketEnRepositorio(it.nombre, repoMapeos);
      if (matchRepo) {
        it.ticket = matchRepo.ticket;
        it.ticketOrigen = "repositorio";
        autoMapeados++;
        if (window.cliTicketsSesion) window.cliTicketsSesion.add(it.ticket);
      } else {
        pendientesManual.push(it);
      }
    }
    for (let i = 0; i < pendientesManual.length; i++) {
      const it = pendientesManual[i];
      const tkt = await pedirTicketSmartolt({ nombre: it.nombre, onus: it.a.onus, indice: i + 1, total: pendientesManual.length });
      it.ticket = tkt.ticket;
      it.ticketOrigen = tkt.ticket ? "manual" : null;
    }
    audLote = items;
    const totalOnus = items.reduce((t, x) => t + x.a.onus.length, 0);
    const olts = new Set();
    items.forEach((x) => Object.keys(x.a.olts || {}).forEach((o) => olts.add(o)));
    const relLote = await cliVerificarRelacionOlts([...olts]);
    const estados = {}; items.forEach((x) => Object.entries(x.a.estados).forEach(([k, v]) => { estados[k] = (estados[k] || 0) + v; }));
    el("cli_aud_olt").textContent = `${olts.size} OLT distinta(s)`; el("cli_aud_aviso_olt").textContent = "";
    if (el("cli_aud_sucursales")) el("cli_aud_sucursales").textContent = relLote.texto;
    el("cli_aud_filtro").textContent = `${items.length} archivos`;
    el("cli_aud_onus").textContent = formatearMiles(totalOnus);
    el("cli_aud_estados").textContent = Object.entries(estados).map(([k, v]) => `${k}: ${formatearMiles(v)}`).join(" · ");
    el("cli_aud_utc").textContent = `${fmt(items[0].meta.utc)} a ${fmt(items[items.length - 1].meta.utc)} (UTC)`;
    el("cli_aud_ticket").textContent = [...new Set(items.map((x) => x.ticket || "Sin ticket"))].join(", ");
    el("cli_aud_fecha").closest(".field").classList.add("hidden");
    el("cli_aud_lote").innerHTML = `<p class="hint">Se cargarán uno por uno, del más antiguo al más reciente, con la hora de Caracas que trae el nombre de cada archivo, en tandas de ${TANDA_AUD} archivos: al terminar cada tanda pulsas «Confirmar y cargar» otra vez.${autoMapeados ? ` <strong>${autoMapeados} archivo(s) con ticket asignado desde el repositorio Excel.</strong>` : ""}</p>` +
      (relLote.advertencias.length ? `<p class="msg error">${relLote.advertencias.map(esc).join(" · ")}</p>` : "") +
      `<div class="table-scroll"><table class="rows-table"><thead><tr><th>Archivo / OLT</th><th>Ticket</th><th>ONUs</th><th>Hora (Caracas)</th></tr></thead><tbody>` +
      items.map((x) => `<tr><td>${esc(x.olt)} <small>${esc(x.nombre.slice(0, 60))}</small></td><td>${x.ticket ? esc(x.ticket) + (x.ticketOrigen === "repositorio" ? ' <span class="badge">Excel</span>' : "") : "Sin ticket"}</td><td>${x.a.onus.length}</td><td>${esc(fmt(x.meta.local))}</td></tr>`).join("") + `</tbody></table></div>` +
      (yaCargados ? `<p class="hint">Se saltan ${yaCargados} archivo(s) que ya estaban cargados.</p>` : "") + (problemas.length ? `<p class="msg error">No se incluyen ${problemas.length} archivo(s): ${problemas.slice(0, 8).map(esc).join(" · ")}${problemas.length > 8 ? " …" : ""}</p>` : "");
    el("cli_aud_preview").classList.remove("hidden");
    showMsg(msg, `${items.length} archivos por cargar (${formatearMiles(totalOnus)} ONUs)${autoMapeados ? `, ${autoMapeados} mapeado(s) desde Excel` : ""}${yaCargados ? `, ${yaCargados} ya estaban cargados` : ""}. Revisa y confirma la carga.`, true);
  }
  const pausa2 = () => new Promise((r) => setTimeout(r, 0));
  el("cli_aud_btn_analizar").addEventListener("click", audAnalizar); window.cliAnalizarAuditoria = audAnalizar;

  const SVG_OJO = `<svg viewBox="0 0 120 100" width="84" height="70" aria-hidden="true"><defs><linearGradient id="gOjo" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFC83A"/><stop offset="1" stop-color="#F29A00"/></linearGradient></defs><path d="M6 46C26 14 94 14 114 46C94 78 26 78 6 46Z" fill="url(#gOjo)"/><ellipse cx="58" cy="46" rx="30" ry="25" fill="#fff"/><circle cx="58" cy="46" r="16" fill="#F5A300"/><circle cx="58" cy="46" r="10" fill="#1d1d1d"/><circle cx="54" cy="42" r="3" fill="#fff" opacity=".6"/><path d="M84 58L110 100H58Z" fill="#E8503A" stroke="#E8503A" stroke-width="6" stroke-linejoin="round"/><path d="M84 66L102 95H66Z" fill="#fff" stroke="#fff" stroke-width="2" stroke-linejoin="round"/><rect x="82" y="73" width="4" height="12" rx="2" fill="#E8503A"/><circle cx="84" cy="90" r="2.4" fill="#E8503A"/></svg>`;
  const SVG_LUPA = `<svg viewBox="0 0 64 64" width="46" height="46" aria-hidden="true"><path d="M10 6h26l12 12v34a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4V10a4 4 0 0 1 4-4Z" fill="#fff" stroke="#111" stroke-width="3" stroke-linejoin="round"/><path d="M36 6v10a2 2 0 0 0 2 2h10Z" fill="#FFB84D" stroke="#111" stroke-width="3" stroke-linejoin="round"/><path d="M14 18h14M14 27h22M14 36h16M14 45h12" stroke="#111" stroke-width="3" stroke-linecap="round"/><path d="M47 47l11 11" stroke="#111" stroke-width="9" stroke-linecap="round"/><path d="M47 47l11 11" stroke="#F4645F" stroke-width="4" stroke-linecap="round"/><circle cx="38" cy="38" r="12" fill="#fff" stroke="#111" stroke-width="3"/><circle cx="38" cy="38" r="8" fill="#74D6FF" stroke="#111" stroke-width="2"/></svg>`;
  function confirmarDiferenciaFechas(conteo, nLote) {
    return new Promise((resolve) => {
      const circulo = (color, titulo) => `<span title="${titulo}" style="display:inline-block;width:13px;height:13px;border-radius:50%;background:${color};border:1px solid rgba(0,0,0,.22);vertical-align:-2px;margin:0 2px;"></span>`;
      const partes = [];
      if (conteo.amarillo) partes.push(`<b>${conteo.amarillo}</b> ${conteo.amarillo === 1 ? "sucursal" : "sucursales"} en ${circulo("#EAB308", "Amarillo (2 semanas)")}`);
      if (conteo.naranja) partes.push(`<b>${conteo.naranja}</b> ${partes.length ? "" : (conteo.naranja === 1 ? "sucursal " : "sucursales ")}en ${circulo("#F97316", "Naranja (3 semanas)")}`);
      if (conteo.rojo) partes.push(`<b>${conteo.rojo}</b> ${partes.length ? "" : (conteo.rojo === 1 ? "sucursal " : "sucursales ")}en ${circulo("#DC2626", "Rojo (4+ semanas)")}`);
      const resumen = partes.length > 1 ? partes.slice(0, -1).join(", ") + " y " + partes[partes.length - 1] : partes[0];

      const ov = document.createElement("div");
      ov.className = "modal-overlay";
      ov.innerHTML = `<div class="modal-box modal-dif" role="dialog" aria-modal="true">
        <div class="dif-ojo">${SVG_OJO}</div>
        <div class="dif-bloque">
          <div class="dif-linea2">${SVG_LUPA}<span>Tienes ${resumen}.</span></div>
        </div>
        ${nLote > 1 ? `<p class="hint">Es el primer aviso del lote de ${nLote} archivos: si continúas, no se vuelve a preguntar en los demás.</p>` : ""}
        <p class="dif-pregunta">¿Seguro que quieres proseguir con la carga?</p>
        <div class="modal-botones"><button type="button" class="btn-secondary" id="dif_no">Cancelar</button><button type="button" class="btn-primary" id="dif_si">Sí, continuar</button></div>
      </div>`;
      document.body.appendChild(ov);
      const fin = (v) => { ov.remove(); resolve(v); };
      ov.querySelector("#dif_no").addEventListener("click", () => fin(false));
      ov.querySelector("#dif_si").addEventListener("click", () => fin(true));
      ov.querySelector("#dif_no").focus();
    });
  }
  function mezclarResumenes(dest, src) {
    if (!src) return;
    ["total", "cruzadas", "cruzadas_activas", "sin_cruzar", "falla", "powerfail", "online", "otro", "falla_sin_cruzar"].forEach((k) => {
      dest[k] = (dest[k] || 0) + (src[k] || 0);
    });
    if (src.metodos) {
      Object.entries(src.metodos).forEach(([k, v]) => { dest.metodos[k] = (dest.metodos[k] || 0) + v; });
    }
    if (Array.isArray(src.sin_cruzar_lista) && dest.sin_cruzar_lista.length < 50) {
      const faltan = 50 - dest.sin_cruzar_lista.length;
      dest.sin_cruzar_lista.push(...src.sin_cruzar_lista.slice(0, faltan));
    }
  }

  async function subirAuditoria(it, hora, msg, opts = {}) {
    let audId = null;
    try {
      const ini = await apiSend("/clientes/auditoria/iniciar", "POST", {
        archivo: it.nombre, olt_id_smartolt: it.meta.oltid, olt_nombre: it.olt, olts: Object.keys(it.a.olts || {}), tarjeta: it.meta.tarjeta, puerto: it.meta.puerto,
        estado_filtro: it.meta.estado, fecha_auditoria_utc: it.meta.utc, fecha_auditoria_local: hora.length === 16 ? hora + ":00" : hora, total_onus: it.a.onus.length,
        ticket: it.ticket || null,
      });
      audId = ini.auditoria_id;
      const conteo = { amarillo: 0, naranja: 0, rojo: 0 };
      (ini.bases || []).forEach((b) => {
        const n = cliInfoAntiguedad(b.fecha_base).nivel;
        if (n === "amarillo" || n === "naranja" || n === "rojo") conteo[n]++;
      });
      const hayAlerta = conteo.amarillo + conteo.naranja + conteo.rojo > 0;
      if (hayAlerta && !(opts.acepta && opts.acepta.ok)) {
        if (!(await confirmarDiferenciaFechas(conteo, opts.nLote || 1))) {
          try { await apiSend("/clientes/auditoria/abortar", "POST", { auditoria_id: audId }); } catch (e) {}
          audId = null;
          return null;
        }
        if (opts.acepta) opts.acepta.ok = true;
      }
      const avisos = [];
      let lecturas = 0;
      const identificados = [];
      const resumen = { total: 0, cruzadas: 0, cruzadas_activas: 0, sin_cruzar: 0, falla: 0, powerfail: 0, online: 0, otro: 0, falla_sin_cruzar: 0, metodos: {}, sin_cruzar_lista: [] };

      for (let i = 0; i < it.a.onus.length; i += LOTE_AUD) {
        const rl = await apiSend("/clientes/auditoria/lote", "POST", { auditoria_id: audId, onus: it.a.onus.slice(i, i + LOTE_AUD) });
        lecturas += Number(rl.lecturas || 0);
        if (Array.isArray(rl.identificados)) identificados.push(...rl.identificados);
        mezclarResumenes(resumen, rl.resumen_lote);
        showMsg(msg, `${opts.prefijo || ""}Cruzando… ${Math.min(i + LOTE_AUD, it.a.onus.length)} de ${it.a.onus.length}`, true);
      }
      const fin = await apiSend("/clientes/auditoria/finalizar", "POST", { auditoria_id: audId, esperadas: it.a.onus.length });
      audId = null;
      if (it.ticket && window.cliTicketsSesion) window.cliTicketsSesion.add(it.ticket);
      return { fin, resumen, identificados, avisos, olt: it.olt, lecturas };
    } catch (err) {
      if (audId) { try { await apiSend("/clientes/auditoria/abortar", "POST", { auditoria_id: audId }); } catch (e) {} }
      throw err;
    }
  }

  const TANDA_AUD = 25;
  const audCargarVarios = async () => {
    const msg = el("cli_aud_msg_carga"), btn = el("cli_aud_btn_cargar");
    const todos = audLote.slice(), lote = todos.slice(0, TANDA_AUD), acepta = { ok: false }, filas = [];
    const ticketsEnLote = new Set();
    let hechas = 0, detenido = null;
    btn.disabled = true;
    try {
      for (let i = 0; i < lote.length; i++) {
        const it = lote[i];
        const prefijo = `Archivo ${i + 1} de ${lote.length}${todos.length > lote.length ? ` (tanda de ${todos.length})` : ""} (${it.olt}): `;
        let r;
        try { r = await subirAuditoria(it, it.meta.local.slice(0, 16), msg, { acepta, nLote: lote.length, prefijo }); }
        catch (err) { detenido = `Se detuvo en el archivo ${i + 1} de ${todos.length} (${it.olt}): ${err.message}`; break; }
        if (!r) { detenido = `Cargas canceladas desde el archivo ${i + 1} de ${lote.length}.`; break; }
        hechas++;
        if (it.ticket) ticketsEnLote.add(String(it.ticket));
        if (Array.isArray(r.identificados)) audIdentificadosAcum.push(...r.identificados);
        filas.push(`<tr><td>${esc(it.olt)}</td><td>${it.ticket ? esc(it.ticket) : "—"}</td><td>${r.resumen.total}</td><td>${r.resumen.cruzadas}</td><td>${esc(fmt(r.fin.auditoria.fecha_local))}</td><td>${formatearMiles(r.lecturas)}</td></tr>`);
        audLote = todos.slice(i + 1);
      }
      el("cli_aud_resultado").innerHTML = filas.length ? `<h4>Auditorías cargadas en este lote (${hechas})</h4><table class="rows-table"><thead><tr><th>OLT</th><th>Ticket</th><th>ONUs</th><th>Cruzadas</th><th>Hora (Caracas)</th><th>Lecturas D1</th></tr></thead><tbody>${filas.join("")}</tbody></table>` : "";
      cargarAuditorias();
      if (window.coRefrescarOpciones) window.coRefrescarOpciones();
      if (window.igRefrescarOpciones) window.igRefrescarOpciones();
      if (detenido) {
        const pend = todos.slice(hechas);
        el("cli_aud_lote").innerHTML = `<p class="msg error">Quedan ${pend.length} archivo(s) sin cargar:</p><ul>${pend.slice(0, 40).map((x) => `<li>${esc(x.olt)} <small>${esc(x.nombre.slice(0, 70))}</small></li>`).join("")}${pend.length > 40 ? `<li>… y ${pend.length - 40} más</li>` : ""}</ul>`;
        showMsg(msg, `${hechas} de ${todos.length} archivos cargados. ${detenido} Lo ya cargado quedó guardado. Pulsa «Confirmar y cargar» para seguir con los pendientes (si fue el límite diario de D1, mañana después de las 8:00 pm).`, false);
        return false;
      }
      if (todos.length > lote.length) {
        const resto = todos.length - lote.length;
        el("cli_aud_lote").innerHTML = `<p class="hint">Quedan ${resto} archivo(s) para la siguiente tanda.</p>`;
        showMsg(msg, `Tanda lista: ${hechas} auditorías cargadas. Quedan ${resto} archivos: revisa el consumo de D1 y pulsa «Confirmar y cargar» para seguir con la siguiente tanda de ${Math.min(TANDA_AUD, resto)}.`, true);
        return false;
      }
      const tickets = [...new Set([...ticketsEnLote, ...audIdentificadosAcum.map((x) => x.ticket).filter(Boolean)])];
      const htmlDescargas = descargarExcelsPorTicket(audIdentificadosAcum, tickets);
      if (htmlDescargas) el("cli_aud_resultado").innerHTML += htmlDescargas;
      audIdentificadosAcum = [];
      el("cli_aud_preview").classList.add("hidden"); el("cli_aud_archivo").value = ""; audLote = [];
      showMsg(msg, `Listo: ${hechas} auditorías cargadas y cruzadas.`, true);
      return true;
    } finally {
      btn.disabled = false;
      if (window.cliCargarUso) window.cliCargarUso();
    }
  };

  const audCargar = async () => {
    if (audLote.length > 1 || (audLote.length === 1 && !audAnalisis)) return audCargarVarios();
    const msg = el("cli_aud_msg_carga"), btn = el("cli_aud_btn_cargar");
    if (!audAnalisis) return showMsg(msg, "Analiza primero el archivo.", false);
    const hora = el("cli_aud_fecha").value;
    if (!hora) return showMsg(msg, "Confirma la fecha y hora de la auditoría.", false);
    const a = audAnalisis;
    const olt = Object.entries(a.olts).sort((x, y) => y[1] - x[1])[0][0];
    btn.disabled = true;
    try {
      const r = await subirAuditoria({ nombre: audNombre, a, meta: audMeta, olt, ticket: audTicket }, hora, msg);
      if (!r) { showMsg(msg, "Carga cancelada: no se guardó nada.", false); return false; }
      const { fin, resumen, identificados, avisos } = r;
      showMsg(msg, `Auditoría cargada: ${resumen.cruzadas} de ${resumen.total} ONUs cruzadas.`, true);
      pintarResumen(resumen, { olt, tarjeta: audMeta.tarjetaTxt, puerto: audMeta.puertoTxt, fecha_local: fin.auditoria.fecha_local, ticket: audTicket }, avisos);
      const htmlDescargas = descargarExcelsPorTicket(identificados || [], audTicket ? [String(audTicket)] : []);
      if (htmlDescargas) el("cli_aud_resultado").innerHTML += htmlDescargas;
      el("cli_aud_preview").classList.add("hidden"); el("cli_aud_archivo").value = ""; audAnalisis = null; audTicket = null; audTicketOrigen = null;
      cargarAuditorias();
      if (window.coRefrescarOpciones) window.coRefrescarOpciones();
      if (window.igRefrescarOpciones) window.igRefrescarOpciones();
      return true;
    } catch (err) {
      showMsg(msg, "La carga falló y no se guardó nada: " + err.message, false);
    } finally {
      btn.disabled = false;
      if (window.cliCargarUso) window.cliCargarUso();
    }
  };
  el("cli_aud_btn_cargar").addEventListener("click", audCargar); window.cliCargarAuditoria = audCargar;

  // ---- Carga conjunta ----
  let listo = { g: false, s: false };
  const oculto = (id) => el(id).classList.contains("hidden");
  el("cli_u_analizar").addEventListener("click", async () => {
    const msg = el("cli_u_msg"), btn = el("cli_u_cargar");
    btn.disabled = true; listo = { g: false, s: false };
    const g = el("cli_archivo").files[0], s = el("cli_aud_archivo").files[0];
    if (!g && !s) return showMsg(msg, "Elige al menos un archivo: el de Grafana, el de SmartOLT o los dos.", false);
    el("cli_msg_analisis").textContent = ""; el("cli_aud_msg_analisis").textContent = "";
    if (g) await window.cliAnalizarGrafana(); else { el("cli_preview").classList.add("hidden"); }
    if (s) await window.cliAnalizarAuditoria(); else { el("cli_aud_preview").classList.add("hidden"); }
    listo.g = !!g && !oculto("cli_preview") && !el("cli_btn_cargar").disabled;
    listo.s = !!s && !oculto("cli_aud_preview");
    const partes = [];
    if (g) partes.push("Grafana: " + (listo.g ? "listo" : "con problemas (ver detalle abajo)"));
    if (s) partes.push("SmartOLT: " + (listo.s ? "listo" : "con problemas (ver detalle abajo)"));
    btn.disabled = !(listo.g || listo.s);
    showMsg(msg, partes.join(" · ") + (btn.disabled ? "." : ". Revisa los resúmenes y confirma la carga."), !btn.disabled);
  });
  el("cli_u_cargar").addEventListener("click", async () => {
    const msg = el("cli_u_msg"), btn = el("cli_u_cargar");
    const hecho = [];
    btn.disabled = true;
    try {
      if (listo.g) {
        showMsg(msg, "Cargando la base de Grafana…", true);
        const ok = await window.cliCargarGrafana();
        if (!ok) { showMsg(msg, "La carga de Grafana no terminó (mira el mensaje de abajo)." + (listo.s ? " El archivo de SmartOLT NO se cargó: se cruzaría con una base incompleta. Súbelo de nuevo cuando termine Grafana." : ""), false); btn.disabled = false; return; }
        hecho.push("Grafana");
      }
      if (listo.s) {
        showMsg(msg, "Cargando y cruzando SmartOLT con la base…", true);
        const ok = await window.cliCargarAuditoria();
        if (!ok) { showMsg(msg, (hecho.length ? "Grafana quedó cargada. " : "") + "La carga de SmartOLT no se completó (mira el mensaje de abajo).", false); btn.disabled = false; return; }
        hecho.push("SmartOLT");
      }
      listo = { g: false, s: false };
      showMsg(msg, "Carga terminada: " + hecho.join(" y ") + ".", true);
    } catch (err) { showMsg(msg, err.message, false); }
  });
  cargarAuditorias();
}


// ---------------------------------------------------------------
// REPORTE GENERAL DE CLIENTES (Informe 2): Oficina → OLT → clientes
// ---------------------------------------------------------------
(function () {
  const el = (id) => document.getElementById(id);
  if (!el("ig_contenido")) return;
  if (typeof CL_MS !== "undefined" && !CL_MS.includes("ig_ticket")) CL_MS.push("ig_ticket");
  if (typeof CL_MS_BUSCAR !== "undefined" && !CL_MS_BUSCAR.includes("ig_ticket")) CL_MS_BUSCAR.push("ig_ticket");

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const num = (n) => Number(n || 0).toLocaleString("es-VE");
  const COLS = [
    ["ticket", "Número de ticket"], ["nombre", "Nombre del cliente"], ["cuenta", "Nro. de contrato"], ["sn", "Serial ONU"],
    ["telefono_casa", "Teléfono"], ["telefono_oficina", "Teléfono oficina"], ["correo", "Correo"],
    ["estado", "Estado"], ["ciudad", "Ciudad"], ["localidad", "Localidad"], ["sector", "Sector"], ["edificio", "Edificio"], ["oficina", "Oficina"],
    ["olt", "OLT"], ["tarjeta", "Tarjeta"], ["puerto", "Puerto"], ["estado_contrato", "Estado del contrato"],
    ["estado_onu", "Estado Smart OLT"], ["fecha_grafana", "Fecha Grafana"], ["fecha_smartolt", "Fecha Smart OLT"],
  ];
  let grid = null, filas = [], nombreArchivo = "clientes";
  let estadoVista = { nivel: "oficinas", ofId: null, ofNombre: null, olt: null };

  const edificio = (c) => (typeof smoEdificioDeDireccion === "function" ? smoEdificioDeDireccion(c.direccion) : "");
  const ticketQuery = () => {
    const v = typeof clVals === "function" ? clVals("ig_ticket") : [];
    return v.length ? "&ticket=" + encodeURIComponent(v.join(",")) : "";
  };
  const ruta = (partes) => {
    el("ig_ruta").innerHTML = partes.map((p, i) => (p.ir ? `<a data-i="${i}">${esc(p.t)}</a>` : `<span class="ig-actual">${esc(p.t)}</span>`)).join('<span class="ig-sep">›</span>');
    el("ig_ruta").querySelectorAll("a").forEach((a) => a.addEventListener("click", () => partes[+a.dataset.i].ir()));
  };
  const msg = (t, ok) => { const m = el("ig_msg"); m.className = "msg" + (t ? (ok ? "" : " error") : ""); m.textContent = t || ""; };
  const destruir = () => { if (grid) { try { grid.destroy(); } catch (e) {} grid = null; } };
  const pintarIndicadores = (items) => {
    const box = el("ig_indicadores");
    if (!box) return;
    if (!items || !items.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
    box.innerHTML = items.map(([val, lbl, cls]) => `<div class="ml-tile ${cls || ""}"><b>${num(val)}</b><span>${esc(lbl)}</span></div>`).join("");
    box.classList.remove("hidden");
  };

  async function cargarTicketsIg() {
    try {
      const op = await apiGet("/clientes/clientes-olt/opciones");
      const set = new Set([...(op.tickets || []), ...(window.cliTicketsSesion || [])]);
      const ordenados = [...set].sort((a, b) => (Number(b) || 0) - (Number(a) || 0) || b.localeCompare(a));
      const ops = [{ value: "__SIN_TICKET__", label: "Sin ticket" }, ...ordenados.map((t) => ({ value: t, label: t }))];
      llenarSelectSimple("ig_ticket", ops, "Todos");
    } catch (e) {}
  }

  async function verOficinas() {
    estadoVista = { nivel: "oficinas", ofId: null, ofNombre: null, olt: null };
    destruir(); msg("Cargando oficinas…", true);
    ruta([{ t: "Oficinas" }]);
    try {
      const d = await apiGet("/clientes/informe2?nivel=oficinas" + ticketQuery());
      msg("");
      if (!d.oficinas.length) {
        pintarIndicadores([]);
        el("ig_contenido").innerHTML = `<p class="hint">${ticketQuery() ? "No hay clientes conocidos para el ticket seleccionado." : "Todavía no hay clientes conocidos. Se llena al subir archivos de SmartOLT (Administración › Repositorio de clientes)."}</p>`;
        return;
      }
      const total = d.oficinas.reduce((t, o) => t + o.clientes, 0);
      const totalOlts = d.oficinas.reduce((t, o) => t + o.olts, 0);
      pintarIndicadores([[d.oficinas.length, "Oficinas"], [totalOlts, "OLTs"], [total, "Clientes conocidos"]]);
      el("ig_contenido").innerHTML = `<p class="hint">${num(d.oficinas.length)} oficinas · ${num(total)} clientes conocidos. Elige una oficina.</p><div class="ig-grid">${
        d.oficinas.map((o) => `<button type="button" class="ig-card ${o.clientes ? "" : "vacia"}" data-of="${esc(o.oficina_id)}" data-nombre="${esc(o.oficina)}"><b>${esc(o.oficina)}</b><span>${num(o.olts)} OLT${o.olts === 1 ? "" : "s"} · ${num(o.clientes)} cliente${o.clientes === 1 ? "" : "s"} conocidos</span></button>`).join("")}</div>`;
      el("ig_contenido").querySelectorAll(".ig-card").forEach((b) => b.addEventListener("click", () => verOlts(b.dataset.of, b.dataset.nombre)));
    } catch (err) { msg(err.message, false); }
  }

  async function verOlts(ofId, ofNombre) {
    estadoVista = { nivel: "olts", ofId, ofNombre, olt: null };
    destruir(); msg("Cargando OLTs…", true);
    ruta([{ t: "Oficinas", ir: verOficinas }, { t: ofNombre }]);
    try {
      const d = await apiGet("/clientes/informe2?nivel=olts&oficina_id=" + encodeURIComponent(ofId) + ticketQuery());
      msg("");
      const total = d.olts.reduce((t, o) => t + o.clientes, 0);
      pintarIndicadores([[d.olts.length, "OLTs en la oficina"], [total, "Clientes conocidos"]]);
      el("ig_contenido").innerHTML = `<div class="ig-barra"><button type="button" class="btn-secondary" id="ig_of_xlsx" ${total ? "" : "disabled"}>Descargar Excel de toda la oficina</button><span class="hint">${num(d.olts.length)} OLTs. Elige una para ver sus clientes.</span></div>` +
        (d.olts.length ? `<div class="ig-grid">${d.olts.map((o) => `<button type="button" class="ig-card ${o.clientes ? "" : "vacia"}" data-olt="${esc(o.olt)}"><b>${esc(o.olt)}</b><span>${num(o.clientes)} cliente${o.clientes === 1 ? "" : "s"} conocidos</span></button>`).join("")}</div>` : '<p class="hint">No hay OLTs con clientes para el filtro actual.</p>');
      el("ig_contenido").querySelectorAll(".ig-card").forEach((b) => b.addEventListener("click", () => verClientes({ olt: b.dataset.olt }, ofId, ofNombre)));
      el("ig_of_xlsx").addEventListener("click", async () => {
        const b = el("ig_of_xlsx"); b.disabled = true; msg("Preparando el Excel de la oficina…", true);
        try {
          const r = await apiGet("/clientes/informe2?nivel=clientes&oficina_id=" + encodeURIComponent(ofId) + ticketQuery());
          exportar(r.clientes, ofNombre.replace(/[^A-Za-z0-9]+/g, "_"), "xlsx");
          msg(r.truncado ? `Se descargaron los primeros ${num(r.clientes.length)} de ${num(r.total)} clientes: baja por OLT para tener todos.` : "", !r.truncado);
          if (!r.truncado) msg("");
        } catch (err) { msg(err.message, false); } finally { b.disabled = false; }
      });
    } catch (err) { msg(err.message, false); }
  }

  const fmtFechaIg = (iso) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(iso || "");
    return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : (iso || "");
  };
  const normalizarFila = (c) => ({
    ...c,
    ticket: c.ticket && c.ticket !== "-" ? String(c.ticket) : "-",
    cuenta: String(c.cuenta ?? ""),
    sn: String(c.sn ?? ""),
    estado_onu: c.estado_onu || "",
    fecha_grafana: fmtFechaIg(c.fecha_grafana),
    fecha_smartolt: fmtFechaIg(c.fecha_smartolt || c.ultima_actualizacion),
    edificio: edificio(c),
  });
  function exportar(lista, nombre, tipo) {
    const datos = lista.map(normalizarFila).map((c) => { const o = {}; COLS.forEach(([k, t]) => { o[t] = c[k] ?? ""; }); return o; });
    const hoy = new Date(Date.now() - 4 * 3600000).toISOString().slice(0, 10);
    if (tipo === "csv") { exportarCSVGenerico(datos, `clientes_${nombre}_${hoy}.csv`); return; }
    cliExportarExcel(datos, "Clientes", `clientes_${nombre}_${hoy}.xlsx`);
  }

  async function verClientes(filtro, ofId, ofNombre) {
    estadoVista = { nivel: "clientes", ofId, ofNombre, olt: filtro.olt };
    destruir(); msg("Cargando clientes…", true);
    ruta([{ t: "Oficinas", ir: verOficinas }, { t: ofNombre, ir: () => verOlts(ofId, ofNombre) }, { t: filtro.olt }]);
    try {
      const d = await apiGet("/clientes/informe2?nivel=clientes&olt=" + encodeURIComponent(filtro.olt) + ticketQuery());
      msg(d.truncado ? `Se muestran los primeros ${num(d.clientes.length)} de ${num(d.total)} clientes.` : "", !d.truncado);
      filas = d.clientes.map(normalizarFila); nombreArchivo = filtro.olt;
      el("ig_contenido").innerHTML = `<div class="ig-barra"><button type="button" class="btn-secondary" id="ig_xlsx">Descargar Excel</button><button type="button" class="btn-secondary" id="ig_csv">Descargar CSV</button><span class="hint" id="ig_conteo"></span></div><div id="ig_grid"></div>`;
      const actualizarInd = (lista) => {
        const conTkt = lista.filter((x) => x.ticket && x.ticket !== "-").length;
        const activos = lista.filter((x) => String(x.estado_contrato || "").toLowerCase() === "activo").length;
        pintarIndicadores([[lista.length, "Clientes en la vista"], [conTkt, "Con ticket"], [lista.length - conTkt, "Sin ticket"], [activos, "Contratos activos"]]);
      };
      actualizarInd(filas);
      if (!filas.length) { el("ig_grid").innerHTML = '<p class="hint">No hay clientes conocidos para esos filtros.</p>'; el("ig_xlsx").disabled = el("ig_csv").disabled = true; return; }
      const cols = COLS.map(([c, t]) => ({
        title: t, field: c, headerFilter: "input", minWidth: 80,
        ...(c === "nombre" ? { frozen: true } : {}),
        ...(c === "sn" ? { cssClass: "col-mono" } : {}),
        ...(c === "tarjeta" || c === "puerto" ? { sorter: "number", hozAlign: "right", headerFilterFunc: (hv, rv) => String(rv ?? "").includes(String(hv)) } : {}),
      }));
      const alto = () => Math.max(360, window.innerHeight - el("ig_grid").getBoundingClientRect().top - 14);
      el("ig_grid").style.height = alto() + "px";
      grid = new Tabulator("#ig_grid", { data: filas, columns: cols, layout: "fitDataFill", height: alto(), placeholder: "Sin resultados con esos filtros" });
      const conteo = () => {
        if (!grid) return;
        const act = grid.getData("active");
        actualizarInd(act);
        el("ig_conteo").textContent = `${num(act.length)} de ${num(filas.length)} clientes. Cada columna tiene su filtro; el Excel baja lo que ves.`;
      };
      grid.on("tableBuilt", conteo); grid.on("dataFiltered", () => setTimeout(conteo, 0)); grid.on("renderComplete", conteo);
      const visibles = () => (grid ? grid.getData("active") : filas);
      el("ig_xlsx").addEventListener("click", () => exportar(visibles(), nombreArchivo, "xlsx"));
      el("ig_csv").addEventListener("click", () => exportar(visibles(), nombreArchivo, "csv"));
    } catch (err) { msg(err.message, false); }
  }

  let debIg = null;
  el("ig_ticket").addEventListener("change", () => {
    clearTimeout(debIg);
    debIg = setTimeout(() => {
      if (estadoVista.nivel === "clientes") verClientes({ olt: estadoVista.olt }, estadoVista.ofId, estadoVista.ofNombre);
      else if (estadoVista.nivel === "olts") verOlts(estadoVista.ofId, estadoVista.ofNombre);
      else verOficinas();
    }, 150);
  });

  window.igRefrescarOpciones = cargarTicketsIg;
  window.igAbrir = async () => {
    await cargarTicketsIg();
    if (!el("ig_contenido").innerHTML.trim() || grid === null) verOficinas();
  };
})();


// ---------------------------------------------------------------
// CLIENTES POR OLT: lista del cruce Grafana × SmartOLT con filtros y Excel
// ---------------------------------------------------------------
(function () {
  const el = (id) => document.getElementById(id);
  if (!el("co_grid") || typeof CL_MS === "undefined") return;
  const num = (n) => Number(n || 0).toLocaleString("es-VE");
  const IDS = ["co_ticket", "co_sucursal", "co_estado", "co_oficina", "co_olt", "co_estatus_olt", "co_estatus_grafana"];
  IDS.forEach((i) => { if (!CL_MS.includes(i)) CL_MS.push(i); });
  if (typeof CL_MS_BUSCAR !== "undefined" && !CL_MS_BUSCAR.includes("co_ticket")) CL_MS_BUSCAR.push("co_ticket");

  const COLS = [
    ["ticket", "Número de ticket"], ["nombre", "Nombre"], ["telefono", "Teléfono"], ["telefono_oficina", "Teléfono oficina"], ["correo", "Correo"], ["cuenta", "Nro. de contrato"], ["cedula", "Cédula"],
    ["sucursal", "Sucursal"], ["estado", "Estado"], ["oficina", "Oficina"], ["olt", "OLT"], ["tarjeta", "Tarjeta"], ["puerto", "Puerto"], ["sector", "Sector"],
    ["municipio", "Municipio"], ["direccion", "Dirección"], ["ubicacion", "Ubicación (SmartOLT)"], ["estatus_grafana", "Estatus Grafana"], ["estatus_olt", "Estatus SmartOLT"],
    ["serial", "Serial ONU"], ["ultima_vez", "Visto en SmartOLT"],
  ];
  let opciones = null, grid = null, cargadas = 0, parar = false, ocupado = false, pendienteBuscar = false;
  const msg = (t, ok) => { const m = el("co_msg"); m.className = "msg" + (t ? (ok ? "" : " error") : ""); m.textContent = t || ""; };
  const hoy = () => new Date(Date.now() - 4 * 3600000).toISOString().slice(0, 10);

  function pintarIndicadoresCo(lista) {
    const box = el("co_indicadores");
    if (!box) return;
    if (!lista || !lista.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
    const conTkt = lista.filter((x) => x.ticket && x.ticket !== "-").length;
    const activos = lista.filter((x) => String(x.estatus_grafana || "").toLowerCase() === "activo").length;
    const falla = lista.filter((x) => /^(los|offline)$/i.test(String(x.estatus_olt || "").trim())).length;
    const luz = lista.filter((x) => /^power\s*fail$/i.test(String(x.estatus_olt || "").trim())).length;
    const online = lista.filter((x) => /^online$/i.test(String(x.estatus_olt || "").trim())).length;
    const tiles = [
      [lista.length, "Registros", ""],
      [conTkt, "Con ticket", ""],
      [lista.length - conTkt, "Sin ticket", ""],
      [activos, "Contratos activos", ""],
      [falla, "En falla (LOS / Offline)", "t-falla"],
      [luz, "Power fail", "t-luz"],
      [online, "Online", ""],
    ];
    box.innerHTML = tiles.map(([v, t, cls]) => `<div class="ml-tile ${cls}"><b>${num(v)}</b><span>${t}</span></div>`).join("");
    box.classList.remove("hidden");
  }

  function llenarOlts() {
    if (!opciones) return;
    const ofis = new Set(clVals("co_oficina").map(String));
    const lista = (opciones.olts || []).filter((o) => !ofis.size || ofis.has(String(o.oficina_id)));
    llenarSelectSimple("co_olt", lista.map((o) => ({ value: o.olt, label: o.olt })), "Todas");
  }
  async function cargarOpciones(silencio) {
    if (opciones) return;
    if (!silencio) msg("Cargando filtros…", true);
    try {
      opciones = await apiGet("/clientes/clientes-olt/opciones");
      const simple = (v) => v.map((x) => ({ value: x, label: x }));
      const tkSet = new Set([...(opciones.tickets || []), ...(window.cliTicketsSesion || [])]);
      const tkOrd = [...tkSet].sort((a, b) => (Number(b) || 0) - (Number(a) || 0) || b.localeCompare(a));
      llenarSelectSimple("co_ticket", [{ value: "__SIN_TICKET__", label: "Sin ticket" }, ...tkOrd.map((t) => ({ value: t, label: t }))], "Todos");
      llenarSelectSimple("co_sucursal", simple(opciones.sucursales), "Todas");
      llenarSelectSimple("co_estado", simple(opciones.estados), "Todos");
      llenarSelectSimple("co_oficina", opciones.oficinas.map((o) => ({ value: o.id, label: o.nombre })), "Todas");
      llenarSelectSimple("co_estatus_olt", simple(opciones.estatus_olt), "Todos");
      llenarSelectSimple("co_estatus_grafana", simple(opciones.estatus_grafana), "Todos");
      llenarOlts();
      if (!el("co_oficina").dataset.boundOlt) {
        el("co_oficina").dataset.boundOlt = "1";
        el("co_oficina").addEventListener("change", llenarOlts);
      }
      if (!silencio) msg(opciones.olts.length ? "" : "Todavía no hay clientes conocidos. Se llena al subir archivos de SmartOLT.", true);
    } catch (err) { opciones = null; if (!silencio) msg(err.message, false); }
  }

  const query = () => IDS.map((id) => [id.replace(/^co_/, ""), clVals(id)])
    .filter(([, v]) => v.length).map(([k, v]) => `${k === "oficina" ? "oficina_id" : k}=${encodeURIComponent(v.join(","))}`).join("&");

  async function buscar() {
    if (ocupado) { pendienteBuscar = true; return; }
    ocupado = true; parar = false; cargadas = 0;
    el("co_buscar").disabled = true; el("co_detener").classList.remove("hidden"); el("co_xlsx").disabled = el("co_csv").disabled = true; el("co_actualizar").disabled = true;
    if (grid) { try { grid.destroy(); } catch (e) {} grid = null; }
    pintarIndicadoresCo([]);
    const q = query();
    let desde = 0, primera = true;
    try {
      for (let guard = 0; guard < 400 && !parar; guard++) {
        const d = await apiGet(`/clientes/clientes-olt/lista?${q}${q ? "&" : ""}desde=${desde}`);
        const lote = d.clientes.map((c) => ({ ...c, ticket: c.ticket && c.ticket !== "-" ? String(c.ticket) : "-", cuenta: String(c.cuenta ?? ""), serial: String(c.serial ?? "") }));
        if (primera) {
          primera = false;
          const alto = () => Math.max(360, window.innerHeight - el("co_grid").getBoundingClientRect().top - 14);
          el("co_grid").style.height = alto() + "px";
          const cols = COLS.map(([c, t]) => ({
            title: t, field: c, headerFilter: "input", minWidth: 90,
            ...(c === "nombre" ? { frozen: true } : {}),
            ...(c === "serial" ? { cssClass: "col-mono" } : {}),
            ...(c === "tarjeta" || c === "puerto" ? { sorter: "number", hozAlign: "right", headerFilterFunc: (hv, rv) => String(rv ?? "").includes(String(hv)) } : {}),
          }));
          grid = new Tabulator("#co_grid", { data: lote, columns: cols, layout: "fitDataFill", height: alto(), placeholder: "Sin resultados con esos filtros" });
          grid.on("dataFiltered", () => setTimeout(() => { if (grid) pintarIndicadoresCo(grid.getData("active")); }, 0));
        } else if (lote.length) grid.addData(lote);
        cargadas += lote.length;
        el("co_conteo").textContent = `${num(cargadas)} clientes cargados${d.siguiente !== null && !parar ? "…" : ""}`;
        if (d.siguiente === null) { desde = null; break; }
        desde = d.siguiente;
      }
      const completo = desde === null;
      if (grid) pintarIndicadoresCo(grid.getData("active"));
      el("co_conteo").textContent = `${num(cargadas)} clientes${completo ? "" : " (carga detenida: faltan algunos; vuelve a buscar o afina los filtros)"}. Cada columna tiene su propio filtro; el Excel baja lo que ves.`;
      msg(cargadas ? "" : "No hay clientes con esos filtros.", true);
    } catch (err) { msg(err.message, false); }
    finally {
      ocupado = false; el("co_buscar").disabled = false; el("co_detener").classList.add("hidden"); el("co_actualizar").disabled = false; el("co_xlsx").disabled = el("co_csv").disabled = !cargadas;
      if (pendienteBuscar) { pendienteBuscar = false; buscar(); }
    }
  }

  function exportar(tipo) {
    if (!grid) return;
    const datos = grid.getData("active").map((c) => { const o = {}; COLS.forEach(([k, t]) => { o[t] = c[k] ?? ""; }); return o; });
    if (tipo === "csv") { exportarCSVGenerico(datos, `clientes_por_olt_${hoy()}.csv`); return; }
    cliExportarExcel(datos, "Clientes por OLT", `clientes_por_olt_${hoy()}.xlsx`);
  }

  async function actualizar() {
    if (ocupado) return;
    if (!confirm("Se pondrán al día los datos de TODOS los clientes del informe con la base de Grafana de su sucursal (solo se escribe lo que cambió). Puede tardar unos minutos y gastar escrituras de D1. ¿Continuar?")) return;
    ocupado = true; el("co_actualizar").disabled = true; el("co_buscar").disabled = true;
    let desde = 0, vistas = 0, cambios = 0;
    try {
      for (let guard = 0; guard < 5000; guard++) {
        const r = await apiSend("/clientes/clientes-olt/actualizar", "POST", { desde, solo_estado: true });
        vistas += r.procesadas; cambios += r.actualizadas;
        msg(`Actualizando… ${num(vistas)} clientes revisados, ${num(cambios)} con cambios`, true);
        if (r.siguiente === null) break;
        desde = r.siguiente;
      }
      msg(`Listo: ${num(vistas)} clientes revisados, ${num(cambios)} actualizados. Vuelve a pulsar «Buscar» para ver los datos nuevos.`, true);
      opciones = null; cargarOpciones(true);
    } catch (err) { msg(`Se detuvo: ${err.message}. Lo ya actualizado quedó guardado; vuelve a pulsar el botón para seguir (empieza de nuevo, pero solo escribe lo que falte).`, false); }
    finally { ocupado = false; el("co_actualizar").disabled = false; el("co_buscar").disabled = false; }
  }

  let debCoTicket = null;
  el("co_ticket").addEventListener("change", () => {
    clearTimeout(debCoTicket);
    debCoTicket = setTimeout(() => buscar(), 180);
  });

  el("co_buscar").addEventListener("click", buscar);
  el("co_detener").addEventListener("click", () => { parar = true; });
  el("co_xlsx").addEventListener("click", () => exportar("xlsx"));
  el("co_csv").addEventListener("click", () => exportar("csv"));
  el("co_actualizar").addEventListener("click", actualizar);
  window.coRefrescarOpciones = () => { opciones = null; return cargarOpciones(true); };
  window.coAbrir = () => cargarOpciones();
})();
