/** An error from the batcher. `code` is always "EZSTAT_BATCH". */
export interface EzStatBatchError extends Error {
  code: "EZSTAT_BATCH";
}
export interface EzStatOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  strict?: boolean;
  /** Reuse the connection between requests (default true); false sends `Connection: close`. */
  keepalive?: boolean;
  /** Keep points in memory and send them in batches (on by default in Node; false sends each point at once). */
  batch?: boolean;
  /** Same as `batch`; `batch` wins when both are given. */
  batching?: boolean;
  /**
   * How long a point may wait before its batch is sent, in milliseconds (default 10000).
   * Above 30000 it is clamped to 30000; zero, a negative value and a non-numeric value use the
   * default. An explicit value wins over `fast`. Each timed flush waits this interval times a
   * factor drawn from [1 - flushJitter, 1 + flushJitter]; the drawn wait is not clamped to 30000.
   */
  flushIntervalMs?: number;
  /** Fast mode: a 1000 ms flush interval. An explicit `flushIntervalMs` wins over it. */
  fast?: boolean;
  /** Compress batches of 10 or more points with zstd when Node has it (default true). */
  compress?: boolean;
  /**
   * Send batches to the Rust batch endpoint `POST {baseUrl}/ez/batch` first (default false, opt-in; do not turn on before L2 is live: a batch sent there gets no Node/Supabase copy), with
   * the API key in `X-Api-Key` and a UUIDv7 in `Ez-Batch-Id`, the body holding the points alone.
   * A batch falls back to the Node endpoint (`POST {baseUrl}/api/ez`) only when the Rust attempt
   * stored nothing: no connection could be established, or the answer was 404, 405 or 501. Any
   * other answer stays on the Rust endpoint and is retried there with the same `Ez-Batch-Id`;
   * after a fallback the client keeps to the Node endpoint for ten minutes. `false` sends every
   * batch to the Node endpoint, exactly as before.
   */
  batchEndpoint?: boolean;
  /** Tries per batch, the first included (default 5, at most 20). */
  maxTries?: number;
  /** Base of the exponential retry backoff in ms (default 500). */
  backoffBaseMs?: number;
  /**
   * Spread of timed flushes (default 0.2): each waits the flush interval in use times a factor
   * drawn from [1 - flushJitter, 1 + flushJitter] (8 s to 12 s on the default interval), again for
   * every flush. 0 turns it off; at most 0.5. Size-triggered flushes never wait for it.
   */
  flushJitter?: number;
  /** Called when the buffer is full and its oldest point is dropped: `n` dropped now, `total` so far. */
  onDrop?: (n: number, total: number) => void;
  /** With batching on: one call for each point refused and each batch that could not be sent. */
  onError?: (err: EzStatBatchError) => void;
}
export interface WriteOptions { timestamp?: number | Date; ikey?: string }
export interface BatchItem {
  stat: string;
  count?: number;
  value?: number;
  t?: number | Date;
  timestamp?: number | Date;
  ikey?: string;
}
export interface Stats { sent: number; failed: number; dropped: number }
export declare class EzStatError extends Error {
  status?: number;
  body?: unknown;
  /** EzStat's `msg` field on /ez, or `error` on /api/v1. */
  msg?: string;
}
export declare class EzStat {
  constructor(apiKey: string, opts?: EzStatOptions);
  /** The flush interval this client uses, in milliseconds (see `flushIntervalMs`). */
  readonly flushIntervalMs: number;
  /** With batching on, resolves true when the point is queued, false when it is refused. */
  count(stat: string, count?: number, opts?: WriteOptions): Promise<unknown>;
  value(stat: string, value: number, opts?: WriteOptions): Promise<unknown>;
  batch(items: BatchItem[]): Promise<unknown>;
  /** With batching on: send every point queued so far, for at most `timeoutMs` ms. */
  flush(timeoutMs?: number): Promise<void>;
  /** With batching on: send what is still queued, then stop. Resolves, never rejects. */
  close(timeoutMs?: number): Promise<void>;
  stats(): Stats;
  /** Points dropped because the buffer was full. */
  readonly dropped: number;
  /** The most points one batch holds: 1000, or 100 after the server refused a bigger batch with 429 + Retry-After. */
  readonly batchPointsCap: number;
  listStats(): Promise<unknown>;
  getStat(name: string, range?: { from?: string | Date; to?: string | Date }): Promise<unknown>;
}
export declare const MAX_BATCH_POINTS: 1000;
export declare const MAX_BATCH_BYTES: 65536;
export declare const FLUSH_INTERVAL_MS: 10000;
export declare const FAST_FLUSH_INTERVAL_MS: 1000;
export declare const MAX_FLUSH_INTERVAL_MS: 30000;
export declare const FLUSH_JITTER: 0.2;
export declare const MAX_FLUSH_JITTER: 0.5;
export declare const MAX_BUFFER_POINTS: 10000;
export declare const MAX_TRIES: 5;
export declare const BACKOFF_BASE_MS: 500;
export declare const BACKOFF_MAX_MS: 30000;
export declare const CONNECT_RETRY_WAIT_MS: 1000;
export declare const MAX_RETRY_AFTER: 300;
export declare const COMPRESS_MIN_POINTS: 10;
export declare const ZSTD_LEVEL: 3;
export declare const MAX_COMPRESSED_BYTES: 262144;
export declare const USER_AGENT: "ezstat-js/0.4.3";
/** The wait in ms before retry number `tries`: exponential, capped at BACKOFF_MAX_MS, with jitter. */
export declare function backoffMs(tries: number, random?: () => number, baseMs?: number): number;
/** The `flushJitter` option as used: clamped to 0..0.5; not a finite number gives 0.2. */
export declare function flushJitterOption(value: unknown): number;
/** One timed flush's wait: `intervalMs` times U(1 - jitter, 1 + jitter); jitter 0 gives `intervalMs`. */
export declare function flushWaitMs(intervalMs?: number, jitter?: number, random?: () => number): number;
/** The ikey of point `index` of batch `seq` from a sender's 16-character prefix. */
export declare function batchIkey(prefix: string, seq: number, index: number): string;
/** The server's acceptance rule for stat names. */
export declare function validStatName(stat: unknown): boolean;
/** Seconds to wait from a Retry-After header (delta-seconds or an HTTP date), or null. */
export declare function parseRetryAfter(header: string | null | undefined, now?: number): number | null;
/** Replaces the API key, as written and in its escaped forms, with [redacted]. */
export declare function redact(text: string, key: string): string;
export declare const VERSION: "0.4.3";
export default EzStat;
