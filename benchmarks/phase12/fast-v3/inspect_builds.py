"""Compare the same TypeHelm settings with and without the v3 backend."""
import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import struct

HERE = Path(__file__).resolve().parent


def verify(path, expected):
    if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError(f"Unexpected input: {path.name}")


def stack_accesses(path):
    elf = path.read_bytes()
    if elf[:6] == b"\x7fELF\x02\x01" and elf[40:48] == bytes(8):
        # Packed direct ELFs keep PT_LOAD entries but no section table.
        # Count only real instruction starts, skipping the upper LDDW slot.
        count = struct.unpack_from("<H", elf, 56)[0]
        if count not in (1, 2):
            raise ValueError("Unexpected packed segment count")
        header = 64 + (count - 1) * 56
        offset, size = (struct.unpack_from("<Q", elf, header + p)[0] for p in (8, 32))
        if len(elf) != offset + size or not size or size % 8 or elf[header:header+8] != struct.pack("<II", 1, 1):
            raise ValueError("Unexpected packed program header")
        loads = stores = 0
        while offset < len(elf):
            op, regs = elf[offset:offset + 2]
            loads += op == 0x79 and regs >> 4 == 10
            stores += op == 0x7b and regs & 15 == 10
            offset += 16 if op == 0x18 else 8
        if offset != len(elf):
            raise ValueError("Truncated wide literal")
        return loads, stores
    tool = Path(os.environ["TYPEHELM_V3_LLVM"]) / "bin/llvm-objdump"
    code = subprocess.check_output([tool, "-d", "--mcpu=v3", path], text=True)
    # Count static doubleword accesses using the frame pointer directly.
    # A stack slot can hold an addressable local or a spilled register.
    if not re.search(r"\bexit\b", code):
        raise ValueError("Missing v3 disassembly")
    loads = re.findall(r"\bldxdw\s+r\d+,\s*\[r10\b", code)
    stores = re.findall(r"\bstxdw\s+\[r10\b", code)
    return len(loads), len(stores)


def compare(before, after, lane, regressions=None, sample=None, by_operation=None):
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
            if by_operation is not None:
                # Signed success rows start with the compiler name. Signed
                # failure rows have no header and group by rejection reason.
                key = left[1] if lane == "signed" else left[2]
                by_operation.setdefault(key, []).append(delta)
            if regressions is not None and delta > 0:
                regressions.writerow([sample, lane, *left[1:3], left[3], left[stop], right[stop], delta])
    if wins + ties + losses == 0:
        raise ValueError(f"Missing measurements in {lane}")
    return [wins, ties, losses, round(total / (wins + ties + losses), 6)]


def allocation_report(work, directory="native-v3"):
    """Match the native pass counters to both local and Docker artifacts."""
    direct = directory != "native-v3"
    expected = json.loads((HERE.parent / directory / "optimized.json").read_text())["elfSha256"]
    fields = ["inputSlots", "outputSlots", "coalesced", "fused", "narrowed", "forwarded", "thunks"]
    with (work / "allocation.csv").open("w", newline="") as out:
        writer = csv.writer(out, lineterminator="\n")
        if direct:
            fields.append("lowering")
        writer.writerow(["profile", "program", *fields])
        for profile, programs in expected.items():
            for name, checksum in programs.items():
                reports = []
                for folder in ["bin/typehelm", "docker"]:
                    binary = work / profile / folder / (name + ".so")
                    verify(binary, checksum)
                    manifest = json.loads(binary.with_suffix(".build.json").read_text())
                    report = manifest["nativeV3"]
                    if direct:
                        report["lowering"] = manifest["directV3"]["status"]
                    if manifest["binary"] != checksum or report["status"] != "optimized":
                        raise ValueError(f"Unexpected native build for {profile}/{name}")
                    reports.append(report)
                if reports[0] != reports[1]:
                    raise ValueError(f"Different allocation reports for {profile}/{name}")
                writer.writerow([profile, name, *(reports[0][key] for key in fields)])


