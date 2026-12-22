"""Replay the complete compact sample with a preferred selector or shared output tails."""
import csv
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from optimize import build
from replay import digest, require
from report import OPERATIONS, rows, stats


def main(work, raw, output, profile):
    runner = Path(os.environ.get("CARGO_TARGET_DIR", work / "target")).resolve() / "release/phase24raw"
    proof = json.loads((raw / "raw.json").read_text())
    baseline = json.loads((HERE.parent / "results.json").read_text())
    writer = csv.writer(output, lineterminator="\n")
    base = "blend_cu" if profile == "combined" else "trim_cu"
    writer.writerow(["sample", "lane", "operation", "cases", "bytes", base, profile + "_cu",
                     "rootbit_cu", "faster", "tied", "slower"])
    with TemporaryDirectory(prefix="typehelm-vault-") as scratch:
        root = Path(scratch)
        source = root / "full.ts"
        source.write_bytes((raw / "compact/src/full.ts").read_bytes())
        require(digest(build(source, root / "base")) == proof["compact"], "unexpected baseline")
        with source.open("a") as out:
            if profile in ("hot", "combined"):
                out.write("const SBPF_V3_HOT = 10n;\n")
            if profile in ("small", "combined"):
                out.write("const SBPF_V3_SMALL = true;\n")
        elf = build(source, root / "bin/rawhelm")
        if profile == "combined":
            require("SBPF_V3_BLEND" in source.read_text(), "expected a blend-v3 build")
            require(digest(elf) == digest(build(source, root / "docker", True)), "Docker mismatch")
        for sample in ("reference", "holdout"):
            folder = root / sample
            folder.mkdir()
            (folder / "bin").symlink_to(root / "bin")
            for lane, name in [("good", "full.csv"), ("bad", "bad.csv")]:
                original = work / sample / name
                rival = work / sample / f"rootbit.{lane}.csv"
                for file in (original, rival):
                    require(digest(file) == baseline["samples"][sample]["sha256"][file.name], "input changed")
                (folder / name).symlink_to(original)
                rel = f"compact/{sample}/rawhelm.{lane}.csv"
                require(digest(raw / rel) == proof[rel], "comparison changed")
                log = folder / f"{profile}.{lane}.csv"
                with log.open("w") as output:
                    subprocess.run([runner, "--full", "rawhelm", *(["--reject"] if lane == "bad" else [])],
                                   cwd=folder, stdout=output, check=True)
                groups = {op: ([], [], []) for op in OPERATIONS}
                sources = [rows(f) for f in (raw / rel, log, rival)]
                for reader in sources:
                    require(next(reader) == ["impl", "group", "operation", "case", "cu", "bytes"], "header")
                for old, new, peer in zip(*sources, strict=True):
                    require(old[:4] == new[:4] and old[2:4] == peer[2:4], "unpaired call")
                    for group, row in zip(groups[old[2]], (old, new, peer), strict=True):
                        group.append(int(row[4]))
                groups["all"] = tuple([x for group in groups.values() for x in group[i]] for i in range(3))
                for op, (old, new, peer) in groups.items():
                    require(len(old) == (140000 if op == "all" else 10000), "incomplete replay")
                    values = stats(old, new)
                    writer.writerow([sample, lane, op, len(old), elf.stat().st_size, stats(old, old)[1],
                                     stats(new, new)[1], stats(peer, peer)[1], *values[5:]])


if __name__ == "__main__":
    combined = sys.argv[-1] == "--combined"
    work, raw = (Path(arg).resolve() for arg in (sys.argv[1:-1] if combined else sys.argv[1:]))
    for profile in (("combined",) if combined else ("hot", "small")):
        with (raw / (profile + ".csv")).open("w", newline="") as output:
            main(work, raw, output, profile)
