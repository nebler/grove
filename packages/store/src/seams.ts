// What a host gives a repository besides its SQL.

/** Structured logging: the host's logger (RivetKit's actor logger, OpenOrange's runtime log). */
export interface Log {
  info(msg: string, fields?: Record<string, string | number | boolean>): void;
  warn(msg: string, fields?: Record<string, string | number | boolean>): void;
}

export const silent: Log = { info: () => {}, warn: () => {} };

/**
 * Fixed points inside multi-step changes, where crash tests stop the process. Nothing in
 * production implements them.
 */
export interface Hooks {
  /** A push stored a batch of `n` objects; its refs haven't moved yet. */
  afterObjectBatch?(n: number): Promise<void>;
  /** A push stored all its objects and is about to move its refs. */
  beforeRefUpdate?(): Promise<void>;
}

/** What one push or commit may hold. Cloudflare Artifacts' values are in grove-artifacts. */
export interface Limits {
  /** All the data of one push. */
  maxPushBytes: number;
  /** Objects in one push. */
  maxObjects: number;
  /** One file (blob), in a push or a commit. */
  maxFileBytes: number;
  /** A push's ref update commands, in all. */
  maxRefBytes: number;
}

/** No limit: for tests and for hosts that enforce none. */
export const unlimited: Limits = { maxPushBytes: Infinity, maxObjects: Infinity, maxFileBytes: Infinity, maxRefBytes: Infinity };
