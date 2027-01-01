import * as lib from "node:zlib";
const { ZSTD_c_windowLog: c, ZSTD_d_windowLogMax: d } = lib.constants;
export const zstd =
  lib.zstdCompressSync && lib.zstdDecompressSync && c && d
    ? {
        compress(data, log) {
          return lib.zstdCompressSync(data, { params: { [c]: log } });
        },
        decompress(data, maxOutputLength, log) {
          return lib.zstdDecompressSync(data, { maxOutputLength, params: { [d]: log } });
        },
      }
    : undefined;
