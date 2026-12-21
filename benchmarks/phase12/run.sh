#!/usr/bin/env bash
# Run in a disposable Linux x64 development environment. No RPC or wallet.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
: "${TYPEHELM_V3_LLVM:?Set TYPEHELM_V3_LLVM to platform-tools v1.56/llvm}"
export RUSTUP_TOOLCHAIN=1.100.1 LEAN_NUM_THREADS=4 PYTHONDONTWRITEBYTECODE=1
export TYPEHELM_TOOLCHAIN=strict
unset ROOTBIT_LIQUIDATION
cd "$repo"
python3 "$here/test_report.py"
pnpm build
work=$(mktemp -d "${TMPDIR:-/tmp}/typehelm-compare.XXXXXXXX")
echo "Scratch directory: $work"
cd "$work"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$work/target}"
release="$CARGO_TARGET_DIR/release"
fetch() {
  git init -q "$1"
  git -C "$1" fetch -q --depth=1 "https://github.com/$2.git" "$3"
  git -C "$1" checkout -q --detach FETCH_HEAD
  test "$(git -C "$1" rev-parse HEAD)" = "$3"
}
fetch rootbit SrMessiSOL/rootbit b78b2a954b25d2167f8cccd33ccf21e82f547dc3
fetch vectors Lean-Client/lean-rattle d9db05979dbe443e50ad96aaa45c0f5a1b36365a
fetch rattlec RattleSolana/rattlec eee9c6df9c64ac21383cff5d95dbcc9b195991e5
fetch svm aeyakovenko/lean-svm 5b2e20c21a541cbc9bd908e2ec41543d656b4dc7
mkdir -p src bin/{rootbit,lean,rattlec,typehelm} app docker
cp -r svm/LeanSVM svm/lean-toolchain rootbit/bench/lean/lakefile.toml app/
python3 rootbit/compare/ports/high.py src
cp rootbit/integrated/{swap,stake,repay,fill}.ts src/
PYTHONPATH="$here" python3 - <<'PY'
from pathlib import Path
from harness import adapt
from ports import generate
adapt(Path("rootbit"))
generate(Path("src"), Path("rattlec"))
PY
cargo build --locked --release --manifest-path rattlec/Cargo.toml --bin rattlec
cargo build --locked --release --manifest-path rootbit/suite/harness/Cargo.toml --bin phase12
cargo build --locked --release --manifest-path rootbit/defi/harness/Cargo.toml --example settlement12

cp src/Finance.lean rootbit/compare/ports/EmitFinance.lean rootbit/integrated/{Cases,Emit}.lean app/
(
  cd app
  lean --version | grep 'version 4.36.0'
  lake build LeanSVM.Compiler.Driver LeanSVM.CPI LeanSVM.Math
  export LEAN_PATH="$PWD/.lake/build/lib/lean:$PWD"
  lean -s 65536 -o Finance.olean Finance.lean
  lean -s 65536 --run EmitFinance.lean
  lean -o Cases.olean Cases.lean
  lean --run Emit.lean
  cp ./*.so ../bin/lean/
) </dev/null

python3 rootbit/rootbit.py --compact-errors --range-opt rootbit/compare/full.root -o bin/rootbit/full.so
for op in swap stake repay fill; do
  python3 rootbit/rootbit.py "rootbit/integrated/$op.root" -o "bin/rootbit/$op.so"
done
# Preserve the old import name in the TypeScript fixtures to test compatibility.
# Only mount the public inputs in Docker. Keep generated keypairs outside src/.
for op in full swap stake repay fill; do
  "$release/rattlec" build "src/$op.rt" -o "bin/rattlec/$op.so"
  (cd src && node "$repo/dist/bin.js" build "$op.ts" --out ../bin/typehelm --sbpf v3)
  (cd src && node "$repo/dist/bin.js" build "$op.ts" --out ../docker --sbpf v3 --docker)
  cmp "bin/typehelm/$op.so" "docker/$op.so"
done

# Compare the published CLI separately. Its signed binaries must match. Its
# finance build fails the first accepted input, so it gets no finance score.
npm install --prefix npm053 --ignore-scripts --no-audit --no-fund @typehelm/cli@0.53.0
for op in full swap stake repay fill; do
  npm053/node_modules/.bin/typehelm build "src/$op.ts" --out bin/npm053 --sbpf v3
  if [[ $op != full ]]; then cmp "bin/typehelm/$op.so" "bin/npm053/$op.so"; fi
done
python3 "$here/replay.py" "$release"
python3 "$here/report.py"
if [[ -e "$here/results.json" ]]; then
  cmp results.json "$here/results.json"
  cmp scores.csv "$here/scores.csv"
fi
echo "Results: $work/results.json"
