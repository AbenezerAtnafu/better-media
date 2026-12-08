import type {
  BatchIngestResult,
  IngestInput,
  IngestManyOptions,
  MediaMetadata,
  MediaResult,
} from "./runtime.interface";

const DEFAULT_CONCURRENCY = 3;

/**
 * Merge batch-level metadata with a file's own metadata.
 * Per-file values win; `context` is merged one level deep so shared keys (e.g. tenantId)
 * survive alongside per-file keys (e.g. requestId).
 */
export function mergeBatchMetadata(
  shared: MediaMetadata | undefined,
  own: MediaMetadata | undefined
): MediaMetadata | undefined {
  if (!shared) return own;
  if (!own) return { ...shared };

  const merged: MediaMetadata = { ...shared, ...own };
  if (shared.context || own.context) {
    merged.context = { ...(shared.context ?? {}), ...(own.context ?? {}) };
  }
  return merged;
}

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

/**
 * Ingest many files with bounded concurrency.
 *
 * - Results are reported in input order, regardless of completion order.
 * - `failFast: false` (default): every input is attempted; failures are collected.
 * - `failFast: true`: after the first failure no new inputs are started. In-flight ingests
 *   are allowed to finish (they may already be stored), and unstarted inputs are returned in
 *   `skipped`.
 * - `onProgress(completed, total)` fires after each attempted input settles (success or failure).
 */
export async function runBatchIngest(
  inputs: IngestInput[],
  ingest: (input: IngestInput) => Promise<MediaResult>,
  options: IngestManyOptions = {}
): Promise<BatchIngestResult> {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`ingestMany: concurrency must be a positive integer, got ${concurrency}`);
  }

  const total = inputs.length;
  type Outcome =
    | { kind: "ok"; result: MediaResult }
    | { kind: "error"; input: IngestInput; error: Error };
  const outcomes: (Outcome | undefined)[] = new Array(total);

  let next = 0;
  let completed = 0;
  let stopped = false;

  const reportProgress = () => {
    if (!options.onProgress) return;
    try {
      options.onProgress(completed, total);
    } catch (err) {
      console.warn("ingestMany: onProgress handler threw:", err);
    }
  };

  const worker = async () => {
    while (!stopped && next < total) {
      const index = next++;
      const original = inputs[index]!;
      const input: IngestInput = {
        ...original,
        metadata: mergeBatchMetadata(options.metadata, original.metadata),
      };

      try {
        outcomes[index] = { kind: "ok", result: await ingest(input) };
      } catch (err) {
        outcomes[index] = { kind: "error", input: original, error: toError(err) };
        if (options.failFast) stopped = true;
      }

      completed++;
      reportProgress();
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));

  const result: BatchIngestResult = { succeeded: [], failed: [], skipped: [] };
  // Indexed loop on purpose: forEach would skip the holes left by never-started inputs.
  for (let i = 0; i < total; i++) {
    const outcome = outcomes[i];
    if (!outcome) result.skipped.push(inputs[i]!);
    else if (outcome.kind === "ok") result.succeeded.push(outcome.result);
    else result.failed.push({ input: outcome.input, error: outcome.error });
  }
  return result;
}
