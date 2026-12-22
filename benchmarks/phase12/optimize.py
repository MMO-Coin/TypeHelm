"""Compare opt-in builds to a completed Phase 12 run. The baseline stays read-only."""
from collections import Counter
import argparse
from concurrent.futures import ThreadPoolExecutor
import csv
import json
import os
from pathlib import Path
import subprocess
from tempfile import mkdtemp

from replay import ACTIONS, COMPILERS, digest, measure, require
from report import measurements, rows, stats

HERE = Path(__file__).resolve().parent
CLI = HERE.parents[1] / "dist/bin.js"
LANES = ("signed", "good", "failure", "bad")
FLAGS = {"checked": "const OPTIMIZE_CU = true;",
         "compact": "const OPTIMIZE_CU = true;\nconst COMPACT_ERRORS = true;"}


def options():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--fast-v3", action="store_true", help="use the opt-in v3 backend and its own score files")
    group.add_argument("--math-v3", action="store_true", help="also enable range analysis and fixed-point lowering")
    group.add_argument("--native-v3", action="store_true", help="add post-link register allocation and instruction fusion to the math build")
    group.add_argument("--direct-v3", action="store_true", help="enable direct lowering and the specialized fallback on top of native v3")
    group.add_argument("--flow-v3", action="store_true", help="also lower account operations, branches and transfers directly")
    group.add_argument("--finance-v3", action="store_true", help="add direct wide arithmetic and transfer optimizations")
    group.add_argument("--fusion-v3", action="store_true", help="promote private stack words and fuse financial operations")
    group.add_argument("--dispatch-v3", action="store_true", help="balance financial dispatch, specialize division and reuse CPI account views")
    group.add_argument("--decode-v3", action="store_true", help="read the loader input pointer, reject invalid inputs early and simplify arithmetic")
    group.add_argument("--reduce-v3", action="store_true", help="reduce arithmetic, validation and diagnostic instructions")
    group.add_argument("--abi-v3", action="store_true", help="balance dispatch and pack direct ELF binaries with the tagged ABI")
    group.add_argument("--fixed-v3", action="store_true", help="specialize bounded ratios and fixed-point powers")
    group.add_argument("--pool-v3", action="store_true", help="specialize positive pool shares and quotient correction")
    group.add_argument("--div-v3", action="store_true", help="specialize paired shares and 64-bit division")
    group.add_argument("--claim-v3", action="store_true", help="compact wide division and receipt pairs")
    group.add_argument("--ops-v3", action="store_true", help="reuse inputs across arithmetic and dispatch branches")
    group.add_argument("--settle-v3", action="store_true", help="optimize account reads and settlement programs")
    group.add_argument("--pack-v3", action="store_true", help="pack record checks and shorten arithmetic paths")
    group.add_argument("--trim-v3", action="store_true", help="shorten rejection paths and trim direct program code")
    group.add_argument("--guard-v3", action="store_true", help="batch token checks and validate the first signer before the tag")
    group.add_argument("--blend-v3", action="store_true", help="share output tails and defer initialization checks until an owner mismatch")
    group.add_argument("--tune-v3", action="store_true", help="tune shared division, input sums and key comparisons")
    group.add_argument("--scale-v3", action="store_true", help="inline paired ratios and share token comparison loads")
    group.add_argument("--entry-v3", action="store_true", help="use the fresh VM entry profile with zero-initialized r0")
    group.add_argument("--fold-v3", action="store_true", help="fold redundant unsigned guards and shorten CPI pointer setup")
    args = parser.parse_args()
    flags = FLAGS
    if any((args.fast_v3, args.math_v3, args.native_v3, args.direct_v3, args.flow_v3, args.finance_v3, args.fusion_v3, args.dispatch_v3, args.decode_v3, args.reduce_v3, args.abi_v3, args.fixed_v3, args.pool_v3, args.div_v3, args.claim_v3, args.ops_v3, args.settle_v3, args.pack_v3, args.trim_v3, args.guard_v3, args.blend_v3, args.tune_v3, args.fold_v3, args.entry_v3, args.scale_v3)):
        for feature in ("fast", "math", "native", "direct", "flow", "finance", "fusion", "dispatch", "decode", "reduce", "abi", "fixed", "pool", "div", "claim", "ops", "settle", "pack", "trim", "guard", "blend", "tune", "fold", "entry", "scale"):
            flags = {name: text + f"\nconst SBPF_V3_{feature.upper()} = true;" for name, text in flags.items()}
            if feature == "guard":
                flags = {name: text + "\nconst SBPF_V3_SIGNER_FIRST = true;" for name, text in flags.items()}
            if getattr(args, feature + "_v3"):
                return args.work.resolve(), flags, HERE / (feature + "-v3")
    return args.work.resolve(), flags, HERE


