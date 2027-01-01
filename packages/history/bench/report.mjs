export function csv(rows) {
  const keys = Object.keys(rows[0]);
  function quote(value) {
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return '"' + text.replaceAll('"', '""') + '"';
  }
  return [keys.join(","), ...rows.map((r) => keys.map((k) => quote(r[k])).join(","))].join("\n") + "\n";
}
export function retainedSummary(result) {
  const { records, verified, parts, workers, forcedRestart, raw, stored, physical, elapsedMs, host, node, root, writers, readers } = result;
  return {
    records,
    verified,
    parts,
    workers,
    forcedRestart,
    raw,
    stored,
    allocatedOrRoundedBytes: physical,
    elapsedMs,
    host,
    node,
    root: root.hash,
    peakWorkerRSS: Math.max(...[...writers, ...readers].map((r) => r.peakRSS)),
    replays: writers.reduce((n, r) => n + r.replays, 0),
    endToEndPerSecond: (verified * 1000) / elapsedMs,
    coldAuditPerSecond: (verified * 1000) / Math.max(...readers.map((r) => r.elapsedMs)),
  };
}
