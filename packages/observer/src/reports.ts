import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import {
  defaultReconstructionLimits,
  compareReconstructionReceipts,
  encodeReconstructionReceipt,
  type PortableReconstructionReceipt,
} from "@typehelm/history/reconstruction";
import { file, json, ObserverError } from "./config.js";

export function report(command: string, fields: object, exit = 0) {
  process.stdout.write(json({ schemaVersion: 1, command, ...fields }) + "\n");
  return exit;
}

export function receiptReport(receipt: PortableReconstructionReceipt) {
  const { status, root, expectedRecords, retrievedRecords, readyRecords, missingRecords, remainingRecords, disputedRecords } = receipt.summary;
  return {
    finding: status,
    rootHash: root.hash,
    leafCount: root.leafCount,
    expectedRecords,
    retrievedRecords,
    readyRecords,
    missingRecords,
    remainingRecords,
    disputedRecords,
    commitmentDigest: receipt.commitmentDigest,
    receiptDigest: receipt.digest,
  };
}

// A link publishes the fully synced file without replacing an existing target.
export async function writeReceipt(path: string, receipt: PortableReconstructionReceipt) {
  const bytes = await encodeReconstructionReceipt(receipt);
  const temp = path + "." + randomUUID() + ".tmp";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ObserverError("OUTPUT_EXISTS", "Choose a new receipt output file.");
      throw error;
    }
  } finally {
    unlinkSync(temp);
  }
}

export async function compareFiles(left: string, right: string) {
  const cap = defaultReconstructionLimits.maxReceiptBytes;
  const result = await compareReconstructionReceipts(file(left, cap), file(right, cap));
  const exit = result.status === "matched" ? 0 : result.status === "incomplete" || result.status === "insufficient-data" ? 3 : 1;
  return report("compare", { ...result, localization: "insufficient-data" }, exit);
}
