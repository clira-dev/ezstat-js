export interface EzStatOptions { baseUrl?: string; timeoutMs?: number; fetch?: typeof fetch; strict?: boolean }
export interface WriteOptions { timestamp?: number | Date; ikey?: string }
export interface BatchItem {
  stat: string;
  count?: number;
  value?: number;
  t?: number | Date;
  timestamp?: number | Date;
  ikey?: string;
}
export declare class EzStatError extends Error {
  status?: number;
  body?: unknown;
  /** EzStat's `msg` field on /ez, or `error` on /api/v1. */
  msg?: string;
}
export declare class EzStat {
  constructor(apiKey: string, opts?: EzStatOptions);
  count(stat: string, count?: number, opts?: WriteOptions): Promise<unknown>;
  value(stat: string, value: number, opts?: WriteOptions): Promise<unknown>;
  batch(items: BatchItem[]): Promise<unknown>;
  listStats(): Promise<unknown>;
  getStat(name: string, range?: { from?: string | Date; to?: string | Date }): Promise<unknown>;
}
export default EzStat;
