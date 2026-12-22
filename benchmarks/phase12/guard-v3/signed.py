"""Replay the small signed programs against the normal guard builds."""
import csv
import os
from collections import defaultdict
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from optimize import ACTIONS, build, digest, require, verify_outcomes


def compile_small(source, output, name):
    text = source.read_text()
    require("SBPF_V3_GUARD" in text and "SBPF_V3_SIGNER_FIRST" in text, "expected guard-v3 inputs")
    entry = output / source.name
    entry.write_text(text + "\nconst SBPF_V3_SMALL=true;\n")
    native = build(entry, output / "bin" / name)
    docker = build(entry, output / "docker" / name, True)
    require(digest(native) == digest(docker), f"Docker mismatch for {source.name}")


def replay(runner, cwd, cases, baseline, name, suffixes):
    ok, bad = [cwd / f"{name}.{suffix}.csv" for suffix in suffixes]
    with ok.open("w") as out, bad.open("w") as err:
        subprocess.run([runner, name], cwd=cwd, check=True, stdout=out, stderr=err,
                       env=dict(os.environ, ROOTBIT_CASES=str(cases)))
    groups = defaultdict(lambda: [0, 0, 0])
    for file, lane in [(ok, "signed"), (bad, "failure")]:
        before = baseline / file.name
        verify_outcomes(before, file, lane)
        with before.open() as left, file.open() as right:
            a, b = csv.reader(left), csv.reader(right)
            if file == ok:
                next(a)
                next(b)
            for x, y in zip(a, b, strict=True):
                key = (x[1], "accepted") if file == ok else (x[0], x[2])
                index = -2 if file == ok else -1
                row = groups[key]
                row[0] += 1
                row[1] += int(x[index])
                row[2] += int(y[index])
    return groups


def main(work, run, liquidation, tmp, result):
    release = Path(os.environ.get("CARGO_TARGET_DIR", work / "target")).resolve() / "release/examples"
    normal = run / "compact"
    for op in ACTIONS:
        compile_small(normal / "src" / (op + ".ts"), tmp, "typehelm")
    compile_small(liquidation / "compact/liquidate.ts", tmp, "compact")
    with result.open("w", newline="") as out:
        writer = csv.writer(out, lineterminator="\n")
        writer.writerow(["sample", "operation", "case", "calls", "guard_cu", "small_cu",
                         "guard_bytes", "small_bytes", "rootbit_bytes"])
        for sample in ("reference", "holdout", "liquidation"):
            liq = sample == "liquidation"
            name = "compact" if liq else "typehelm"
            baseline = liquidation if liq else normal / sample
            other = liquidation if liq else work
            runner = "liquidation12" if liq else "settlement12"
            suffixes = ("ok", "fail") if liq else ("signed", "failure")
            data = replay(release / runner, tmp, other / ("cases.csv" if liq else sample + "/cases.csv"),
                          baseline, name, suffixes)
            require(sum(n for n, _, _ in data.values()) == (100000 if liq else 320000), "incomplete replay")
            for (op, case), (count, guard, small) in sorted(data.items()):
                require(count == 10000, "unexpected group size")
                paths = [(liquidation if liq else normal, name), (tmp, name), (other, "rootbit")]
                sizes = [(root / "bin" / compiler / (op + ".so")).stat().st_size for root, compiler in paths]
                writer.writerow([sample, op, case, count, guard / count, small / count, *sizes])


if __name__ == "__main__":
    with TemporaryDirectory(prefix="typehelm-signed-") as scratch:
        work, run, liquidation, result = (Path(x).resolve() for x in sys.argv[1:])
        main(work, run, liquidation, Path(scratch), result)
