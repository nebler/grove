// A fetch's negotiation: which of its haves we share, and whether the refs reach its wants.
// Looked for below the refs by commits and tags alone, within the budget's `reach`.
import type { Budget } from "./budget.js";
import { parseCommit, tagTarget } from "./format/objects.js";
import { readObjects, sizesOf } from "./reads.js";
import { READ_BATCH, type Sql, chunks, inBatches, marks } from "./sql.js";
import { inflate, refPages } from "./storage.js";

/**
 * How many of a request's `have` lines are looked at; the rest are ignored, as if the client
 * hadn't sent them, which costs it only a larger pack. git's client sends at most 32 a round
 * over a connection it keeps, more over stateless HTTP; 256 holds a client's usual recent commits.
 */
export const MAX_HAVES = 256;

/**
 * Of a fetch's `haves`, the first MAX_HAVES (without repeats), the commits a ref reaches: our
 * common ground with the client. Looked up by id alone (no object is read), and no object no
 * ref reaches is acknowledged, so a client learns nothing of a refused push or a dropped branch.
 */
export async function commonCommits(d: Sql, haves: string[], budget: Budget): Promise<string[]> {
  const asked = [...new Set(haves)].slice(0, MAX_HAVES);
  const commits: string[] = [];

  await inBatches(asked, async (part) => {
    const rows = await d.execute<{ oid: string }>(
      `SELECT oid FROM objects WHERE type = 'commit' AND oid IN (${marks(part.length)}) AND oid NOT IN (SELECT oid FROM quarantine)`, ...part);

    for (const r of rows) commits.push(r.oid);
  });

  const found = await reached(d, commits, budget);

  return commits.filter((c) => found.has(c));
}

/**
 * Which of `targets` the refs reach: a ref's own object, what an annotated tag there points at,
 * or a commit in their history. The refs are read a page at a time (charged to the budget's
 * `refs`) until every target is among them, or all are read; then the walk reads commits and
 * tags only, charged to its `reach` before each is read, and stops once every target is found,
 * or the budget is spent. Each statement is its own: a write waits for none of it.
 */
async function reached(d: Sql, targets: string[], budget: Budget): Promise<Set<string>> {
  const left = new Set(targets);

  if (!left.size) return left;

  const seen = new Set<string>();
  let frontier: string[] = [];
  let spent = false;

  for await (const page of refPages(d, budget)) {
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
      // A ref may name a blob: only commits and tags are read. Past the budget's `reach`, what is
      // left counts as unreachable.
      const sized = await sizesOf(d, part, budget, { types: ["commit", "tag"] });
      const i = sized.findIndex((s) => !budget.take("reach", s.size));

      spent = i >= 0;

      for await (const o of readObjects(d, spent ? sized.slice(0, i) : sized, budget)) {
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
export async function unreachable(d: Sql, wants: string[], budget: Budget): Promise<string | undefined> {
  const published = new Set<string>();

  await inBatches([...new Set(wants)], async (part) => {
    const rows = await d.execute<{ oid: string }>(`SELECT oid FROM objects WHERE oid IN (${marks(part.length)}) AND oid NOT IN (SELECT oid FROM quarantine)`, ...part);

    for (const r of rows) published.add(r.oid);
  });

  const absent = wants.find((w) => !published.has(w));

  if (absent !== undefined) return absent;

  const found = await reached(d, wants, budget);

  return wants.find((w) => !found.has(w));
}
