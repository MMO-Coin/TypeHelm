/**
 * Refresh the README numbers from a four-way benchmark run (results.json of github.com/typesol-lang/benchmarks):
 * the dark and light charts in assets/readme, the table between the bench:table markers in README.md
 * and, between the bench:official markers, the counts of the official program-examples run (`official` in results.json,
 * written by the benchmarks' official.ts).
 *
 *   node scripts/readme-bench.ts ../benchmarks/results.json --typehelm <benchmark-repository-commit>
 *   node scripts/readme-bench.ts --check
 *
 * Run it in the same change as anything that moves the numbers, so the README never shows stale figures.
 */
import { comparison, examples, format } from "./readme-charts.ts";
import { replay } from "./readme-replay.ts";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface Toolchain {
  typesolBuild?: { sbpf: string };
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
    !/^\d+\.\d+\.\d+$/.test(r.typehelm.version) ||
    r.toolchain?.typesolBuild?.sbpf !== "v0" ||
    r.official?.toolchain?.typesolBuild?.sbpf !== "v0" ||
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

function table(): string {
  const head = `| Instruction | ${IMPLS.map((i) => i.column).join(" | ")} |\n| --- |${IMPLS.map(() => " ---: |").join("")}`;
  const body = rows.map((row) => `| ${row.name} | ${IMPLS.map((i) => (i.key === "typesol" ? `**${fmt(row.cu[i.key])}**` : fmt(row.cu[i.key]))).join(" | ")} |`);
  const size = `| binary, ${programs.join(" / ")} | ${IMPLS.map((i) => `${programs.map((p) => r.programs[p]!.binaryKb[i.key].toFixed(1)).join(" / ")} KB`).join(" | ")} |`;
  return [head, ...body, size].join("\n");
}

/** The official examples: on how many instructions the compiler uses fewer compute units than each of the others. */
function officialResults() {
  if (!r.official) throw new Error("results.json has no official run (official.ts)");
  const all = Object.values(r.official.programs).flatMap((p) => Object.values(p.cu));
  const count = (impl: Impl) => {
    const both = all.filter((cu) => cu[impl] !== undefined && cu.typesol !== undefined);
    return { n: both.length, below: both.filter((cu) => cu.typesol! < cu[impl]!).length, above: both.filter((cu) => cu.typesol! > cu[impl]!).length };
  };
  return IMPLS.slice(1).map((i) => ({ name: i.name, ...count(i.key) }));
}
const scores = officialResults();
function official(): string {
  if (!r.official) throw new Error("Missing official measurements");
  const [p, n, a] = scores;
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
const v3 = replay(root, text);
const starter = IMPLS.map((i) => ({ name: i.name, left: share(i.key), right: kb(i.key) }));
const best = rows.filter((row) => IMPLS.slice(1).every((i) => row.cu.typesol < row.cu[i.key])).length;
const headline = `${label} used the fewest compute units on ${best} of ${rows.length} instructions.`;
const badge = r.typehelm ? "TypeHelm " + r.typehelm.version : "TypeSOL";
const picture = (name: string, alt: string) => `<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/${name}-mobile-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/readme/${name}-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/${name}-dark.svg">
  <img alt="${alt}" src="assets/readme/${name}-light.svg" width="960">
</picture>`;
const units = (title: string) => ({ title, unit: "", digits: 2 });
const overview = picture(
  "benchmarks",
  headline + " " + starter.map((row) => `${row.name} ${row.left.toFixed(1)}% of Anchor’s CU, ${row.right.toFixed(1)} KB`).join(". ") + ".",
);
const replayChart = picture(
  "replay",
  "Mean compute units per call for signed transfers and calculations. " +
    v3.groups.map((g) => g.name + " • " + g.rows.map((r) => `${r.name} ${format(r.left, units(""))} and ${format(r.right, units(""))}`).join(", ")).join(". "),
);
const exampleChart = picture(
  "examples",
  label + " used fewer compute units than " + scores.map((s) => s.name + " on " + s.below + " of " + s.n + " instructions").join(", ") + ".",
);
const outcomes = v3.groups
  .map(({ name, rows }) => {
    const lowest = (metric: "left" | "right") =>
      rows
        .filter((r) => r[metric] === Math.min(...rows.map((x) => x[metric])))
        .map((r) => r.name)
        .join(" and ");
    const signed = lowest("left"),
      calculations = lowest("right");
    const result =
      signed === calculations
        ? signed + " used the fewest CU on average for both workloads."
        : signed + " used the fewest CU on average for transfers and " + calculations + " for calculations.";
    return `**${name}.** ${result}`;
  })
  .join("\n\n");
for (const [name, body] of [
  ["bench:overview", overview],
  [
    "bench:replay",
    replayChart + "\n\n" + outcomes + "\n\n[Reference data](" + v3.file + ") · [Compare workloads and error settings](https://typehelm.com/#calls)",
  ],
  ["bench:source", source],
  ["bench:table", table()],
  ["bench:official", exampleChart + "\n\n" + official()],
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
for (const theme of ["dark", "light"] as const) {
  for (const mobile of [false, true]) {
    const asset = (name: string, svg: string) => render(path.join(root, `assets/readme/${name}${mobile ? "-mobile" : ""}-${theme}.svg`), svg);
    asset(
      "benchmarks",
      comparison(
        theme,
        mobile,
        "Starter programs",
        `Counter, vault and escrow • ${r.rounds} LiteSVM rounds${r.typehelm ? " • SBPF v0" : ""}`,
        badge,
        [
          { title: mobile ? "CU vs. Anchor" : "Compute vs. Anchor", unit: "%", digits: 1 },
          { title: mobile ? "Binary size" : "Combined binary size", unit: " KB", digits: 1 },
        ],
        [{ name: "Lower is better", rows: starter }],
        headline,
      ),
    );
    asset("examples", examples(theme, mobile, badge, label, Object.keys(r.official!.programs).length, scores));

    asset(
      "replay",
      comparison(
        theme,
        mobile,
        "SBPF v3 • Tagged calls",
        `Mean CU per call • Phase ${v3.phase} reference sample • Lower is better`,
        "TypeHelm " + v3.version,
        [units("Signed transfers"), units("Calculations")],
        v3.groups,
        "40,000 successful and 280,000 rejected transfers • 140,000 calculations per outcome",
      ),
    );
  }
}
render(readme, text);
console.log(`README numbers from ${r.generated}: ${rows.length} instructions, ${label} below Pinocchio on ${wins}; ${official()}`);
