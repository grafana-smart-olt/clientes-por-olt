// ---------------------------------------------------------------
// RELACIÓN SUCURSALES - OLT (Pestaña Administración)
// Permite ver las sucursales detectadas en la aplicación, asignar/quitar OLTs
// e importar/exportar el archivo Excel de relación.
// ---------------------------------------------------------------
(function () {
  const el = (id) => document.getElementById(id);
  if (!el("tab-relacion_olt")) return;

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const num = (n) => Number(n || 0).toLocaleString("es-VE");
  const normKey = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/\s+/g, " ").trim();
  const normEnc = (s) => normKey(s).toLowerCase();

  let estado = { sucursales: [], relaciones: [], olts_detectadas: [], olts_sin_sucursal: [] };

  async function cargarRelacion() {
    const msg = el("rel_msg");
    try {
      const data = await apiGet("/clientes/relacion-olt");
      estado = data;
      window.__relOltCache = data;
      renderFormulario();
      renderSinSucursal();
      renderTabla();
    } catch (err) {
      showMsg(msg, err.message, false);
    }
  }

  function renderFormulario() {
    const sel = el("rel_sucursal_sel");
    const datalistSuc = el("rel_sucursales_dl");
    const datalistOlt = el("rel_olts_dl");
    const prevVal = sel ? sel.value : "";

    if (sel) {
      sel.innerHTML = `<option value="">-- Seleccionar sucursal detectada --</option>` +
        estado.sucursales.map((s) =>
          `<option value="${esc(s.sucursal)}">${esc(s.sucursal)}${s.tiene_base ? ` (${num(s.clientes)} clientes)` : " (sin base cargada)"}</option>`
        ).join("") +
        `<option value="__OTRA__">+ Escribir otra sucursal manualmente…</option>`;
      if (prevVal && [...sel.options].some((o) => o.value === prevVal)) sel.value = prevVal;
    }
    if (datalistSuc) {
      datalistSuc.innerHTML = estado.sucursales.map((s) => `<option value="${esc(s.sucursal)}"></option>`).join("");
    }
    if (datalistOlt) {
      datalistOlt.innerHTML = estado.olts_detectadas
        .map((o) => `<option value="${esc(o.olt)}">${esc(o.oficina || (o.sucursales.length ? o.sucursales.join(", ") : "Sin sucursal"))}</option>`)
        .join("");
    }
  }

  function renderSinSucursal() {
    const box = el("rel_sin_sucursal");
    if (!box) return;
    const faltan = estado.olts_sin_sucursal || [];
    if (!faltan.length) {
      box.innerHTML = "";
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML = `
      <div class="cli-aviso">
        <h4>⚠ ${num(faltan.length)} OLT(s) detectadas sin sucursal asignada</h4>
        <p class="hint" style="margin:4px 0 8px;">Las ONUs de estas OLTs no se cruzarán hasta que les asignes una sucursal. Haz clic en una para seleccionarla arriba:</p>
        <div class="rel-chips">
          ${faltan.map((o) => `<button type="button" class="rel-chip-warn" data-pick-olt="${esc(o.olt)}" title="Clic para asignarle sucursal">${esc(o.olt)}${o.oficina ? ` <small>(${esc(o.oficina)})</small>` : ""}</button>`).join("")}
        </div>
      </div>`;
  }

  function renderTabla() {
    const cont = el("rel_tabla");
    const filtro = normKey(el("rel_buscar")?.value || "");
    const soloSinOlt = !!el("rel_solo_sin_olt")?.checked;
    if (!cont) return;

    const filas = (estado.sucursales || []).filter((s) => {
      if (soloSinOlt && s.olts.length > 0) return false;
      if (!filtro) return true;
      return normKey(s.sucursal).includes(filtro) || s.olts.some((o) => o.includes(filtro));
    });

    if (!filas.length) {
      cont.innerHTML = `<p class="hint">${estado.sucursales.length ? "Ninguna sucursal coincide con el filtro." : "Todavía no hay sucursales detectadas en la aplicación. Sube una base de Grafana o importa el Excel."}</p>`;
      return;
    }

    cont.innerHTML = `
      <p class="hint">${num(filas.length)} de ${num(estado.sucursales.length)} sucursal(es) detectada(s) · ${num(estado.relaciones.length)} asignación(es) OLT ↔ Sucursal.</p>
      <table class="rows-table rel-table">
        <thead>
          <tr>
            <th>Sucursal detectada</th>
            <th>Base Grafana</th>
            <th>OLTs asociadas</th>
            <th style="min-width:250px;">Agregar OLT a esta sucursal</th>
          </tr>
        </thead>
        <tbody>
          ${filas.map((s) => `
            <tr data-suc="${esc(s.sucursal)}">
              <td><strong>${esc(s.sucursal)}</strong></td>
              <td>${s.tiene_base
                ? `<span class="badge" style="background:#d7f2d7;color:#14532d;">Vigente · ${num(s.clientes)}</span>`
                : `<span class="hint">Sin base cargada</span>`}</td>
              <td>
                <div class="rel-chips">
                  ${s.olts.length
                    ? s.olts.map((o) => `<span class="sector-chip">${esc(o)}<button type="button" class="sector-x rel-del" data-suc="${esc(s.sucursal)}" data-olt="${esc(o)}" title="Quitar OLT de esta sucursal">×</button></span>`).join("")
                    : `<span class="hint">Sin OLTs asignadas</span>`}
                </div>
              </td>
              <td>
                <div class="search-row">
                  <input type="text" class="rel-inline-olt" list="rel_olts_dl" placeholder="Ej. ACS-OL-ZT-AC-001" style="text-transform:uppercase;" />
                  <button type="button" class="btn-secondary rel-inline-add" data-suc="${esc(s.sucursal)}">+ Agregar</button>
                </div>
              </td>
            </tr>
          `).join("")}
        </tbody>
      </table>`;
  }

  async function agregarRelacion(sucursal, olt) {
    const msg = el("rel_msg");
    const suc = String(sucursal || "").trim();
    const cod = String(olt || "").trim().toUpperCase();
    if (!suc) return showMsg(msg, "Selecciona o escribe una sucursal.", false);
    if (!cod) return showMsg(msg, "Escribe el código de la OLT (ej. MBO-OL-ZT-AC-001).", false);
    try {
      const res = await apiSend("/clientes/relacion-olt", "POST", { sucursal: suc, olt: cod });
      if (res.duplicada) showMsg(msg, `La OLT ${cod} ya estaba asociada a ${suc}.`, true);
      else showMsg(msg, `OLT ${cod} agregada a ${suc}.`, true);
      await cargarRelacion();
      if (window.coRefrescarOpciones) window.coRefrescarOpciones();
    } catch (err) {
      showMsg(msg, err.message, false);
    }
  }

  // Selector de sucursal en formulario superior
  const selSuc = el("rel_sucursal_sel");
  if (selSuc) {
    selSuc.addEventListener("change", () => {
      const otra = el("rel_sucursal_manual_wrap");
      if (otra) otra.classList.toggle("hidden", selSuc.value !== "__OTRA__");
      if (selSuc.value === "__OTRA__") el("rel_sucursal_manual")?.focus();
    });
  }

  el("rel_btn_agregar")?.addEventListener("click", async () => {
    const val = el("rel_sucursal_sel").value;
    const sucursal = val === "__OTRA__" ? el("rel_sucursal_manual").value : val;
    const olt = el("rel_olt_input").value;
    await agregarRelacion(sucursal, olt);
    if (el("rel_msg").classList.contains("ok")) {
      el("rel_olt_input").value = "";
      if (val === "__OTRA__") el("rel_sucursal_manual").value = "";
    }
  });

  el("rel_olt_input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); el("rel_btn_agregar").click(); }
  });

  el("rel_buscar")?.addEventListener("input", renderTabla);
  el("rel_solo_sin_olt")?.addEventListener("change", renderTabla);

  // Delegación de eventos en chips y filas
  el("tab-relacion_olt").addEventListener("click", async (e) => {
    const pick = e.target.closest("[data-pick-olt]");
    if (pick) {
      const inp = el("rel_olt_input");
      if (inp) { inp.value = pick.dataset.pickOlt; inp.focus(); }
      return;
    }
    const del = e.target.closest(".rel-del");
    if (del) {
      const suc = del.dataset.suc, olt = del.dataset.olt;
      if (!confirm(`¿Quitar la OLT ${olt} de la sucursal ${suc}?`)) return;
      del.disabled = true;
      try {
        await apiSend("/clientes/relacion-olt", "DELETE", { sucursal: suc, olt });
        showMsg(el("rel_msg"), `Se quitó ${olt} de ${suc}.`, true);
        await cargarRelacion();
      } catch (err) {
        showMsg(el("rel_msg"), err.message, false);
        del.disabled = false;
      }
      return;
    }
    const addInline = e.target.closest(".rel-inline-add");
    if (addInline) {
      const tr = addInline.closest("tr");
      const inp = tr?.querySelector(".rel-inline-olt");
      const suc = addInline.dataset.suc;
      addInline.disabled = true;
      await agregarRelacion(suc, inp?.value || "");
      addInline.disabled = false;
    }
  });

  // Importar Excel / CSV (ej. RELACION SUCURSALES Y OLT.xlsx)
  el("rel_btn_importar")?.addEventListener("click", async () => {
    const msg = el("rel_msg");
    const inp = el("rel_archivo_import");
    const f = inp?.files?.[0];
    if (!f) return showMsg(msg, "Elige primero el archivo Excel o CSV con las columnas Sucursal y codigoOLT.", false);
    if (typeof XLSX === "undefined") return showMsg(msg, "El lector de Excel (XLSX) no está disponible.", false);

    try {
      const buf = new Uint8Array(await f.arrayBuffer());
      const wb = XLSX.read(buf, { type: "array" });
      if (!wb.SheetNames.length) throw new Error("El archivo no contiene hojas.");

      const ALIAS_SUC = new Set(["sucursal", "sucursal grafana", "sucursal_grafana"]);
      const ALIAS_OLT = new Set(["codigoolt", "codigo olt", "codigo_olt", "olt", "codigo"]);
      let filas = [];

      for (const hoja of wb.SheetNames) {
        const aoa = XLSX.utils.sheet_to_json(wb.Sheets[hoja], { header: 1, raw: true, defval: "" });
        let hIdx = -1, iSuc = -1, iOlt = -1;
        for (let r = 0; r < Math.min(aoa.length, 15); r++) {
          const norm = (aoa[r] || []).map(normEnc);
          const s = norm.findIndex((h) => ALIAS_SUC.has(h));
          const o = norm.findIndex((h) => ALIAS_OLT.has(h));
          if (s >= 0 && o >= 0 && s !== o) { hIdx = r; iSuc = s; iOlt = o; break; }
        }
        if (hIdx >= 0) {
          for (let r = hIdx + 1; r < aoa.length; r++) {
            const row = aoa[r] || [];
            const suc = String(row[iSuc] ?? "").replace(/\s+/g, " ").trim();
            const olt = String(row[iOlt] ?? "").trim().toUpperCase();
            if (suc && olt) filas.push({ sucursal: suc, olt });
          }
          break;
        }
      }

      if (!filas.length) throw new Error('No se encontraron columnas "Sucursal" y "codigoOLT" (u "OLT") con datos válidos.');
      if (!confirm(`Se encontraron ${num(filas.length)} fila(s) en "${f.name}". Se agregarán las relaciones nuevas sin eliminar las existentes. ¿Continuar?`)) return;

      el("rel_btn_importar").disabled = true;
      const res = await apiSend("/clientes/relacion-olt", "POST", { importar: filas });
      inp.value = "";
      showMsg(msg, `Importación lista: ${num(res.agregadas)} relación(es) nueva(s) agregada(s), ${num(res.omitidas)} ya existente(s) o inválida(s).`, true);
      await cargarRelacion();
    } catch (err) {
      showMsg(msg, err.message, false);
    } finally {
      el("rel_btn_importar").disabled = false;
    }
  });

  // Exportar relación actual a Excel
  el("rel_btn_exportar")?.addEventListener("click", () => {
    if (typeof XLSX === "undefined") return;
    const datos = (estado.relaciones || []).map((r) => ({ Sucursal: r.sucursal, codigoOLT: r.olt }));
    if (!datos.length) return showMsg(el("rel_msg"), "No hay relaciones registradas para exportar.", false);
    const hoy = new Date(Date.now() - 4 * 3600000).toISOString().slice(0, 10);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(datos), "Relacion_Sucursal_OLT");
    XLSX.writeFile(wb, `relacion_sucursales_olt_${hoy}.xlsx`);
  });

  window.relOltAbrir = cargarRelacion;
})();