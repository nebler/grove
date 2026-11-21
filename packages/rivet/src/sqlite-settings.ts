// RivetKit's native SQLite caches pages per awake actor, and a clone reads a repo's whole
// database through them (README, "Memory"). RivetKit 3.1.1 documents no option for their size;
// these environment variables, read by its native module, are what work. They are undocumented,
// so the one RivetKit reports back is checked on the first repo that wakes, and a warning says
// when it is ignored (a RivetKit upgrade may rename it). scripts/dev.sh sets them; the pager
// settings GROVE_LOW_MEMORY=1 adds aren't reported by RivetKit, so they can't be checked.
import type { Log } from "grove-store";

/** Pages in each actor's VFS page cache (RivetKit's default: 131,072). */
const PAGE_CACHE_PAGES_ENV = "RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES";

let pageCacheChecked = false;

/** Warns once per process if RivetKit's page cache isn't the size PAGE_CACHE_PAGES asks for. */
export function checkPageCache(reported: { pageCacheCapacityPages: number } | null, log: Log) {
  const requestedPages = process.env[PAGE_CACHE_PAGES_ENV];

  if (pageCacheChecked || requestedPages === undefined || reported === null) return;

  pageCacheChecked = true;

  if (reported.pageCacheCapacityPages !== Number(requestedPages)) {
    log.warn("RivetKit ignores an undocumented SQLite setting (found in RivetKit 3.1.1)", {
      setting: PAGE_CACHE_PAGES_ENV, asked: requestedPages, reported: reported.pageCacheCapacityPages,
    });
  }
}