def main(original, fast, assembly, changes, regressions, operations=None, native=False, direct=False, flow=False, finance=False, fusion=False, dispatch=False, decode=False, reduce=False, abi=False, fixed=False, pool=False, div=False, claim=False, ops=False, settle=False, pack=False, trim=False, guard=False, blend=False, tune=False, fold=False, entry=False, scale=False):
    math = operations is not None
    builds = [(original, HERE), (fast, HERE.parent / "math-v3")] if math else [(original, HERE.parent), (fast, HERE)]
    if scale:
        builds = [(original, HERE.parent / "entry-v3"), (fast, HERE.parent / "scale-v3")]
        allocation_report(fast, "scale-v3")
    elif entry:
        builds = [(original, HERE.parent / "fold-v3"), (fast, HERE.parent / "entry-v3")]
        allocation_report(fast, "entry-v3")
    elif fold:
        builds = [(original, HERE.parent / "tune-v3"), (fast, HERE.parent / "fold-v3")]
        allocation_report(fast, "fold-v3")
    elif tune:
        builds = [(original, HERE.parent / "blend-v3"), (fast, HERE.parent / "tune-v3")]
        allocation_report(fast, "tune-v3")
    elif blend:
        builds = [(original, HERE.parent / "guard-v3"), (fast, HERE.parent / "blend-v3")]
        allocation_report(fast, "blend-v3")
    elif guard:
        builds = [(original, HERE.parent / "trim-v3"), (fast, HERE.parent / "guard-v3")]
        allocation_report(fast, "guard-v3")
    elif trim:
        builds = [(original, HERE.parent / "pack-v3"), (fast, HERE.parent / "trim-v3")]
        allocation_report(fast, "trim-v3")
    elif pack:
        builds = [(original, HERE.parent / "settle-v3"), (fast, HERE.parent / "pack-v3")]
        allocation_report(fast, "pack-v3")
    elif settle:
        builds = [(original, HERE.parent / "ops-v3"), (fast, HERE.parent / "settle-v3")]
        allocation_report(fast, "settle-v3")
    elif ops:
        builds = [(original, HERE.parent / "claim-v3"), (fast, HERE.parent / "ops-v3")]
        allocation_report(fast, "ops-v3")
    elif claim:
        builds = [(original, HERE.parent / "div-v3"), (fast, HERE.parent / "claim-v3")]
        allocation_report(fast, "claim-v3")
    elif div:
        builds = [(original, HERE.parent / "pool-v3"), (fast, HERE.parent / "div-v3")]
        allocation_report(fast, "div-v3")
    elif pool:
        builds = [(original, HERE.parent / "fixed-v3"), (fast, HERE.parent / "pool-v3")]
        allocation_report(fast, "pool-v3")
    elif fixed:
        builds = [(original, HERE.parent / "abi-v3"), (fast, HERE.parent / "fixed-v3")]
        allocation_report(fast, "fixed-v3")
    elif abi:
        builds = [(original, HERE.parent / "reduce-v3"), (fast, HERE.parent / "abi-v3")]
        allocation_report(fast, "abi-v3")
    elif reduce:
        builds = [(original, HERE.parent / "decode-v3"), (fast, HERE.parent / "reduce-v3")]
        allocation_report(fast, "reduce-v3")
    elif decode:
        builds = [(original, HERE.parent / "dispatch-v3"), (fast, HERE.parent / "decode-v3")]
        allocation_report(fast, "decode-v3")
    elif dispatch:
        builds = [(original, HERE.parent / "fusion-v3"), (fast, HERE.parent / "dispatch-v3")]
        allocation_report(fast, "dispatch-v3")
    elif fusion:
        builds = [(original, HERE.parent / "finance-v3"), (fast, HERE.parent / "fusion-v3")]
        allocation_report(fast, "fusion-v3")
    elif finance:
        builds = [(original, HERE.parent / "flow-v3"), (fast, HERE.parent / "finance-v3")]
        allocation_report(fast, "finance-v3")
    elif flow:
        builds = [(original, HERE.parent / "direct-v3"), (fast, HERE.parent / "flow-v3")]
        allocation_report(fast, "flow-v3")
    elif direct:
        builds = [(original, HERE.parent / "native-v3"), (fast, HERE.parent / "direct-v3")]
        allocation_report(fast, "direct-v3")
    elif native:
        builds = [(original, HERE.parent / "math-v3"), (fast, HERE.parent / "native-v3")]
        allocation_report(fast)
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
    if math:
        groups = csv.writer(operations, lineterminator="\n")
        groups.writerow(["profile", "sample", "lane", "operation", "faster", "tied", "slower",
                         "min_delta_cu", "mean_delta_cu", "max_delta_cu"])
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
                buckets = {} if math else None
                pairs.writerow([profile, label, lane, *compare(*paths, lane, details, label, buckets)])
                if buckets:
                    for op, deltas in buckets.items():
                        groups.writerow([profile, label, lane, op, sum(d < 0 for d in deltas), deltas.count(0),
                                         sum(d > 0 for d in deltas), min(deltas),
                                         round(sum(deltas) / len(deltas), 6), max(deltas)])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("original", type=Path)
    parser.add_argument("fast", type=Path)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--math-v3", action="store_true", help="compare the fast v3 run with the v3 math run")
    group.add_argument("--native-v3", action="store_true", help="compare the math run with the native v3 run")
    group.add_argument("--direct-v3", action="store_true", help="compare native v3 with direct v3")
    group.add_argument("--flow-v3", action="store_true", help="compare direct v3 with account and CPI lowering")
    group.add_argument("--finance-v3", action="store_true", help="compare account lowering with the finance backend")
    group.add_argument("--dispatch-v3", action="store_true", help="compare fusion with dispatch and specialized division")
    group.add_argument("--fusion-v3", action="store_true", help="compare finance with spill reduction and instruction fusion")
    group.add_argument("--decode-v3", action="store_true", help="compare dispatch with direct input decoding")
    group.add_argument("--reduce-v3", action="store_true", help="compare input decoding with arithmetic and size reductions")
    group.add_argument("--abi-v3", action="store_true", help="compare the tagged ABI profile with reduce-v3")
    group.add_argument("--pool-v3", action="store_true", help="compare pool arithmetic with fixed-v3")
    group.add_argument("--div-v3", action="store_true", help="specialize paired shares and 64-bit division")
    group.add_argument("--claim-v3", action="store_true", help="compact wide division and receipt pairs")
    group.add_argument("--ops-v3", action="store_true", help="reuse inputs across arithmetic and dispatch branches")
    group.add_argument("--settle-v3", action="store_true", help="optimize account reads and settlement programs")
    group.add_argument("--pack-v3", action="store_true", help="pack record checks and shorten arithmetic paths")
    group.add_argument("--trim-v3", action="store_true", help="shorten rejection paths and trim direct program code")
    group.add_argument("--guard-v3", action="store_true", help="batch token checks and validate the first signer before the tag")
    group.add_argument("--fixed-v3", action="store_true", help="compare fixed-point specialization with abi-v3")
    group.add_argument("--blend-v3", action="store_true", help="compare the blend and guard profiles")
    group.add_argument("--tune-v3", action="store_true", help="tune shared division, input sums and key comparisons")
    group.add_argument("--scale-v3", action="store_true", help="compare the scale and entry profiles")
    group.add_argument("--entry-v3", action="store_true", help="use the fresh VM entry profile with zero-initialized r0")
    group.add_argument("--fold-v3", action="store_true", help="fold redundant unsigned guards and shorten CPI pointer setup")
    args = parser.parse_args()
    with (
        (args.fast / "stack.csv").open("w", newline="") as assembly,
        (args.fast / "changes.csv").open("w", newline="") as changes,
        (args.fast / "checked-finance-regressions.csv").open("w", newline="") as regressions,
    ):
        if args.math_v3 or args.native_v3 or args.direct_v3 or args.flow_v3 or args.finance_v3 or args.fusion_v3 or args.dispatch_v3 or args.decode_v3 or args.reduce_v3 or args.abi_v3 or args.fixed_v3 or args.pool_v3 or args.div_v3 or args.claim_v3 or args.ops_v3 or args.settle_v3 or args.pack_v3 or args.trim_v3 or args.guard_v3 or args.blend_v3 or args.tune_v3 or args.fold_v3 or args.entry_v3 or args.scale_v3:
            with (args.fast / "operations.csv").open("w", newline="") as operations:
                main(args.original, args.fast, assembly, changes, regressions, operations, args.native_v3, args.direct_v3, args.flow_v3, args.finance_v3, args.fusion_v3, args.dispatch_v3, args.decode_v3, args.reduce_v3, args.abi_v3, args.fixed_v3, args.pool_v3, args.div_v3, args.claim_v3, args.ops_v3, args.settle_v3, args.pack_v3, args.trim_v3, args.guard_v3, args.blend_v3, args.tune_v3, args.fold_v3, args.entry_v3, args.scale_v3)
        else:
            main(args.original, args.fast, assembly, changes, regressions)
