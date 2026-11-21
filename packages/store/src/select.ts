import type { Db } from "./db.js";
import { reached } from "./format/reached.js";


export async function commonCommits(d: Db, haves: string[]): Promise<string[]> {
  const stored = await d.publishedCommits(haves);
  const commits = haves.filter((h) => stored.has(h));
  const found = await reached(d, commits);

  return commits.filter((c) => found.has(c));
}

export async function unreachable(d: Db, wants: string[]): Promise<string | undefined> {
  const published = await d.published([...new Set(wants)]);
  const absent = wants.find((w) => !published.has(w));

  if (absent !== undefined) return absent;

  const found = await reached(d, wants);

  return wants.find((w) => !found.has(w));
}
