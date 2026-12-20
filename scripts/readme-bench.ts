/**
 * Refresh the README numbers from a four-way benchmark run (results.json of github.com/typesol-lang/benchmarks):
 * the summary chart (assets/readme/benchmarks-{dark,light}.svg), the table between the bench:table markers in README.md
 * and, between the bench:official markers, the counts of the official program-examples run (`official` in results.json,
 * written by the benchmarks' official.ts).
 *
 *   node scripts/readme-bench.ts ../benchmarks/results.json --typehelm <benchmark-repository-commit>
 *   node scripts/readme-bench.ts --check
 *
 * Run it in the same change as anything that moves the numbers, so the README never shows stale figures.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface Toolchain {
  typesol?: string;
  typesolCommit?: string;
  anchorLang?: string | null;
  pinocchio?: string | null;
}
interface Results {
  typehelm?: { version: string; harness: string };
  generated: string;
  rounds: number;
  programs: Record<string, { cu: Record<string, Record<Impl, number>>; binaryKb: Record<Impl, number> }>;
  /** What the run used (typesol-lang/benchmarks records it); the column headers name the versions from here. */
  toolchain?: Toolchain;
  /** solana-developers/program-examples in all four versions (official.ts); not every program has every version. */
  official?: {
    source: string;
    generated: string;
    toolchain?: Toolchain;
    programs: Record<string, { source: string; cu: Record<string, Partial<Record<Impl, number>>>; binaryKb: Partial<Record<Impl, number>> }>;
  };
}
type Impl = "typesol" | "pinocchio" | "native" | "anchor";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const snapshot = path.join(root, "docs/benchmarks.json");
const check = process.argv[2] === "--check";
const file = check ? snapshot : process.argv[2];
if (!file) throw new Error("usage: node scripts/readme-bench.ts <results.json> [--typehelm <harness-commit>] | --check");
const r = JSON.parse(readFileSync(file, "utf8")) as Results;
// The upstream harness calls its compiler column "typesol" for every checkout. Its two
// commands update separate sections of the same file, so a fresh run can still carry old data.
const sha = /^[a-f0-9]{40}$/;
const commit = r.toolchain?.typesolCommit;
if (process.argv[3] === "--typehelm") {
  const harness = process.argv[4];
  if (!harness || !sha.test(harness) || !commit || !sha.test(commit)) throw new Error("Expected full harness and compiler commit hashes");
  const pkg = JSON.parse(execFileSync("git", ["show", `${commit}:package.json`], { cwd: root, encoding: "utf8" }));
  if (pkg.name !== "@typehelm/cli") throw new Error("Benchmark commit is not a TypeHelm checkout");
  r.typehelm = { version: pkg.version, harness };
}
if (check && !r.typehelm) throw new Error("Missing TypeHelm benchmark metadata");
if (r.typehelm) {
  const compiler = `checkout ${r.typehelm.version}+ (TYPESOL_REPO)`;
  if (
    !sha.test(r.typehelm.harness) ||
    !commit ||
    !sha.test(commit) ||
    r.toolchain?.typesol !== compiler ||
    r.official?.toolchain?.typesolCommit !== commit ||
    r.official.toolchain.typesol !== compiler
  )
    throw new Error("Run both benchmark suites from the same TypeHelm commit");
  const examples = Object.values(r.official.programs);
  if (r.rounds !== 20 || examples.length !== 17 || examples.flatMap((p) => Object.keys(p.cu)).length !== 26)
    throw new Error("Expected 20 rounds and all 17 official examples (26 instructions)");
}
const label = r.typehelm ? "TypeHelm" : "TypeSOL";
// Pinocchio as major.minor (0.10.2 → 0.10), Anchor as the exact crate version.
const minor = (v: string | null | undefined) => v?.split(".").slice(0, 2).join(".");
const IMPLS: { key: Impl; name: string; column: string }[] = [
  { key: "typesol", name: label, column: label },
  { key: "pinocchio", name: "Pinocchio", column: r.toolchain?.pinocchio ? `Pinocchio ${minor(r.toolchain.pinocchio)}` : "Pinocchio" },
  { key: "native", name: "Native Rust", column: "Native Rust" },
  { key: "anchor", name: "Anchor", column: r.toolchain?.anchorLang ? `Anchor ${r.toolchain.anchorLang}` : "Anchor" },
];
const rows = Object.entries(r.programs).flatMap(([program, p]) => Object.entries(p.cu).map(([ix, cu]) => ({ name: `${program}.${ix}`, cu })));
const programs = Object.keys(r.programs);
if (r.typehelm) {
  if (programs.join() !== "counter,vault,escrow" || rows.length !== 9) throw new Error("Expected all nine starter instructions");
  for (const program of [...Object.values(r.programs), ...Object.values(r.official!.programs)])
    for (const values of [program.binaryKb, ...Object.values(program.cu)])
      for (const { key } of IMPLS) if (!Number.isFinite(values[key]) || !(values[key]! > 0)) throw new Error(`Missing or invalid ${key} measurement`);
}

