"""Replay untagged TypeHelm programs with the pinned finance oracle."""
import csv
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import mkdtemp

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from harness import replace
from optimize import build
from replay import digest, require
from report import OPERATIONS, rows, stats


def runner(work, out):
    # Register a new untagged port without changing the tagged runner or oracle.
    harness = out / "harness"
    shutil.copytree(work / "rootbit/suite/harness", harness, ignore=shutil.ignore_patterns("target"))
    folder = harness / "src/bin"
    source = (folder / "phase12.rs").read_text()
    (folder / "phase24raw.rs").write_text(replace(source, "rootbit typehelm lean rattlec",
                                                "rootbit typehelm lean rattlec rawhelm"))
    target = Path(os.environ.get("CARGO_TARGET_DIR", work / "target")).resolve()
    subprocess.run(["cargo", "build", "--locked", "--release", "--bin", "phase24raw",
                    "--target-dir", target], cwd=harness, check=True, env=dict(os.environ, RUSTUP_TOOLCHAIN="1.100.1"))
    return target / "release/phase24raw"


def summarize(writer, mode, sample, lane, path, tagged, peer, size):
    groups = {key: ([], [], []) for key in OPERATIONS}
    readers = [rows(f) for f in (path, tagged, peer)]
    for reader in readers:
        require(next(reader) == ["impl", "group", "operation", "case", "cu", "bytes"], "header")
    for raw, old, root in zip(*readers, strict=True):
        require(raw[0] == "rawhelm" and old[0] == "typehelm" and root[0] == "rootbit", "port")
        require(raw[1:4] == old[1:4] and raw[2:4] == root[2:4], "case or TypeHelm status changed")
        require(int(raw[5]) == size, "unexpected program size")
        for values, row in zip(groups[raw[2]], (raw, old, root), strict=True):
            values.append(int(row[4]))
    groups["all"] = tuple([v for g in groups.values() for v in g[i]] for i in range(3))
    for op, (raw, old, root) in groups.items():
        require(len(raw) == (140000 if op == "all" else 10000), "incomplete sample")
        current, prev, rival = (stats(r, raw) for r in (raw, old, root))
        writer.writerow([mode, sample, lane, op, size, *current[:5], prev[1], rival[1], *prev[5:], *rival[5:]])


def main(work, tagged):
    os.umask(0o077)
    out = Path(mkdtemp(prefix="typehelm-raw-")).resolve()
    print("Scratch directory:", out, flush=True)
    binary = runner(work, out)
    proof = json.loads((tagged / "optimized.json").read_text())
    reference = json.loads((HERE.parent / "results.json").read_text())
    hashes = {}
    with (out / "raw.csv").open("w", newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(["profile", "sample", "lane", "operation", "bytes", "calls", "mean_cu",
                         "median", "p95", "max", "tagged_cu", "rootbit_cu", "faster", "tied",
                         "slower", "wins", "ties", "losses"])
        for mode in ("checked", "compact"):
            base = out / mode
            source = base / "src/full.ts"
            source.parent.mkdir(parents=True)
            text = (tagged / mode / "src/full.ts").read_bytes()
            require(text == (work / "src/full.ts").read_bytes() + b"\n" + proof["flags"][mode].encode() + b"\n",
                    "unexpected tagged source")
            source.write_bytes(text + b"const SBPF_V3_RAW = true;\n")
            elf = build(source, base / "bin/rawhelm")
            require(digest(elf) == digest(build(source, base / "docker", True)), "raw Docker mismatch")
            manifest = json.loads(elf.with_suffix(".build.json").read_text())
            require(manifest["rawAbi"] == {"inputBytes": 80, "accountBytes": 48}, "unexpected raw format")
            hashes[mode] = digest(elf)
            for sample in ("reference", "holdout"):
                folder = base / sample
                folder.mkdir()
                (folder / "bin").symlink_to(base / "bin")
                for lane, name in [("good", "full.csv"), ("bad", "bad.csv")]:
                    original = work / sample / name
                    (folder / name).symlink_to(original)
                    path = folder / f"rawhelm.{lane}.csv"
                    old = tagged / mode / sample / f"typehelm.{lane}.csv"
                    rival = work / sample / f"rootbit.{lane}.csv"
                    require(digest(old) == proof["measurements"][f"{mode}/{sample}"][lane], "tagged replay")
                    for f in (original, rival):
                        require(digest(f) == reference["samples"][sample]["sha256"][f.name], "baseline changed")
                    with path.open("w") as log:
                        subprocess.run([binary, "--full", "rawhelm", *(["--reject"] if lane == "bad" else [])],
                                       cwd=folder, stdout=log, check=True)
                    summarize(writer, mode, sample, lane, path, old, rival, elf.stat().st_size)
                    hashes[str(path.relative_to(out))] = digest(path)
            require(hashes[mode] == digest(elf), "binary changed")
    hashes["raw.csv"] = digest(out / "raw.csv")
    (out / "raw.json").write_text(json.dumps(hashes, sort_keys=True, indent=2) + "\n")


if __name__ == "__main__":
    main(*(Path(p).resolve() for p in sys.argv[1:]))
