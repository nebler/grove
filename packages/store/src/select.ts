// Which objects a fetch sends, in the order a fetch asks:
//   1. `commonCommits`: which of the client's haves we share (the negotiation's acknowledgments).
//   2. `unreachable`: a want no ref reaches is refused, as git's "not our ref".
// send.ts then chooses what to send and writes the pack. Every walk here reads commits and tags a
// batch of ids at a time through db.ts, and each read is charged to the fetch's meter. Both ask
// `reached` (format/reached.ts) which ids the refs reach, through the implementation GROVE_FORMAT
// chose (format/switch/walk.ts).
import type { Db } from "./db.js";
import { reached } from "./format/switch.js";

/**
 * How many of a request's `have` lines are looked at. The rest are ignored, as if the client
 * hadn't sent them, which costs it only a larger pack. git's client sends 32 a round over a
 * connection it keeps and more over stateless HTTP; 256 holds a client's usual recent commits.
 */
export const MAX_HAVES = 256;

/**
 * Of a fetch's `haves` (the first MAX_HAVES), the commits a ref reaches: what we have in common
 * with the client. Only an object a ref reaches is acknowledged, so a client learns nothing of a
 * refused push or a deleted branch.
 */
export async function commonCommits(d: Db, haves: string[]): Promise<string[]> {
  const stored = await d.publishedCommits(haves);
  const commits = haves.filter((h) => stored.has(h));
  const found = await reached(d, commits);

  return commits.filter((c) => found.has(c));
}

/**
 * The first of `wants` no ref reaches, if any. A want that isn't stored out of quarantine costs
 * one lookup and no walk. A tree or a blob counts only as a ref's own object or a tag's target:
 * the walk reads commits and tags, so one inside a reachable commit's tree is refused.
 */
export async function unreachable(d: Db, wants: string[]): Promise<string | undefined> {
  const published = await d.published([...new Set(wants)]);
  const absent = wants.find((w) => !published.has(w));

  if (absent !== undefined) return absent;

  const found = await reached(d, wants);

  return wants.find((w) => !found.has(w));
}