// Compute units as a share of Anchor's, geometric mean over every instruction; binary size summed over the programs.
const share = (impl: Impl) => Math.exp(rows.reduce((s, row) => s + Math.log(row.cu[impl] / row.cu.anchor), 0) / rows.length) * 100;
const kb = (impl: Impl) => programs.reduce((s, p) => s + r.programs[p]!.binaryKb[impl], 0);
const wins = rows.filter((row) => row.cu.typesol < row.cu.pinocchio).length;
const fmt = (n: number) => n.toLocaleString("en-US");

const THEMES = {
  dark: { fg: "#e6edf3", muted: "#9198a1", track: "#21262d", other: "#6e7681" },
  light: { fg: "#1f2328", muted: "#59636e", track: "#eff2f5", other: "#8c959f" },
};

function svg(theme: keyof typeof THEMES): string {
  const t = THEMES[theme];
  const W = 900;
  const panel = (x: number, title: string, note: string, values: { name: string; v: number; label: string; ours: boolean }[]) => {
    const max = Math.max(...values.map((v) => v.v));
    const bar = 220;
    const out = [`<text x="${x}" y="28" class="title">${title}</text>`, `<text x="${x}" y="48" class="note">${note}</text>`];
    values.forEach((v, i) => {
      const y = 78 + i * 34;
      const w = Math.max(3, (v.v / max) * bar);
      out.push(
        `<text x="${x}" y="${y + 13}" class="${v.ours ? "name ours" : "name"}">${v.name}</text>`,
        `<rect x="${x + 104}" y="${y}" width="${bar}" height="18" rx="4" fill="${t.track}"/>`,
        `<rect x="${x + 104}" y="${y}" width="${w.toFixed(1)}" height="18" rx="4" fill="${v.ours ? "url(#brand)" : t.other}"/>`,
        `<text x="${x + 104 + bar + 12}" y="${y + 13}" class="${v.ours ? "num ours" : "num"}">${v.label}</text>`,
      );
    });
    return out.join("\n  ");
  };
  const cu = IMPLS.map((i) => ({ name: i.name, v: share(i.key), label: `${share(i.key).toFixed(0)}%`, ours: i.key === "typesol" }));
  const size = IMPLS.map((i) => ({ name: i.name, v: kb(i.key), label: `${kb(i.key).toFixed(1)} KB`, ours: i.key === "typesol" }));
  const caption = `${programs.join(", ")} · ${rows.length} instructions · fewer compute units than Pinocchio on ${wins} of ${rows.length}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="250" viewBox="0 0 ${W} 250" role="img" aria-label="${label} benchmark summary: ${caption}">
  <title>${label} benchmark summary</title>
  <defs>
    <linearGradient id="brand" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#3178C6"/><stop offset="0.55" stop-color="#9945FF"/><stop offset="1" stop-color="#14F195"/>
    </linearGradient>
    <style>
      text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${t.muted}; font-size: 13px; }
      .title { fill: ${t.fg}; font-size: 15px; font-weight: 600; }
      .note { font-size: 12px; }
      .name.ours, .num.ours { fill: ${t.fg}; font-weight: 600; }
      .num { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
      .caption { font-size: 12px; }
    </style>
  </defs>
  ${panel(0, "Compute units", "share of Anchor's, geometric mean · lower is better", cu)}
  ${panel(456, "Binary size", `${programs.map((p) => `${p}.so`).join(" + ")} · smaller is better`, size)}
  <text x="0" y="238" class="caption">${caption}</text>
</svg>
`;
}

