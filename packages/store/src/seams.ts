export interface Log {
  info(msg: string, fields?: Record<string, string | number | boolean>): void;
  warn(msg: string, fields?: Record<string, string | number | boolean>): void;
}

export const silent: Log = { info: () => {}, warn: () => {} };

export interface Hooks {
  afterObjectBatch?(n: number): Promise<void>;
  beforeRefUpdate?(): Promise<void>;
}

export interface Limits {
  maxPushBytes: number;
  maxObjects: number;
  maxFileBytes: number;
  maxRefBytes: number;
  maxPushInflatedBytes?: number;
}

export const defaultLimits: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

export const unlimited: Limits = { maxPushBytes: Infinity, maxObjects: Infinity, maxFileBytes: Infinity, maxRefBytes: Infinity };
