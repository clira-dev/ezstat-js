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
  /** Keep points in memory and send them in batches (off by default). */
  batch?: boolean;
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
  /** With batching on, resolves true when the point is queued, false when it is refused. */
  count(stat: string, count?: number, opts?: WriteOptions): Promise<unknown>;
  value(stat: string, value: number, opts?: WriteOptions): Promise<unknown>;
  batch(items: BatchItem[]): Promise<unknown>;
  /** With batching on: send every point queued so far, for at most `timeoutMs` ms. */
  flush(timeoutMs?: number): Promise<void>;
  /** With batching on: send what is still queued, then stop. Resolves, never rejects. */
  close(timeoutMs?: number): Promise<void>;
  stats(): Stats;
  listStats(): Promise<unknown>;
  getStat(name: string, range?: { from?: string | Date; to?: string | Date }): Promise<unknown>;
}
export declare const MAX_BATCH_POINTS: 100;
export declare const MAX_BATCH_BYTES: 7168;
export declare const FLUSH_INTERVAL_MS: 1000;
export declare const MAX_BUFFER_POINTS: 10000;
export declare const MAX_TRIES: 3;
export declare const CONNECT_RETRY_WAIT_MS: 1000;
export declare const MAX_RETRY_AFTER: 300;
export declare const USER_AGENT: "ezstat-js/0.2.2";
/** The server's acceptance rule for stat names. */
export declare function validStatName(stat: unknown): boolean;
/** Seconds to wait from a Retry-After header (delta-seconds or an HTTP date), or null. */
export declare function parseRetryAfter(header: string | null | undefined, now?: number): number | null;
/** Replaces the API key, as written and in its escaped forms, with [redacted]. */
export declare function redact(text: string, key: string): string;
export declare const VERSION: "0.2.2";
export default EzStat;