def build(source, output, docker=False):
    command = ["node", CLI, "build", source.name, "--sbpf", "v3", "--out", output]
    subprocess.run(command + (["--docker"] if docker else []), cwd=source.parent, check=True)
    return output / (source.stem + ".so")


def compile_profiles(work, scratch, baseline, profiles):
    result = {}
    for op in ("full", *ACTIONS):
        original = work / "src" / (op + ".ts")
        source = scratch / "default/src" / original.name
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_bytes(original.read_bytes())
        default = build(source, scratch / "default/bin")
        require(digest(default) == baseline["elfSha256"]["typehelm"][op], op + " default changed")
        for name, flags in profiles.items():
            root = scratch / name
            source = root / "src" / original.name
            source.parent.mkdir(parents=True, exist_ok=True)
            source.write_bytes(original.read_bytes() + b"\n" + flags.encode() + b"\n")
            binary = build(source, root / "bin/typehelm")
            require(digest(binary) == digest(build(source, root / "docker", True)), op + " Docker mismatch")
            result.setdefault(name, {})[op] = digest(binary)
    return result


def verify_outcomes(before, after, lane):
    # Ignore only CU and ELF size. Compare the exact TypeHelm rejection codes too.
    stop = -1 if lane == "failure" else -2
    for old, new in zip(rows(before), rows(after), strict=True):
        require(old[:stop] == new[:stop], "TypeHelm output changed in " + lane)


def replay_profile(work, root, label, release):
    folder = root / label
    folder.mkdir()
    (folder / "bin").symlink_to(root / "bin")
    for file in (work / label).glob("*.csv"):
        if not file.name.startswith("typehelm."):
            (folder / file.name).symlink_to(file)
    measure(folder, release, "typehelm")
    for lane in LANES:
        file = f"typehelm.{lane}.csv"
        verify_outcomes(work / label / file, folder / file, lane)
    return {lane: digest(folder / f"typehelm.{lane}.csv") for lane in LANES}


def summarize(work, scratch, jobs):
    with (scratch / "optimized.csv").open("w", newline="") as out:
        writer = csv.writer(out, lineterminator="\n")
        writer.writerow(["profile", "sample", "lane", "operation", "competitor", "typehelm_bytes",
                         "cases", "typehelm_mean_cu", "median_cu", "p95_cu", "max_cu",
                         "wins", "ties", "losses", "competitor_mean_cu"])
        for name, label in jobs:
            root = scratch / name
            for lane in LANES:
                def read(folder):
                    return measurements(folder, lane, {impl: Counter() for impl in COMPILERS})
                original = read(work / label)
                for key, values in read(root / label).items():
                    current = values["typehelm"]
                    ops = ("full",) if lane in ("good", "bad") else (key,) if key in ACTIONS else ACTIONS
                    size = sum((root / f"bin/typehelm/{op}.so").stat().st_size for op in ops)
                    metrics = stats(current, current)[:5]
                    for impl in COMPILERS:
                        previous = original[key][impl]
                        comparison = stats(previous, current)
                        other = "default" if impl == "typehelm" else impl
                        writer.writerow([name, label, lane, key, other, size, *metrics, *comparison[5:], comparison[1]])
                    if key == "all":
                        print(name, label, lane, size, metrics, flush=True)


def main(work, profiles, expected):
    os.umask(0o077)
    release = Path(os.environ.get("CARGO_TARGET_DIR", work / "target")).resolve() / "release"
    baseline = json.loads((HERE / "results.json").read_text())
    for label, data in baseline["samples"].items():
        for file, checksum in data["sha256"].items():
            require(digest(work / label / file) == checksum, "baseline changed: " + file)
    scratch = Path(mkdtemp(prefix="typehelm-opt-")).resolve()
    print("Scratch directory:", scratch, flush=True)
    binaries = compile_profiles(work, scratch, baseline, profiles)
    jobs = [(name, label) for name in profiles for label in ("reference", "holdout")]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = [pool.submit(replay_profile, work, scratch / name, label, release) for name, label in jobs]
        hashes = {f"{name}/{label}": task.result() for (name, label), task in zip(jobs, results, strict=True)}
    for name, artifacts in binaries.items():
        for op, checksum in artifacts.items():
            require(digest(scratch / name / f"bin/typehelm/{op}.so") == checksum, "ELF changed during replay")
    summarize(work, scratch, jobs)
    summary = {"baseline": digest(HERE / "results.json"), "flags": profiles, "elfSha256": binaries,
               "measurements": hashes, "scoresSha256": digest(scratch / "optimized.csv")}
    (scratch / "optimized.json").write_text(json.dumps(summary, sort_keys=True, indent=2) + "\n")
    for name in ("optimized.json", "optimized.csv"):
        if (expected / name).exists():
            require(digest(expected / name) == digest(scratch / name), name + " differs from recorded run")


if __name__ == "__main__":
    main(*options())
