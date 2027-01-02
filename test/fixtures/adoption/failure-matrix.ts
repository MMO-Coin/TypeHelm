import type { ExecutionIntent } from "../../../src/execution/types.js";
import { drivers, versions, perDriverVersion } from "../production/failure-matrix.ts";

type Request = Extract<ExecutionIntent, { kind: "transaction" }>;
// Use different valid values so malformed-input rejection cannot satisfy the identity check.
export const changes = {
  authority: (r) => ({ ...r, authority: r.beneficiary }),
  generation: (r) => ({ ...r, authorityGeneration: 9007199254740993n }),
  beneficiary: (r) => ({ ...r, beneficiary: r.feePayer }),
  sponsor: (r) => ({ ...r, feePayer: r.authority }),
  ceiling: (r) => ({ ...r, policy: { ...r.policy, maxTotalFeeLamports: r.policy.maxTotalFeeLamports + 1n } }),
} satisfies Record<string, (intent: Request) => ExecutionIntent>;
export const partitions = versions.flatMap((version) =>
  drivers.flatMap((driver) =>
    Object.keys(changes).map((name) => ({
      version,
      driver,
      change: name as keyof typeof changes,
      title: "v" + version + " " + driver + " rejects changed " + name,
    })),
  ),
);
export const expanded = partitions.length * perDriverVersion;
export const workers = [2, 8, 16, 32] as const;
export const raceLabel = (n: number) => "one SQLite owner across " + n + " workers";
