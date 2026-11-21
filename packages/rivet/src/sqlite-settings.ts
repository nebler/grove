import type { Log } from "grove-store";

const PAGE_CACHE_PAGES_ENV = "RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES";

let pageCacheChecked = false;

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
