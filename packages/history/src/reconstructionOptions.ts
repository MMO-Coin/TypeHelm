import { pin } from "./archive.js";
import { HistoryError } from "./errors.js";
import { isDigest, treeContext, type MerkleRoot } from "./frontier.js";
import { resolveVerificationLimits } from "./limits.js";
import { validateVerificationPolicy } from "./policy.js";
import { resolveReconstructionLimits } from "./reconstructionLimits.js";
import { invalidReconstruction as invalid, reconstructionFields as fields, type ReconstructionOptions } from "./reconstructionTypes.js";

/** Snapshot trusted host options before opening a source. This checks context, never the contents of an archive. */
export async function validateReconstructionOptions(input: unknown) {
  const row = fields(input, ["schemaVersion", "policy", "expectedRoot", "manifestDigest", "catalogDigest", "limits", "verificationLimits"], "options");
  if (row.schemaVersion !== 1) {
    if (typeof row.schemaVersion === "number" && Number.isSafeInteger(row.schemaVersion) && row.schemaVersion > 1)
      throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported reconstruction version", { field: "schemaVersion", version: row.schemaVersion });
    invalid("schemaVersion");
  }
  const { manifestDigest, catalogDigest } = row;
  if (manifestDigest !== null && !isDigest(manifestDigest)) invalid("manifestDigest");
  if (catalogDigest !== null && !isDigest(catalogDigest)) invalid("catalogDigest");
  const policy = validateVerificationPolicy(row.policy);
  const root = fields(row.expectedRoot, ["schemaVersion", "algorithm", "treeId", "contextHash", "hash", "leafCount"], "expectedRoot");
  const expectedRoot = pin(root as unknown as MerkleRoot);
  const verificationLimits = resolveVerificationLimits(row.verificationLimits as ReconstructionOptions["verificationLimits"]);
  const limits = resolveReconstructionLimits(row.limits as ReconstructionOptions["limits"], verificationLimits);
  const binding = await treeContext(expectedRoot.treeId, policy.scope, manifestDigest);
  if (binding.contextHash !== expectedRoot.contextHash)
    throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "Reconstruction scope or manifest differs from the pinned tree", { field: "contextHash" });
  return Object.freeze({
    schemaVersion: 1,
    policy,
    expectedRoot,
    manifestDigest,
    catalogDigest,
    limits,
    verificationLimits,
  } as const satisfies ReconstructionOptions);
}
