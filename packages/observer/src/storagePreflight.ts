import { statfsSync } from "node:fs";
import { HistoryError } from "@typehelm/history";
export function preflight(path: string, required: bigint, reserve = 64n * 1024n * 1024n) {
  if (required < 0n || reserve < 0n) throw new HistoryError("INVALID_LIMIT", "Negative disk requirement");
  const { bsize, bavail } = statfsSync(path, { bigint: true });
  const available = bsize * bavail;
  if (bsize <= 0n || available < required + reserve) throw new HistoryError("LIMIT_EXCEEDED", "Insufficient disk reserve");
  return { available, required, reserve };
}
