"""Compare Phase 37 and 38 small signed builds on the same inputs."""
import csv
import subprocess
import os
import sys
from collections import Counter, defaultdict
from pathlib import Path
from tempfile import TemporaryDirectory

here = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(here / "guard-v3"))
from signed import ACTIONS, replay, require

work, old, new, old_liq, new_liq, output, comparison = (Path(x).resolve() for x in sys.argv[1:])
release = Path(os.environ.get("CARGO_TARGET_DIR", work / "target")).resolve() / "release/examples"
summary = defaultdict(Counter)
peer = defaultdict(Counter)
costs = defaultdict(Counter)
with TemporaryDirectory(prefix="signed-compare-") as temp:
    builds = []
    for phase, run, liq in [(37, old, old_liq), (38, new, new_liq)]:
        folder = Path(temp) / str(phase)
        folder.mkdir()
        builds.append(folder)
        for op in [*ACTIONS, "liquidate"]:
            is_liq = op == "liquidate"
            source = (liq / "compact" if is_liq else run / "compact/src") / (op + ".ts")
            entry = folder / source.name
            entry.write_text(source.read_text() + "\nconst SBPF_V3_SMALL=true;\n")
            require(("SBPF_V3_SCALE" in entry.read_text()) == (phase == 38), "profile mismatch")
            dest = folder / "bin" / ("compact" if is_liq else "typehelm")
            dest.mkdir(parents=True, exist_ok=True)
            artifact = dest / (op + ".so")
            subprocess.run(["node", "--input-type=module", "-e", """
import {build} from './dist/compiler/index.js';
import {writeClient} from './dist/tools/clientgen.js';
const [file, dest, op] = process.argv.slice(1);
const result=build(file,dest,"11111111111111111111111111111111",{sbpf:"v3"});
if(result.manifest.directV3.status!=="direct") throw Error(op);
writeClient(result.idl,dest+"/"+op+".client.ts");
""", entry, dest, op], cwd=here.parents[1], check=True)
            if phase == 38:
                path = artifact.with_suffix(".json")
                before = builds[0] / path.relative_to(folder)
                require(before.read_bytes() == path.read_bytes(), "IDL changed")
                require(before.with_suffix(".client.ts").read_bytes() == path.with_suffix(".client.ts").read_bytes(), "client changed")
    for sample in ["reference", "holdout", "liquidation"]:
        is_liq = sample == "liquidation"
        suffixes = ("ok", "fail") if is_liq else ("signed", "failure")
        name = "compact" if is_liq else "typehelm"
        for directory, run, liq in zip(builds, [old, new], [old_liq, new_liq], strict=True):
            baseline = liq if is_liq else run / "compact" / sample
            cases = liq / "cases.csv" if is_liq else work / sample / "cases.csv"
            runner = release / ("liquidation12" if is_liq else "settlement12")
            replay(runner, directory, cases, baseline, name, suffixes)
        for suffix in suffixes:
            accepted = suffix == suffixes[0]
            idx = -2 if accepted else -1
            left, right = [d / f"{name}.{suffix}.csv" for d in builds]
            rootbit = (new_liq if is_liq else work / sample) / f"rootbit.{suffix}.csv"
            with left.open() as a, right.open() as b, rootbit.open() as c:
                prior, current, reference = csv.reader(a), csv.reader(b), csv.reader(c)
                if accepted:
                    require(next(prior) == next(current) == next(reference), "column mismatch")
                for x, y, z in zip(prior, current, reference, strict=True):
                    # Match action, seed and payout on success. Rejection
                    # codes are compiler-specific, so pair on the case name.
                    require((y[1:idx] == z[1:idx]) if accepted else
                            (y[:3] == z[:3] and bool(y[3]) and bool(z[3])), "different reference case")
                    require(x[:idx] == y[:idx], "outcome changed")
                    key = (sample, x[1], "accepted") if accepted else (sample, x[0], x[2])
                    peer[key][int(y[idx]) - int(z[idx])] += 1
                    costs[key]["small"] += int(y[idx])
                    costs[key]["rootbit"] += int(z[idx])
                    summary[key][int(y[idx]) - int(x[idx])] += 1

require(len(summary) == 74 and all(d.total() == 10000 for d in summary.values()), "incomplete signed replay")
with output.open("w", newline="") as f:
    table = csv.writer(f, lineterminator="\n")
    table.writerow(["sample", "operation", "case", "faster", "tied", "slower", "min_delta", "max_delta"])
    for k, counts in sorted(summary.items()):
        table.writerow([*k, sum(v for n, v in counts.items() if n < 0), counts[0],
                        sum(v for n, v in counts.items() if n > 0), min(counts), max(counts)])
require(all(max(d) <= 0 for d in summary.values()), "individual signed regression")
require(all(max(d) < 0 for k, d in summary.items() if k[2] == "accepted"), "success did not improve")
with comparison.open("w", newline="") as f:
    table = csv.writer(f, lineterminator="\n")
    table.writerow(["sample", "operation", "case", "calls", "small_cu", "rootbit_cu", "wins", "ties", "losses"])
    for k, counts in sorted(peer.items()):
        n = counts.total()
        wins = sum(v for delta, v in counts.items() if delta < 0)
        table.writerow([*k, n, costs[k]["small"] / n, costs[k]["rootbit"] / n,
                        wins, counts[0], n - wins - counts[0]])
print("740,000 small signed calls matched with no CU increase")
