"""Compare the same TypeHelm settings with and without the v3 backend."""
import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

HERE = Path(__file__).resolve().parent


def verify(path, expected):
    if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError(f"Unexpected input: {path.name}")


def stack_accesses(path):
    tool = Path(os.environ["TYPEHELM_V3_LLVM"]) / "bin/llvm-objdump"
    code = subprocess.check_output([tool, "-d", "--mcpu=v3", path], text=True)
    # Count static doubleword accesses using the frame pointer directly.
    # A stack slot can hold an addressable local or a spilled register.
    if not re.search(r"\bexit\b", code):
        raise ValueError("Missing v3 disassembly")
    loads = re.findall(r"\bldxdw\s+r\d+,\s*\[r10\b", code)
    stores = re.findall(r"\bstxdw\s+\[r10\b", code)
    return len(loads), len(stores)


def compare(before, after, lane, regressions=None, sample=None):
    stop = -1 if lane == "failure" else -2
    wins = ties = losses = total = 0
    with before.open() as a, after.open() as b:
        pair = zip(csv.reader(a), csv.reader(b), strict=True)
        if lane != "failure":
            if next(pair, None) is None:
                raise ValueError(f"Missing header in {lane}")
        for left, right in pair:
            if left[:stop] != right[:stop]:
                raise ValueError(f"Outcome changed in {lane}")
            delta = int(right[stop]) - int(left[stop])
            wins += delta < 0
            ties += delta == 0
            losses += delta > 0
            total += delta
            if regressions is not None and delta > 0:
                regressions.writerow([sample, lane, *left[1:3], left[3], left[stop], right[stop], delta])
    if wins + ties + losses == 0:
        raise ValueError(f"Missing measurements in {lane}")
    return [wins, ties, losses, round(total / (wins + ties + losses), 6)]


def main(original, fast, assembly, changes, regressions):
    builds = [(original, HERE.parent), (fast, HERE)]
    writer = csv.writer(assembly, lineterminator="\n")
    writer.writerow(["profile", "program", "old_bytes", "new_bytes", "old_ldxdw", "new_ldxdw", "old_stxdw", "new_stxdw"])
    for profile in ["checked", "compact"]:
        programs = {}
        for work, records in builds:
            proof = json.loads((records / "optimized.json").read_text())
            for op, checksum in proof["elfSha256"][profile].items():
                path = work / profile / "bin/typehelm" / (op + ".so")
                verify(path, checksum)
                programs.setdefault(op, []).append((path.stat().st_size, *stack_accesses(path)))
        for op, values in programs.items():
            writer.writerow([profile, op, *[v for pair in zip(*values, strict=True) for v in pair]])
    pairs = csv.writer(changes, lineterminator="\n")
    pairs.writerow(["profile", "sample", "lane", "faster", "tied", "slower", "mean_delta_cu"])
    slower = csv.writer(regressions, lineterminator="\n")
    slower.writerow(["sample", "lane", "group", "operation", "case", "old_cu", "new_cu", "delta_cu"])
    for label in ("reference", "holdout"):
        for profile in ("checked", "compact"):
            key = f"{profile}/{label}"
            for lane in ("signed", "good", "failure", "bad"):
                paths = []
                for work, records in builds:
                    path = work / key / f"typehelm.{lane}.csv"
                    proof = json.loads((records / "optimized.json").read_text())
                    verify(path, proof["measurements"][key][lane])
                    paths.append(path)
                details = slower if profile == "checked" and lane == "good" else None
                pairs.writerow([profile, label, lane, *compare(*paths, lane, details, label)])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("original", type=Path)
    parser.add_argument("fast", type=Path)
    args = parser.parse_args()
    with (
        (args.fast / "stack.csv").open("w", newline="") as assembly,
        (args.fast / "changes.csv").open("w", newline="") as changes,
        (args.fast / "checked-finance-regressions.csv").open("w", newline="") as regressions,
    ):
        main(args.original, args.fast, assembly, changes, regressions)
