"""Replay the fifth signed action separately from the frozen four-action baseline."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import csv
import json
import os
from pathlib import Path
from shutil import copyfile, copytree
import subprocess
import sys
from tempfile import mkdtemp

from harness import replace
from optimize import HERE, build, options
from replay import digest, require
from report import FAILURES, rows, stats

NAMES = ("rootbit", "lean", "rattlec", "default", "checked", "compact")
REJECT = (*FAILURES, "healthy", "overclose")


def sources(work, profiles):
    # Branch from repayment, which already debits n from the debt and has identical account checks.
    source = (work / "src/repay.ts").read_text()
    source = replace(source, 'require(n<=v,"bounds");', 'require(v*100n>y*80n && n<=v/2n,"bounds");')
    source = replace(source, "const q=n*y/v;", "const q=n*105n/100n;")
    for name, flags in {"default": "", **profiles}.items():
        entry = Path(name, "liquidate.ts")
        entry.parent.mkdir()
        entry.write_text(source + "\n" + flags + "\n")
        elf = build(entry.resolve(), Path("bin", name).resolve())
        require(digest(elf) == digest(build(entry.resolve(), Path("docker", name).resolve(), True)), name)

    code = replace((HERE / "settle.rt").read_text(), "// QUOTE",
                   "if v * 100 <= y * 80 || n > v / 2 { return 4; } let q = n * 105 / 100; let updated = v - n;")
    Path("liquidate.rt").write_text(code)
    copyfile(work / "src/cpi.rt", "cpi.rt")
    code = (work / "app/Cases.lean").read_text()
    code = replace(code, "  let q := if mode == 1", """  if mode == 5 then need (v*100 > y*80 && n <= v/2)
  let q := if mode == 5 then n*105/100 else if mode == 1""")
    code = replace(code, "let next := if mode == 1", "let next := if mode == 5 then v-n else if mode == 1")
    code = replace(code, "end Cases", "def liquidate (p : Ptr) : SolanaM Unit := market p 5\nend Cases")
    Path("Cases.lean").write_text(code)
    Path("Emit.lean").write_text(replace((work / "app/Emit.lean").read_text(),
                                         "[`Cases.swap, `Cases.stake, `Cases.repay, `Cases.fill]", "[`Cases.liquidate]"))


def prepare(work, release, profiles):
    for name in NAMES:
        Path("bin", name).mkdir(parents=True)
    sources(work, profiles)
    subprocess.run([sys.executable, work / "rootbit/rootbit.py", work / "rootbit/integrated/liquidate.root",
                    "-o", "bin/rootbit/liquidate.so"], check=True)
    subprocess.run([release / "rattlec", "build", "liquidate.rt", "-o", "bin/rattlec/liquidate.so"], check=True)
    env = dict(os.environ, LEAN_PATH=f"{work}/app/.lake/build/lib/lean:{Path.cwd()}")
    subprocess.run(["lean", "-o", "Cases.olean", "Cases.lean"], check=True, env=env)
    subprocess.run(["lean", "--run", "Emit.lean"], check=True, env=env)
    copyfile("liquidate.so", "bin/lean/liquidate.so")

    # Keep the original fifth program address and all transaction checks. No other actions run here.
    copytree(work / "rootbit/defi/harness", "harness")
    source = Path("harness/examples/settlement12.rs").read_text()
    start = source.index("        let liquidation =")
    end = source.index("            let pid =", start)
    source = source[:start] + '        for (i, g) in [(4, &"liquidate")] {\n' + source[end:]
    source = replace(source, 'if case == "second" {\n                            assert_eq!(calls',
                     '''if matches!(case, "healthy" | "overclose") {
                            assert_eq!(calls(&err.meta.logs), 0, "late liquidation check");
                        }
                        if case == "second" {
                            assert_eq!(calls''')
    Path("harness/examples/liquidation12.rs").write_text(source)
    subprocess.run(["cargo", "build", "--release", "--locked", "--manifest-path", "harness/Cargo.toml",
                    "--example", "liquidation12"], check=True,
                   env=dict(os.environ, CARGO_TARGET_DIR=str(release.parent), RUSTUP_TOOLCHAIN="1.100.1"))


def run(release, name):
    with open(name + ".ok.csv", "w") as out, open(name + ".fail.csv", "w") as err:
        subprocess.run([release / "examples/liquidation12", name], env=dict(os.environ, ROOTBIT_CASES="cases.csv"),
                       stdout=out, stderr=err, check=True)


def collect(inputs, name, directory=Path(".")):
    good = rows(directory / (name + ".ok.csv"))
    next(good)
    bad = rows(directory / (name + ".fail.csv"))
    values = {"accepted": [], **{case: [] for case in REJECT}, "rejected": []}
    outcomes = []
    categories = Counter()
    for (_, key, amount, _, collateral, debt), row in zip(inputs, good, strict=True):
        require(debt * 5 > collateral * 4 and 2 * amount <= debt, "invalid liquidation vector")
        require(row[:3] == [name, "liquidate", str(key)], "out of order")
        require(list(map(int, row[4:6])) == [amount, amount * 21 // 20], "unexpected payout")
        outcomes.append(row[1:6])
        values["accepted"].append(int(row[6]))
        for case in REJECT:
            failure = next(bad)
            require(failure[:3] == ["liquidate", str(key), case], "unpaired rejection")
            require((case == "second") == (failure[3] == "UnbalancedInstruction"), "wrong CPI failure")
            outcomes.append(failure[:4])
            categories[case + "/" + failure[3]] += 1
            values[case].append(int(failure[4]))
            values["rejected"].append(int(failure[4]))
    require(next(bad, None) is None, "extra failure results")
    require(all(0 < cu < 200000 for group in values.values() for cu in group), "invalid compute")
    return values, outcomes, categories


def main(work, profiles, expected):
    os.umask(0o077)
    release = Path(os.environ.get("CARGO_TARGET_DIR", work / "target")).resolve() / "release"
    sys.path.insert(0, str(work / "rootbit/integrated"))
    from stress import generate
    scratch = Path(mkdtemp(prefix="typehelm-liquidation-")).resolve()
    print("Scratch directory:", scratch, flush=True)
    os.chdir(scratch)
    prepare(work, release, profiles)
    cases = [row for row in generate(260005, 10000) if row[0] == "liquidate"]
    require(len(cases) == len({c[1] for c in cases}) == 10000, "case count")
    with open("cases.csv", "w", newline="") as out:
        writer = csv.writer(out, lineterminator="\n")
        writer.writerow(["action", "seed", "amount", "x", "y", "v"])
        writer.writerows(cases)
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda name: run(release, name), NAMES))
    results = {name: collect(cases, name) for name in NAMES}
    for name in NAMES:
        require(results[name][1][::10] == results["default"][1][::10], "signed action mismatch")
    for name in profiles:
        require(results[name][1] == results["default"][1], "TypeHelm error changed")
    with open("liquidation.csv", "w", newline="") as out:
        writer = csv.writer(out, lineterminator="\n")
        writer.writerow(["case", "compiler", "elf_bytes", "cases", "mean_cu", "median_cu", "p95_cu", "max_cu",
                         "checked_wins", "ties", "checked_losses"])
        for group in results["checked"][0]:
            for name in NAMES:
                summary = stats(results[name][0][group], results["checked"][0][group])
                size = Path("bin", name, "liquidate.so").stat().st_size
                writer.writerow([group, name, size, *summary])
                if group in ("accepted", "rejected"):
                    print(group, name, size, summary)
    evidence = {"seed": 260005, "errors": {k: v[2] for k, v in results.items()},
                "hashes": {str(f): digest(f) for f in [*Path().glob("*.csv"), *Path("bin").glob("*/*.so")]}}
    Path("liquidation.json").write_text(json.dumps(evidence, indent=2, sort_keys=True) + "\n")
    for file in ("liquidation.csv", "liquidation.json"):
        if (expected / file).exists():
            require(digest(file) == digest(expected / file), "replay mismatch: " + file)


if __name__ == "__main__":
    main(*options())
