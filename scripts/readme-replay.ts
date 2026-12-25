import { readFileSync } from "node:fs";
import path from "node:path";

// Read the same reference aggregates as typehelm.com, never the raw-input dispatcher table.
export function replay(root: string, readme: string) {
  const ref = readme.match(
    /^### SBPF v3 in TypeHelm (\d+\.\d+\.\d+)\s+The \[Phase (\d+) replay\]\(https:\/\/github\.com\/MMO-Coin\/TypeHelm\/blob\/main\/benchmarks\/phase12\/([a-z0-9-]+)\/README\.md\)/m,
  );
  if (!ref) throw new Error("Missing versioned SBPF v3 replay");
  const [, version, phase, directory] = ref;
  const file = `benchmarks/phase12/${directory}/optimized.csv`;
  const [header, ...lines] = readFileSync(path.join(root, file), "utf8").trim().split(/\r?\n/);
  const columns = header.split(",");
  const rows = lines
    .map((line) => {
      const cells = line.split(",");
      if (cells.length !== columns.length) throw new Error("Malformed benchmark row in " + file);
      return Object.fromEntries(columns.map((key, i) => [key, cells[i]]));
    })
    .filter((r) => r.profile === "checked" && r.sample === "reference" && r.operation === "all");

  const peers = ["rootbit", "lean", "rattlec"];
  function values(lane: string, cases: number) {
    const costs: number[] = [];
    for (const peer of peers) {
      const matches = rows.filter((r) => r.lane === lane && r.competitor === peer);
      if (matches.length !== 1) throw new Error(`Expected one ${lane} comparison for ${peer}`);
      const r = matches[0];
      const ours = Number(r.typehelm_mean_cu),
        other = Number(r.competitor_mean_cu);
      if (
        Number(r.cases) !== cases ||
        Number(r.wins) + Number(r.ties) + Number(r.losses) !== cases ||
        ![ours, other].every((x) => Number.isFinite(x) && x > 0) ||
        (costs.length > 0 && ours !== costs[0])
      )
        throw new Error(`Inconsistent ${lane} measurements for ${peer}`);
      if (!costs.length) costs.push(ours);
      costs.push(other);
    }
    return costs;
  }
  function group(name: string, left: number[], right: number[]) {
    return { name, rows: ["TypeHelm", "Rootbit", "Lean-SVM", "rattlec"].map((name, i) => ({ name, left: left[i], right: right[i] })) };
  }
  return {
    version,
    phase,
    file,
    groups: [
      group("Successful calls", values("signed", 40000), values("good", 140000)),
      group("Rejected calls", values("failure", 280000), values("bad", 140000)),
    ],
  };
}
