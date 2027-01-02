#!/usr/bin/env bash
# On an ephemeral GitHub-hosted runner only. No publishing credentials in this job.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$RUNNER_ENVIRONMENT" == github-hosted ]]
[[ "$GITHUB_REPOSITORY" == MMO-Coin/TypeHelm && "$GITHUB_REF" == refs/heads/main ]]
[[ "$(git rev-parse HEAD)" == "$COMMIT" && "$(git rev-parse --is-shallow-repository)" == false ]]
if [[ -n "${FRESH_VERSION:-}" ]]; then
  [[ "$GITHUB_EVENT_NAME" == workflow_dispatch && "$FRESH_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  [[ "$(git rev-parse "refs/tags/v$FRESH_VERSION^{commit}")" == "$COMMIT" ]]
elif [[ "$COMMIT" != "$GITHUB_SHA" ]]; then
  [[ "$(git rev-parse "refs/tags/v$(node -p "require('./package.json').version")^{commit}")" == "$COMMIT" ]]
  git merge-base --is-ancestor "$COMMIT" "$GITHUB_SHA"
fi
[[ -z "${GH_TOKEN:-}" && -z "${GITHUB_TOKEN:-}" ]]
export PATH="$RUNNER_TEMP/tools/node_modules/.bin:$PATH"
export TYPEHELM_V16_WORKERS=2
export CARGO_NET_RETRY=5
export CARGO_BUILD_JOBS=3
export DOCKER_BUILDKIT=1
echo "Installing the interactive shells covered by the CLI tests"
sudo apt-get -o Acquire::Retries=3 update -qq
sudo apt-get -o Acquire::Retries=3 install -y --no-install-recommends zsh fish
test -x /usr/bin/zsh && test -x /usr/bin/fish || exit 1
tools="$RUNNER_TEMP/typehelm-sdk"
mkdir -p "$tools" "$HOME/.cache/solana/v1.52/platform-tools"
fetch_archive() {
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 4 --max-time 600 \
    "https://github.com/anza-xyz/$1" -o "$tools/download"
  echo "$2  $tools/download" | sha256sum -c -
}
echo "Installing checksummed Agave and platform-tools"
fetch_archive agave/releases/download/v3.1.10/solana-release-x86_64-unknown-linux-gnu.tar.bz2 \
  a7205ff29bcf0f7199740225ecae2b85a28ea9668892d5ec21bd9749882984a1
tar -xjf "$tools/download" -C "$tools" solana-release/bin/solana solana-release/bin/cargo-build-sbf solana-release/bin/platform-tools-sdk
# Some CLI tests deliberately replace PATH. Keep the real SDK discoverable
# under the runner's home, while tests with a clean HOME still see no SDK.
install_root="$HOME/.local/share/solana/install"
mkdir -p "$install_root"
ln -sT "$tools/solana-release" "$install_root/active_release"
export PATH="$install_root/active_release/bin:$PATH"
sdk="$install_root/active_release/bin/platform-tools-sdk/sbf"
fetch_archive platform-tools/releases/download/v1.52/platform-tools-linux-x86_64.tar.bz2 \
  8b3861e93daf085ec12b65c4fac374d9bec4587a3de16871da6b08ab0c1d907e
tar -xjf "$tools/download" -C "$HOME/.cache/solana/v1.52/platform-tools"
cargo-build-sbf --install-only --tools-version v1.52
test -x "$sdk/dependencies/platform-tools/llvm/bin/clang"
fetch_archive platform-tools/releases/download/v1.56/platform-tools-linux-x86_64.tar.bz2 \
  afdad6e0672942b00d69fc51ebde0d182c9b9ed21e078357fcedb50f921dae2d
tar -xjf "$tools/download" -C "$tools" ./llvm
export TYPEHELM_V3_LLVM="$tools/llvm"
"$TYPEHELM_V3_LLVM/bin/clang" --version
unlink "$tools/download"

echo "Checking recorded program hashes and building the test fixtures"
fetch_script=scripts/fetch-programs.sh
if [[ -z "${FRESH_VERSION:-}" || "$FRESH_VERSION" == 0.61.0 ]]; then
  # Use the tagged downloader with an isolated list of reviewed pins. Never
  # modify the candidate's tracked files or distribute the downloaded binaries.
  stage="$(mktemp -d "$RUNNER_TEMP/fixtures.XXXXXXXX")"
  mkdir -p "$stage/scripts" "$stage/test/programs"
  cp scripts/fetch-programs.sh "$stage/scripts/"
  cp test/programs/*.so "$stage/test/programs/"
  node --input-type=module > "$stage/test/programs/SOURCES.md" <<'NODE'
import {readFileSync} from 'node:fs';
import {fixtureSources} from '../automation/.github/release-reports.mjs';
process.stdout.write(fixtureSources(readFileSync('test/programs/SOURCES.md','utf8')));
NODE
  node ../automation/.github/release-fixture.mjs "$stage/test/programs/meteora_damm_v1.so"
  fetch_script="$stage/scripts/fetch-programs.sh"
fi
for attempt in 1 2 3; do
  if bash "$fetch_script" devnet; then break; else status=$?; fi
  if [[ $status == 3 || $attempt == 3 ]]; then exit "$status"; fi
  sleep 20
done
if [[ "$fetch_script" != scripts/fetch-programs.sh ]]; then
  for file in "$stage"/test/programs/*.so; do
    dest="test/programs/${file##*/}"
    if [[ -e "$dest" ]]; then cmp "$file" "$dest"; else cp "$file" "$dest"; fi
  done
fi
(cd test/anchor-twins && cargo-build-sbf --tools-version v1.52 -- --locked)
bash scripts/percolator-v16-reference/build.sh
bash scripts/percolator-v16-reference/probe.sh
# Limit cleanup to the throwaway reference build on this runner.
key="$(sha256sum scripts/percolator-v16-reference/Dockerfile | cut -c1-12)"
docker image rm "typesol-percolator-v16-reference:$key"
docker volume rm typesol-percolator-v16-cargo typesol-percolator-v16-cargo-git
docker builder prune --force
df -h .
echo "Running the full TypeHelm release preflight"
node scripts/release-preflight.ts
