# Native TypeHelm build environment. The CLI supplies only the compiler, runtime,
# declarations, dependency lock and checksums. Program sources are mounted at run time.
# Unpacking: busybox's tar reads .tar.bz2, which the slim Node image cannot without installing bzip2.
FROM busybox:1.37.0-glibc@sha256:66a6306db78bf2dbf3487f293aa8d6990d8e506fdffab9cc43fe422becf886e4 AS sdk
ADD --checksum=sha256:a7205ff29bcf0f7199740225ecae2b85a28ea9668892d5ec21bd9749882984a1 \
    https://github.com/anza-xyz/agave/releases/download/v3.1.10/solana-release-x86_64-unknown-linux-gnu.tar.bz2 /dl/agave.tar.bz2
RUN mkdir /out && tar -xjf /dl/agave.tar.bz2 -C /out solana-release/bin/platform-tools-sdk/sbf/c && rm /dl/agave.tar.bz2

FROM busybox:1.37.0-glibc@sha256:66a6306db78bf2dbf3487f293aa8d6990d8e506fdffab9cc43fe422becf886e4 AS platform-tools
ADD --checksum=sha256:8b3861e93daf085ec12b65c4fac374d9bec4587a3de16871da6b08ab0c1d907e \
    https://github.com/anza-xyz/platform-tools/releases/download/v1.52/platform-tools-linux-x86_64.tar.bz2 /dl/platform-tools.tar.bz2
RUN mkdir -p /out/platform-tools && tar -xjf /dl/platform-tools.tar.bz2 -C /out/platform-tools && rm /dl/platform-tools.tar.bz2

FROM busybox:1.37.0-glibc@sha256:66a6306db78bf2dbf3487f293aa8d6990d8e506fdffab9cc43fe422becf886e4 AS llvm-v3
ADD --checksum=sha256:afdad6e0672942b00d69fc51ebde0d182c9b9ed21e078357fcedb50f921dae2d \
    https://github.com/anza-xyz/platform-tools/releases/download/v1.56/platform-tools-linux-x86_64.tar.bz2 /dl/v3.tar.bz2
RUN mkdir /out && tar -xjf /dl/v3.tar.bz2 -C /out ./llvm && test -x /out/llvm/bin/clang

# BuildKit downloads only the tools referenced by the selected final stage.
FROM node:24.22.2-bookworm-slim@sha256:c0a93797ee78814ae6d32fcca2561fdbbe423149c3f5389aad32d86e9fd85bd4 AS compiler

COPY --from=sdk /out/solana-release/bin/platform-tools-sdk/sbf/c /opt/solana/platform-tools-sdk/sbf/c
RUN test "$(uname -m)" = x86_64 || { echo "this image is linux/amd64 only (docker build --platform linux/amd64)" >&2; exit 1; }
ENV TYPEHELM_SBF_SDK=/opt/solana/platform-tools-sdk/sbf

WORKDIR /opt/typehelm
COPY compiler/package.json package-lock.json ./
ARG LOCK_SHA256
RUN echo "$LOCK_SHA256  package-lock.json" | sha256sum -c - \
    && npm ci --ignore-scripts --no-audit --no-fund --omit=dev \
    && npm cache clean --force

COPY compiler/ ./
COPY compiler.sha256 ./
ARG COMPILER_SHA256
# A private host umask can leave the copied compiler readable only by root.
# Normalize the packaged assets before switching to the runtime user.
RUN echo "$COMPILER_SHA256  compiler.sha256" | sha256sum -c - \
    && sha256sum -c compiler.sha256 \
    && chmod -R a+rX dist lib runtime && chmod a+r package.json

COPY <<'EOF' /opt/typehelm/container-build.mjs
import path from "node:path";
import { build } from "./dist/compiler/index.js";
import { writeClient } from "./dist/tools/clientgen.js";

const results = [];
for (const job of JSON.parse(process.argv[2])) {
  try {
    const { model, idl } = build(job.entry, job.out, job.address, { sbpf: job.sbpf, profile: job.profile });
    writeClient(idl, path.join(job.out, model.name + ".client.ts"));
    results.push({ name: model.name });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
console.log("TYPEHELM_RESULT " + JSON.stringify(results));
EOF

LABEL org.opencontainers.image.title="typehelm-build" \
      org.opencontainers.image.source="https://github.com/MMO-Coin/TypeHelm"
ENV HOME=/tmp
WORKDIR /src

FROM compiler AS sbpf-v3
COPY --from=llvm-v3 /out/llvm /opt/solana/v1.56/llvm
ENV TYPEHELM_V3_LLVM=/opt/solana/v1.56/llvm
USER node
RUN "$TYPEHELM_V3_LLVM/bin/clang" --version && "$TYPEHELM_V3_LLVM/bin/ld.lld" --version

FROM compiler AS sbpf-default
COPY --from=platform-tools /out/platform-tools /opt/solana/v1.52/platform-tools
RUN mkdir -p /opt/solana/platform-tools-sdk/sbf/dependencies \
    && ln -s /opt/solana/v1.52/platform-tools /opt/solana/platform-tools-sdk/sbf/dependencies/platform-tools \
    && touch /opt/solana/platform-tools-sdk/sbf/dependencies/platform-tools-v1.52.md \
    && /opt/solana/v1.52/platform-tools/llvm/bin/clang --version
USER node
