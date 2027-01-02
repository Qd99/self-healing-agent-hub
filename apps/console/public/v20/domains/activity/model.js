const SIZES = new Set([10, 15, 20, 50]);

export function activityMuseModel(snapshot, ui = {}) {
  const pageSize = SIZES.has(Number(ui.pageSize)) ? Number(ui.pageSize) : 15;
  const query = String(ui.query || "").trim().toLowerCase();
  const rows = (Array.isArray(snapshot?.activity) ? snapshot.activity : [])
    .filter((row) => row && typeof row === "object")
    .map((row) => ({
      id: row.id,
      at: row.at,
      action: row.action || "其他操作",
      message: row.message || "",
      actor: row.actor || "未提供",
      level: row.level || "info",
    }))
    .filter((row) => !query || `${row.action} ${row.message} ${row.actor}`.toLowerCase().includes(query))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(Math.max(1, Number(ui.page) || 1), pages);
  return {
    pageSize,
    page,
    pages,
    total: rows.length,
    all: rows,
    items: rows.slice((page - 1) * pageSize, page * pageSize),
  };
}

export function exportActivity(rows, format) {
  if (format === "csv") {
    const header = "id,at,action,actor,message";
    const lines = rows.map((row) =>
      [row.id, row.at, row.action, row.actor, row.message]
        .map((value) => `"${String(value ?? "").replaceAll('"', '""')}"`)
        .join(","),
    );
    return [header, ...lines].join("\n");
  }
  return JSON.stringify(rows, null, 2);
}
