// A fetch's negotiation: which of its haves we share, and whether the refs reach its wants.
// Looked for below the refs by commits and tags alone, within the meter's `reach`.
import type { Db } from "./db.js";
import { parseCommit, tagTarget } from "./format/objects.js";
import { READ_BATCH, chunks } from "./sql.js";
import { inflate } from "./storage.js";

/**
 * How many of a request's `have` lines are looked at; the rest are ignored, as if the client
 * hadn't sent them, which costs it only a larger pack. git's client sends at most 32 a round
 * over a connection it keeps, more over stateless HTTP; 256 holds a client's usual recent commits.
 */
export const MAX_HAVES = 256;

/**
 * Of a fetch's `haves` (the door kept the first MAX_HAVES), the commits a ref reaches: our
 * common ground with the client. Looked up by id alone (no object is read), and no object no
 * ref reaches is acknowledged, so a client learns nothing of a refused push or a dropped branch.
 */
export async function commonCommits(d: Db, haves: string[]): Promise<string[]> {
  const stored = await d.published(haves, "commit");
  const commits = haves.filter((h) => stored.has(h));
  const found = await reached(d, commits);

  return commits.filter((c) => found.has(c));
}

/**
 * Which of `targets` the refs reach: a ref's own object, what an annotated tag there points at,
 * or a commit in their history. The refs are read a page at a time until every target is among
 * them, or all are read; then the walk reads commits and tags only, each taken from the meter's
 * `reach` before it is read, and stops once every target is found, or `reach` is spent. Each
 * statement is its own: a write waits for none of it.
 */
async function reached(d: Db, targets: string[]): Promise<Set<string>> {
  const left = new Set(targets);

  if (!left.size) return left;

  const seen = new Set<string>();
  let frontier: string[] = [];
  let spent = false;

  for await (const page of d.refPages()) {
    for (const { oid } of page) {
      if (seen.has(oid)) continue;

      seen.add(oid);
      left.delete(oid);
      frontier.push(oid);
    }

    if (!left.size) break;
  }

  while (left.size && frontier.length && !spent) {
    const next: string[] = [];

    for (const part of chunks(frontier, READ_BATCH)) {
      // A ref may name a blob: only commits and tags are read. Past `reach`, what is left counts
      // as unreachable.
      const sized = await d.sizes(part, { types: ["commit", "tag"] });
      const i = sized.findIndex((s) => !d.meter.take("reach", s.size));

      spent = i >= 0;

      for await (const o of d.objects(spent ? sized.slice(0, i) : sized)) {
        const named = o.type === "commit" ? parseCommit(inflate(o)).parents : [tagTarget(inflate(o)) ?? ""];

        for (const n of named) {
          if (!n || seen.has(n)) continue;

          seen.add(n);
          left.delete(n);
          next.push(n);
        }
      }

      if (spent) break;
    }

    frontier = next;
  }

  return new Set(targets.filter((t) => !left.has(t)));
}

/**
 * The first of `wants` no ref reaches, if any (trees and blobs are wanted only through their
 * commits). One that isn't stored out of quarantine is found by one lookup, with no walk.
 */
export async function unreachable(d: Db, wants: string[]): Promise<string | undefined> {
  const published = await d.published([...new Set(wants)]);
  const absent = wants.find((w) => !published.has(w));

  if (absent !== undefined) return absent;

  const found = await reached(d, wants);

  return wants.find((w) => !found.has(w));
}
