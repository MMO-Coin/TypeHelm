/** Structural proof errors are independent of transaction compatibility and program errors. */
export type ProofLengthErrorCode = "INVALID_METADATA_LENGTH" | "INVALID_PROOF_DEPTH" | "INVALID_PROOF_LENGTH";
export type ProofErrorCode = ProofLengthErrorCode | "INVALID_PROOF_FORMAT" | "NON_CANONICAL_PROOF" | "CONTEXT_UNAVAILABLE" | "CONTEXT_MISMATCH";

export class ProofError extends Error {
  readonly name: string = "ProofError";

  constructor(
    readonly code: ProofErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export class ProofFormatError extends ProofError {
  readonly name = "ProofFormatError";
  declare readonly code: ProofLengthErrorCode;

  constructor(
    code: ProofLengthErrorCode,
    readonly actual: number,
    readonly min: number,
    readonly max: number,
  ) {
    super(code, `${code}: expected ${min === max ? min : min + ".." + max}, received ${actual}`);
  }
}
