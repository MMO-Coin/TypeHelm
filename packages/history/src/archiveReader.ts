import { byteView } from "./canonical.js";
import { HistoryError } from "./errors.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";

export type ArchiveSource = Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

export function invalidArchive(field: string): never {
  throw new HistoryError("INVALID_ARCHIVE", "Invalid history archive: " + field, { field });
}

// Own the current chunk. The producer may reuse its buffer on the next pull.
async function* chunks(source: ArchiveSource, limits: VerificationLimits, check: () => void, checkLength: (bytes: bigint) => void) {
  const input = source instanceof Uint8Array ? [source] : source;
  let consumed = 0n;
  for await (const value of input) {
    check();
    const bytes = byteView(value, "archiveChunk");
    assertWithinLimit("maxInFlightBytes", bytes.length, limits);
    consumed += BigInt(bytes.length);
    checkLength(consumed);
    if (bytes.length) yield bytes.slice();
  }
}

/** Read exact fields across arbitrary chunk boundaries without concatenating the archive. */
export class ArchiveReader {
  private readonly input: AsyncGenerator<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array();
  private offset = 0;
  private consumed = 0n;
  /** Bytes delivered to the decoder, excluding any read-ahead in the current chunk. */
  get position() {
    return this.consumed;
  }
  constructor(
    source: ArchiveSource,
    limits: VerificationLimits,
    private readonly check: () => void,
    checkLength: (bytes: bigint) => void,
  ) {
    this.input = chunks(source, limits, check, checkLength);
  }
  async read(size: number) {
    this.check();
    const result = new Uint8Array(size);
    let written = 0;
    while (written < size) {
      if (this.offset === this.chunk.length) {
        const part = await this.input.next();
        this.check();
        if (part.done) invalidArchive("truncated");
        this.chunk = part.value;
        this.offset = 0;
      }
      const length = Math.min(size - written, this.chunk.length - this.offset);
      result.set(this.chunk.subarray(this.offset, this.offset + length), written);
      this.offset += length;
      written += length;
    }
    this.consumed += BigInt(size);
    return result;
  }
  async end() {
    if (this.offset !== this.chunk.length || !(await this.input.next()).done) invalidArchive("trailingBytes");
    this.check();
  }
  async close() {
    await this.input.return(undefined);
  }
}
