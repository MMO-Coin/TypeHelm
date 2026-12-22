"""Pair compact vault-first calls by input ID across both compilers and Rootbit."""
import csv
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from optimize import CLI
from replay import digest, require
from report import OPERATIONS, rows


def build(source, output):
    subprocess.run(["node", CLI, "build", source.name, "--sbpf", "v3", "--out", output],
                   cwd=source.parent, stdout=sys.stderr, check=True)
    return output / "full.so"


def replay(work, raw, target):
    source = target / "full.ts"
    source.write_bytes((raw / "compact/src/full.ts").read_bytes())
    proof = json.loads((raw / "raw.json").read_text())
    require(digest(build(source, target / "base")) == proof["compact"], "baseline ELF mismatch")
    with source.open("a") as f:
        f.write("\nconst SBPF_V3_HOT=10n;\nconst SBPF_V3_SMALL=true;\n")
    elf = build(source, target / "bin/rawhelm")
    runner = Path(os.environ.get("CARGO_TARGET_DIR", work / "target")).resolve() / "release/phase24raw"
    samples = json.loads((HERE.parent / "results.json").read_text())["samples"]
    for sample in ("reference", "holdout"):
        folder = target / sample
        folder.mkdir()
        (folder / "bin").symlink_to(target / "bin")
        for lane, filename in (("good", "full.csv"), ("bad", "bad.csv")):
            for name in (filename, f"rootbit.{lane}.csv"):
                file = work / sample / name
                require(digest(file) == samples[sample]["sha256"][name], f"unexpected input {name}")
            (folder / filename).symlink_to(work / sample / filename)
            args = [runner, "--full", "rawhelm"]
            if lane == "bad":
                args.append("--reject")
            with (folder / lane).open("w") as output:
                subprocess.run(args, cwd=folder, stdout=output, check=True)
    return elf.stat().st_size


def main(work, old, new, root):
    builds = [root / "entry", root / "scale"]
    sizes = []
    for raw, target in zip((old, new), builds, strict=True):
        target.mkdir()
        sizes.append(replay(work, raw, target))
    require(sizes[1] <= sizes[0], "combined ELF grew")
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(["sample", "lane", "operation", "calls", "phase37_cu", "phase38_cu", "rootbit_cu",
                     "faster", "tied", "slower", "max_delta_cu", "wins", "ties", "losses"])
    for sample in ("reference", "holdout"):
        for lane in ("good", "bad"):
            sources = [rows(folder / sample / lane) for folder in builds]
            sources.append(rows(work / sample / f"rootbit.{lane}.csv"))
            for reader in sources:
                require(next(reader) == ["impl", "group", "operation", "case", "cu", "bytes"], "header")
            groups = {op: [] for op in OPERATIONS}
            seen = set()
            for a, b, c in zip(*sources, strict=True):
                key = tuple(b[2:4])
                require(a[:4] == b[:4] and b[2:4] == c[2:4] and key not in seen, "unpaired call")
                seen.add(key)
                require([int(a[5]), int(b[5])] == sizes and sizes[1] < int(c[5]), "unexpected size")
                groups[b[2]].append((int(a[4]), int(b[4]), int(c[4])))
            for op, calls in groups.items():
                require(len(calls) == 10000, "incomplete operation")
                cost = [sum(v) / len(calls) for v in zip(*calls, strict=True)]
                delta = [b - a for a, b, c in calls]
                peer = [b - c for a, b, c in calls]
                require(max(delta) <= 0, f"per-call regression on {op}")
                if lane == "good" and op == "6":
                    require(max(delta) < 0 and max(peer) < 0, "withdrawal cost regression")
                if lane == "good" and op == "2":
                    require(sum(delta) < 0, "receipt cost did not improve")
                require(cost[1] < cost[2], f"mean exceeds Rootbit on {op}")
                writer.writerow([sample, lane, op, len(calls), *cost, sum(v < 0 for v in delta),
                                 delta.count(0), sum(v > 0 for v in delta), max(delta),
                                 sum(v < 0 for v in peer), peer.count(0), sum(v > 0 for v in peer)])


if __name__ == "__main__":
    with TemporaryDirectory(prefix="typehelm-paired-") as tmp:
        main(*(Path(arg).resolve() for arg in sys.argv[1:]), Path(tmp))
