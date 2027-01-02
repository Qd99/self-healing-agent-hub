export function filterDocs(items, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return items;
  return items.filter((doc) => `${doc.title}\n${doc.body}\n${doc.source || ""}`.toLowerCase().includes(q));
}
