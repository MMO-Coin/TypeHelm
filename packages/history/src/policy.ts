import { HistoryError } from "./errors.js";
import { scopeOf } from "./manifest.js";
import type { HistoricalScope, VerificationPolicy } from "./types.js";

const flags = ["requireSignature", "requireInclusion", "requireExecutionEvidence", "requireIndependentEvidence"] as const;
export type VerificationRequirements = Pick<VerificationPolicy, (typeof flags)[number]>;

function invalid(field: string): never {
  throw new HistoryError("INVALID_POLICY", "Invalid verification policy field: " + field, { field });
}

function fields(input: unknown, allowed: readonly string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("policy");
  const proto = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) invalid("policy");
  const values: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowed.includes(key)) invalid("fields");
    const item = Object.getOwnPropertyDescriptor(input, key);
    if (!item || !("value" in item)) invalid(key);
    values[key] = item.value;
  }
  return values;
}

/** Imported policies must specify every requirement. */
export function validateVerificationPolicy(input: unknown): VerificationPolicy {
  const row = fields(input, ["version", "scope", ...flags]);
  if (row.version !== 1) {
    if (typeof row.version === "number" && Number.isSafeInteger(row.version) && row.version > 1)
      throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported verification policy", { version: row.version });
    invalid("version");
  }
  const requirements = {} as Record<(typeof flags)[number], boolean>;
  for (const flag of flags) {
    const value = row[flag];
    if (typeof value !== "boolean") invalid(flag);
    requirements[flag] = value;
  }
  try {
    const scope = scopeOf(row.scope);
    return Object.freeze({ version: 1, scope, ...requirements });
  } catch (error) {
    if (error instanceof HistoryError && error.code === "INVALID_MANIFEST") invalid(error.details.field ?? "scope");
    throw error;
  }
}

/** Only host code should select a policy. All requirements default to enabled. */
export function createVerificationPolicy(scope: HistoricalScope, requirements: Partial<VerificationRequirements> = {}): VerificationPolicy {
  return validateVerificationPolicy({
    version: 1,
    scope,
    requireSignature: true,
    requireInclusion: true,
    requireExecutionEvidence: true,
    requireIndependentEvidence: true,
    ...fields(requirements, flags),
  });
}
