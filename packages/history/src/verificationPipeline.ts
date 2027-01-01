import { HistoryError } from "./errors.js";
import { resolveVerificationLimits, type VerificationLimits } from "./limits.js";

import type { ChunkReadOptions } from "./streaming.js";
type PipelineSignal = NonNullable<ChunkReadOptions["abortSignal"]>;
export interface PipelineOptions<I, O> {
  readonly limits?: Partial<VerificationLimits>;
  /** Upper bound for one input plus work buffers and its result until publication. */
  readonly reservationBytes: number;
  readonly abortSignal?: PipelineSignal;
  readonly retries?: number;
  prepare(input: I, signal: PipelineSignal, attempt: number): Promise<O>;
  publish(output: O, index: number): Promise<void>;
}
/** Acquire a full reservation before asking the producer for another job. */
export async function runOrderedPipeline<I, O>(source: Iterable<I> | AsyncIterable<I>, options: PipelineOptions<I, O>) {
  const { maxConcurrency, maxInFlightBytes } = resolveVerificationLimits(options.limits);
  const { reservationBytes: bytes, retries = 0, abortSignal } = options;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || !Number.isInteger(retries) || retries < 0 || retries > 16)
    throw new HistoryError("INVALID_LIMIT", "Invalid pipeline parameters");
  const width = Math.min(maxConcurrency, Math.floor(maxInFlightBytes / bytes));
  if (!width) throw new HistoryError("LIMIT_EXCEEDED", "Job exceeds in-flight budget");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  abortSignal?.addEventListener?.("abort", cancel);
  function check() {
    if (abortSignal?.aborted || controller.signal.aborted) throw new HistoryError("ABORTED", "Verification interrupted");
  }
  async function run(job: I) {
    for (let attempt = 0; ; attempt++) {
      check();
      try {
        return await options.prepare(job, controller.signal, attempt);
      } catch (error) {
        if (attempt >= retries || !(error instanceof HistoryError) || error.code !== "PROVIDER_UNAVAILABLE") throw error;
      }
    }
  }
  const queue: Promise<{ ok: true; value: O } | { ok: false; error: unknown }>[] = [];
  let published = 0,
    peakBytes = 0;
  async function drain() {
    const next = await queue[0]!;
    check();
    if (!next.ok) throw next.error;
    await options.publish(next.value, published++);
    queue.shift();
    check();
  }
  try {
    check();
    for await (const job of source) {
      check();
      queue.push(
        run(job).then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        ),
      );
      peakBytes = Math.max(peakBytes, queue.length * bytes);
      if (queue.length >= width) await drain();
    }
    while (queue.length) await drain();
    return { published, peakBytes };
  } finally {
    cancel();
    abortSignal?.removeEventListener?.("abort", cancel);
    await Promise.all(queue);
  }
}
