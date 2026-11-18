# Two reviews of the reads (4eedd79..6309890), 2026-11-18

Both read the six commits that added Cloudflare's reads, from git only, and ran nothing. The fixes
are in the commit that adds this file.

| | Sol (GPT-6.1) | Opus 5.5 |
|---|---|---|
| correctness | 7 | 8 |
| readability | 9 | 8 |
| performance | 8 | 7 |
| tests | 8 | 8 |
| overall | 8 | 8 |

Neither found a way for a caller's arguments to read a quarantined object, an object a fork
dropped, or another incarnation's data, nor a caller left expecting `tokenExpiresAt` or
mishandling `CREATE_IN_PROGRESS`.

## Findings, and what was done

| Finding | Who | Done |
|---|---|---|
| A commit dated past 2^53 (fsck lets a date reach 2^63) made `readCommit` and every `log` page holding it INTERNAL_ERROR (`reads.ts`, `Number.isSafeInteger`). Sol: blocker. | both | Fixed: any finite number; listed under "Not confirmed". |
| A name lost every character JavaScript calls a space (U+00A0, U+3000), where git strips ASCII ones (`trimEnd`). Sol: blocker; Opus: nit. | both | Fixed: ASCII spaces only. |
| An unexpected error's text reached the caller as INTERNAL_ERROR's message (`errors.ts`, `toArtifactsError`). Older than these commits; no caller's argument triggers it. | both | Fixed: a fixed message, the error as its `cause` for the host's log. |
| `log`, `readCommit` and `readTree` ran on the 1 GiB host-call meter, so a `log` of 1,000 commits with 1 MiB messages held about 1 GiB. | Opus | Fixed: the 64 MiB read meter, as `read` and `readBlob`. |
| `contentType` decoded a whole file into a string to check it, doubling `readFile`'s peak. | Opus | Fixed: `isUtf8` from `node:buffer`. |
| `readFile` counts tree entries along the whole path against one 262,144 limit; the doc said "a tree over 262,144 entries". | Opus | Doc corrected. |
| The refused-push check did not cover `readTree`: a `treeById` that skipped the publication check would pass. | Opus | Check added to e2e. |
| No test for a message without a trailing newline. | Opus | Unit assertion added. |
| `readFile` reads `a//b`, `/a` and `a/` as the store's file API does. | Opus | Listed under "Not confirmed". |
| An e2e check for MEMORY_LIMIT with a blob over 64 MiB pushed by git. | Sol | Not done: a push refuses a file over 32 MiB, so no such blob can be stored; the store's unit test covers the refusal and the adapter's the code. |
| A `log` ref is capped at 1,000 characters, `readFile`'s at 4,096 bytes. | Opus | Left; the doc records both. |
| `action(async () => …)` needs no `async`; `Signature`, `Mode`, `LogOpts` could be inline; `TEXT` and `BINARY` are exported for tests; a README line over the wrap width; `bytesAsBase64`'s value type in `api.ts`. | Opus | Left: no behaviour, and the working tree was in use. |

## The re-checks of the fix (964b88b)

Sol: correctness 9, readability 9, performance 8, tests 8, overall 9; every fix confirmed, nothing
new. Opus: 8, 8, 8, 7, overall 8; every fix confirmed, and two things the fix itself got wrong,
fixed in the commit that adds this section:

| Finding | Done |
|---|---|
| `log` on the 64 MiB read meter charged the commits its offset skips too, so a deep offset in a large repository (150,000 commits of 600 B, offset 120,000) became MEMORY_LIMIT where it had answered. Skipped commits are never held. | `log` is back on the host-call meter; the commits it returns are counted against 64 MiB as they are kept (`history.ts`). |
| Nothing tested the new bound on `log`. | A store test: four commits, three with 30 MiB messages; all four refused, two answered, and an offset past 60 MiB of them answered. |
| The name trim also stripped `\v` and `\f`, which git's `isspace` does not count. | Space, tab, newline and return only. |

Both confirmed that no route stores a blob over 32 MiB, so the MEMORY_LIMIT of `readBlob` can't be
reached end to end.

## The second re-check (a5dadf8)

Opus: correctness 9, readability 9, performance 8, tests 8, overall 9; the three findings fixed, no
blockers. So both reviewers stand at 9 overall (Sol's 9 is of 964b88b, before the `log` change).

| Finding | Done |
|---|---|
| `log`'s 64 MiB counts characters, not bytes: a message of bytes that aren't UTF-8 is up to twice that in memory and three times as JSON. Bounded, never unbounded. | The doc and the comment say characters. |
| Unverified: a returned commit's `tree` and `parents` may be slices that keep the whole commit body alive in the actor (V8), so commits with a large extra header weigh more there than `weight` counts. The walk's 1 GiB meter bounds it; the caller is not affected. | Left: not shown, and `format/objects.ts` was being edited by the memory pass. |
