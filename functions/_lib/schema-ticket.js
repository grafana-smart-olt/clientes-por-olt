let verificado = false;

export async function asegurarColumnaTicket(db) {
  if (verificado) return;
  for (const tabla of ["auditorias", "clientes_olt"]) {
    try {
      const cols = (await db.prepare(`PRAGMA table_info(${tabla})`).all()).results;
      if (!cols.some((c) => c.name === "ticket")) {
        await db.prepare(`ALTER TABLE ${tabla} ADD COLUMN ticket TEXT`).run();
      }
    } catch (e) { /* tabla aún no existe */ }
  }
  try { await db.prepare("CREATE INDEX IF NOT EXISTS idx_aud_ticket ON auditorias (ticket)").run(); } catch (e) {}
  verificado = true;
}