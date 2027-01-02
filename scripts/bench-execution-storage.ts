import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteJournal } from "@typehelm/cli/execution/node";
import { benchmarkRecovery, measure } from "./bench-recovery.ts";

export async function benchmarkStorage(rounds = 20) {
  const baseline = await benchmarkRecovery(rounds);
  const dir = mkdtempSync(join(tmpdir(), "typehelm-bench-"));
  const path = join(dir, "journal.db");
  try {
    const writer = await openSqliteJournal(path, { create: true });
    try {
      const reader = await openSqliteJournal(path);
      try {
        return { ...baseline, sqlite: await measure(writer, reader, rounds) };
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