function table(): string {
  const head = `| Instruction | ${IMPLS.map((i) => i.column).join(" | ")} |\n| --- |${IMPLS.map(() => " ---: |").join("")}`;
  const body = rows.map((row) => `| ${row.name} | ${IMPLS.map((i) => (i.key === "typesol" ? `**${fmt(row.cu[i.key])}**` : fmt(row.cu[i.key]))).join(" | ")} |`);
  const size = `| binary, ${programs.join(" / ")} | ${IMPLS.map((i) => `${programs.map((p) => r.programs[p]!.binaryKb[i.key].toFixed(1)).join(" / ")} KB`).join(" | ")} |`;
  return [head, ...body, size].join("\n");
}

/** The official examples: on how many instructions the compiler uses fewer compute units than each of the others. */
function official(): string {
  if (!r.official) throw new Error("results.json has no official run (official.ts)");
  const all = Object.values(r.official.programs).flatMap((p) => Object.values(p.cu));
  const count = (impl: Impl) => {
    const both = all.filter((cu) => cu[impl] !== undefined && cu.typesol !== undefined);
    return { n: both.length, below: both.filter((cu) => cu.typesol! < cu[impl]!).length, above: both.filter((cu) => cu.typesol! > cu[impl]!).length };
  };
  const [a, n, p] = [count("anchor"), count("native"), count("pinocchio")];
  const programs = Object.keys(r.official.programs).length;
  return (
    `Across ${programs} programs from \`${r.official.source.replace(/ \(.*\)$/, "")}\`, ${label} used fewer compute units than Anchor on ` +
    `${a.below} of ${a.n} instructions and fewer than native Rust on ${n.below} of ${n.n}. ` +
    `Compared with Pinocchio, ${label} used fewer on ${p.below} and more on ${p.above} of the ${p.n} instructions measured in both.`
  );
}

function render(file: string, content: string) {
  if (!check) writeFileSync(file, content);
  else if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== content) throw new Error(`Stale benchmark output: ${path.basename(file)}`);
}
const source = r.typehelm
  ? `[TypeHelm ${r.typehelm.version}](https://github.com/MMO-Coin/TypeHelm/commit/${commit}) ran ${r.rounds} rounds in LiteSVM using the [benchmark harness](https://github.com/typesol-lang/benchmarks/tree/${r.typehelm.harness}). [Measurements and toolchains](docs/benchmarks.json) · [Reproduce the run](docs/testing.md#benchmarks)`
  : `Historical TypeSOL results from the [upstream harness](https://github.com/typesol-lang/benchmarks), measured ${r.generated.slice(0, 10)}.`;

const readme = path.join(root, "README.md");
let text = readFileSync(readme, "utf8").replaceAll("\r\n", "\n");
for (const [name, body] of [
  ["bench:source", source],
  ["bench:table", table()],
  ["bench:official", official()],
] as const) {
  const start = `<!-- ${name} -->`;
  const end = `<!-- /${name} -->`;
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a < 0 || b < a) throw new Error(`README.md needs ${start} … ${end}`);
  text = text.slice(0, a + start.length) + "\n" + body + "\n" + text.slice(b);
}
if (r.typehelm) {
  // Keep only the measured suites and public fields. In particular, run.ts preserves earlier likeForLike runs.
  const { typehelm, generated, rounds, toolchain, programs, official } = r;
  const measured = Object.fromEntries(Object.entries(official!.programs).map(([name, { source, cu, binaryKb }]) => [name, { source, cu, binaryKb }]));
  render(
    snapshot,
    JSON.stringify(
      {
        typehelm,
        generated,
        rounds,
        toolchain,
        programs,
        official: { source: official!.source, generated: official!.generated, toolchain: official!.toolchain, programs: measured },
      },
      null,
      2,
    ) + "\n",
  );
}
for (const theme of ["dark", "light"] as const) render(path.join(root, `assets/readme/benchmarks-${theme}.svg`), svg(theme));
render(readme, text);
console.log(`README numbers from ${r.generated}: ${rows.length} instructions, ${label} below Pinocchio on ${wins}; ${official()}`);
