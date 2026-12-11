# Completing grove's Cloudflare Artifacts layer

Research and proposed implementation plan, 2026-11-17. No implementation changes accompany this document. Estimates are engineer-days for one implementer, including review and the checks below.

The recommended scope is current Workers binding compatibility on both hosts, safe public-HTTPS imports, a Rivet REST control plane, and durable event delivery. Keep Git formats and transport in `grove-store`, Cloudflare policy in `grove-artifacts`, and network credentials, scheduling, and delivery in the hosts. Reserve **29–43 days**, with the main uncertainty in shallow repositories, SSRF-safe networking, and event payload parity. Optional integrations in section 6 are outside that estimate.

## 1. Evidence and compatibility decisions

### What was inspected

The research read grove's `README.md`, `docs/store-design.md`, `docs/guarantees.md`, all files under `packages/artifacts/src`, and the Rivet namespace, repository, and front door. It also read OpenOrange's `AGENTS.md`, `packages/runtime-node/src/bindings/artifacts/`, generated runtime declarations, and conformance generator. The research baseline was grove HEAD `629b04a6c45f4b76c6741cb2301a47a16e71bb70` and OpenOrange HEAD `7a1288321f8ce19d364dd565af873a4b54be909d`, on `feat/artifacts-binding`. Another agent is changing these trees. Recheck the named methods before implementation; these are observations, not a claim that the trees remain unchanged.

Cloudflare evidence was retrieved from the live [Artifacts index](https://developers.cloudflare.com/artifacts/llms.txt) and its pages, using `Accept: text/markdown`. The earlier scratch copies supplied in the task were inspected as a starting point. Current npm tarballs were fetched with `npm pack` and extracted only under `/private/tmp/grove-artifacts-plan`:

- [`@cloudflare/workers-types@5.20261117.1`, `package/index.d.ts`](https://unpkg.com/@cloudflare/workers-types@5.20261117.1/index.d.ts), Artifacts declarations starting at line 12053. npm tarball SHA-1 `21a47bb07293c74f97e7da9040375175055ec44a`. Appendix A reproduces the entire Artifacts declaration block verbatim.
- [`wrangler@4.163.0`, `package/wrangler-dist/cli.d.ts`](https://unpkg.com/wrangler@4.163.0/wrangler-dist/cli.d.ts), configuration declarations, including Artifacts bindings and event triggers. Wrangler's tarball contains CLI/config declarations, not the complete generated Workers runtime declaration file. The workers-types tarball supplies that exact contract here.

The [binding documentation](https://developers.cloudflare.com/artifacts/api/workers-binding/) says Wrangler 4.145.0 or later can generate the binding types. This is distinct from the newer local simulator requirement, Wrangler 4.163.0 or later ([local development](https://developers.cloudflare.com/artifacts/guides/local-development/)). No package was installed into either repository. No Cloudflare account was used for behavioral probes. The npm declarations were inspected directly; the newer Wrangler generator was not executed during this research. Where documentation and declarations do not settle behavior, this plan names the uncertainty rather than inventing compatibility.

### Existing implementation and disagreements to resolve first

| Area | Current implementation | Consequence |
| --- | --- | --- |
| History and objects | Store already has `log`, `readCommit`, `readTree`, `readBlob`, and `read`; Rivet exposes store-shaped history actions. | Add Cloudflare adapters; do not replace the store API with binding types. |
| Lifecycle | `Namespace.begin/renew/finish/abandon`, incarnation IDs, 60-second leases, tombstones; a retry starts over on a new incarnation; a fork past the host's depth is a clone (`Repository.bundle`/`unbundle`). | Extend this state machine for imports. |
| Import | OpenOrange `Artifacts.import()` rejects with `INTERNAL_ERROR`; `Kind` is only create or fork. | Shared import flow and host support are missing. |
| Ingest | `Repository.receive(pack, moves)` takes the pack as a stream (or a buffer) and stores it as it arrives: the core's `pack::Stream` reads it in pieces, reads back from the stored chunks what its cache let go, and a push that fails before its refs deletes its pack (storage step 3, `docs/design.md`). | An import can hand its upstream response to `receive` as it arrives; section 3's staging table and seekable reader below are what step 3 built. |
| Events | Rivet broadcasts `branchMoved` after successful writes. | This is useful notification but not crash-safe subscription delivery. |
| Namespace catalog | Rivet actors are addressed by namespace, with no account catalog in grove-artifacts. | Namespace REST endpoints need a small catalog, not actor enumeration. |
| Documentation | (Since replaced by `docs/design.md`.) `store-design.md` retained historical statements about duplicated policy that the current shared package has already replaced. It sketches `begin(import)` as later work, which does not exist yet. | Report these differences to the implementer and refresh those statements with the implementation. |

There is also upstream disagreement: the live binding guide says listed repos have `status: ready | importing | forking`, but current `ArtifactsRepoInfo` and `ArtifactsRepoListResult` declare no `status`. The REST guide gives no concrete namespace response schema and no typed commit/tree/history response schema. Follow the generated declaration for the Workers API, and confirm the undocumented REST fields with recorded probes before claiming full REST parity. Do not add guessed fields to OpenOrange's generated types. ([Binding](https://developers.cloudflare.com/artifacts/api/workers-binding/), [REST](https://developers.cloudflare.com/artifacts/api/rest-api/), npm declaration in Appendix A.)

### Pin migration is part of completion

OpenOrange currently pins Wrangler **4.129.0** and workerd **1.20260903.1** in `packages/cloudflare-conformance/package.json`; `reference/wrangler.jsonc` uses compatibility date `2026-09-03` and no flags. Its generated `ArtifactsRepo extends ArtifactsRepoInfo` exposes metadata properties, has no history or object reads, and has no `info()`. Its create result includes `tokenExpiresAt`.

Current npm declarations instead have `ArtifactsRepo extends Disposable`, fresh `info()`, all five read methods, `CREATE_IN_PROGRESS`, and no `tokenExpiresAt` in `ArtifactsCreateRepoResult`. This is an API migration, not an additive method patch. Preserve store-native Rivet actions where useful, but make the new binding and REST responses match their own contracts. Remove the metadata spread from OpenOrange's public repo capability after the pin update. Retain incarnation identity privately.

Per OpenOrange `AGENTS.md`, the implementer must:

1. Update the Wrangler dependency and lockfile to the chosen exact release, preferably the researched 4.163.0. Evaluate the workerd pin separately; changing Wrangler does not authorize silently replacing the upstream test commit.
2. Run `pnpm generate` from `packages/cloudflare-conformance`. The generator invokes `wrangler types --include-env=false --include-runtime=true --config reference/wrangler.jsonc` and regenerates runtime types, API inventory, global inventory, type checks, and normalized Wrangler help. Do not paste Appendix A into `generated/cloudflare-runtime.d.ts`.
3. Review every API and CLI-help diff, including unrelated changes. If the compatibility date or flags change, regenerate and review again. Record confirmed deviations.
4. Mark the Artifacts API slice partial in `support.json`, run `pnpm check`, and add static and behavioral comparisons against the regenerated contract. Mark implemented only after behavior passes. Align Orange's command tree and help to the new pin; help parity alone is not behavior parity.
5. Update `docs/modules/artifacts.mdx` and its evidence in the implementation commit, using the format required by `AGENTS.md`. New process tests belong in `tests/artifacts/`; use `startOrangeDev` and `waitFor`.

Estimate: **2–3 days** for the pin, contract probes, and review of unrelated generated changes. Risk: the newer Wrangler release changes more than Artifacts. Keep those differences explicit instead of weakening generated checks.

## 2. Current repository reads

The exact types and method comments are in Appendix A, from `@cloudflare/workers-types@5.20261117.1/index.d.ts`. The [binding reference](https://developers.cloudflare.com/artifacts/api/workers-binding/) corroborates these operations.

| Method | Required result and behavior | Errors and validation |
| --- | --- | --- |
| `info()` | `Promise<ArtifactsRepoInfo>`, fresh namespace lookup on every call. No metadata properties on the capability. | `NOT_FOUND` after deletion, `INTERNAL_ERROR` for unexpected failure. Bind lookup to the original incarnation. |
| `log(opts?)` | First-parent commits, newest first. `ref` defaults to HEAD, `limit` to 50 with a cap of 1000, `offset` to 0. Unresolved ref gives `[]`. | Declarations document unexpected traversal failures as `INTERNAL_ERROR`. Probe negative, fractional, zero, and excessive arguments before freezing coercion rules. |
| `readCommit(hash)` | `ArtifactsCommitMetadata | null`. Hash and tree hash, full ordered parent list, separate name/email identities, authored/committed Unix seconds, message with exactly one final newline removed. | Malformed lowercase 40-character SHA-1 gives `INVALID_INPUT`; absent object gives null; invalid commit gives `INTERNAL_ERROR`. Wrong object type needs differential confirmation. |
| `readTree(hash)` | Immediate entries with `name`, canonical string `mode`, `hash`, and mode-derived type `tree | blob | symlink | gitlink | exec`; absent object gives null. | Malformed hash gives `INVALID_INPUT`; invalid tree gives `INTERNAL_ERROR`. Wrong object type needs confirmation. |
| `readBlob(hash)` | `Blob | null`, raw bytes, `Blob.type === ""`. Missing or wrong type gives null. | Malformed hash gives `INVALID_INPUT`; unsafe buffering gives `MEMORY_LIMIT`; unexpected failure gives `INTERNAL_ERROR`. |
| `readFile({ref,path})` | `Blob | null`, branch/tag/commit lookup; nonempty repository-relative path. Missing ref/file or directory gives null. Browser-safe MIME type. | Empty arguments give `INVALID_INPUT`; unsafe buffering gives `MEMORY_LIMIT`; unexpected failure gives `INTERNAL_ERROR`. |

The binding guide confirms tested file MIME types `text/plain;charset=utf-8` and `application/octet-stream`; it does not specify a complete sniffing algorithm. Probe HTML, SVG, JavaScript, JSON, binary NUL, empty files, symlinks, and extension/content disagreement. Do not assume extension-based `text/html` is browser-safe. Until confirmed, use a shared conservative text/binary classifier and record deviations. Do not follow symlinks outside the repository. ([File reads](https://developers.cloudflare.com/artifacts/api/workers-binding/#readfileargs).)

### Package changes

- Add `packages/artifacts/src/reads.ts` for `logOpts`, hash/path validation, commit/tree conversion, and MIME policy. Add exports in `index.ts`. Keep Blob construction at the boundary that runs in the Worker's realm.
- `CommitInfo.author` and `committer` are currently raw Git identity lines, not the required nested identities. Parse names, emails, Unix timestamps, and timezone suffixes without losing multiline messages. Map `oid` to `hash`, `tree` to `treeHash`, and remove only one trailing LF. Tree modes distinguish executable files and symlinks even though both use blob objects. Canonical tree mode is `40000`, not `040000`.
- Keep `Repository.log(ref, opts)` and its existing default 20 for store consumers. The Artifacts adapter supplies 50, HEAD, and normalized options. Clamp a valid excessive limit to 1000 as the declarations say; the store currently rejects values above 1000. Establish invalid-input behavior through probes.
- Store reads hide quarantine and objects from dropped fork branches. Retain that protection. Distinguish a missing object from a published object with the wrong type without exposing quarantined existence. Add a bounded `Repository.objectType(oid)` only if needed to implement confirmed wrong-type behavior; it must use the same publication rules.
- Add optional read buffering budgets checked from stored sizes before inflation in `Repository.readBlob/read` or a bounded read helper. The file limit is 32 MiB, but do not label that as Cloudflare's undocumented read-memory threshold. Map an actual read-memory budget failure to `MEMORY_LIMIT`, rather than the current general `LimitError -> INVALID_INPUT` conversion.
- Rivet: leave store-native actions in `repo.ts`; add explicitly named Artifacts read adapters or HTTP handlers with contract-shaped JSON and raw bytes. Fresh metadata comes from the namespace actor through `get(name,id)`, not the repository's storage metrics `info` action.
- OpenOrange: update `types.ts`, `binding.ts`, and `objects.ts`. Add internal binary routes for blobs/files with structured error responses, preserving the current guard. Avoid byte arrays/base64 in JSON. Construct the public Blob in the binding. Every call verifies that `name` still resolves to the handle's incarnation before calling that repository object. Implement disposal consistently with Orange's RPC capability rules; verify post-dispose behavior against workerd rather than treating the current no-op as proven parity.

### Proof, estimate, and risks

One end-to-end fixture creates a repo, pushes a merge graph with annotated tags and all five tree modes using real Git, then exercises every binding read in a Worker. Compare with `git cat-file`, `git log --first-parent`, and the Cloudflare fixture. Include default history length 50, offset, cap, missing ref/object/path, malformed hash, binary Blob bytes/type, two trailing newlines, Unicode identities, and a branch name containing `/`. Delete and recreate the same name; the old handle's `info` and reads must not address the replacement. Push a rejected graph and verify its objects remain hidden. Verify bytes after DO/actor restart. Use a few focused pure adapter tests for hard-to-reach parsing cases, not a parallel unit suite for every e2e.

Estimate: **3–4 days**, in addition to the pin. Main risks are Blob realm behavior, object-type distinctions, MIME parity, and metadata parsing on unusual valid Git commits.

## 3. Public HTTPS imports

### Cloudflare contract and unresolved details

`Artifacts.import({source:{url,branch?,depth?},target:{name,opts?:{description?,readOnly?}}})` returns `ArtifactsCreateRepoResult`. URL must be public HTTPS; branch defaults to the remote's default branch; depth requests shallow history. Imported repos support ordinary handles, tokens, clone, and fork. REST may return before import completes; later requests can return 409 while it runs. ([Binding](https://developers.cloudflare.com/artifacts/api/workers-binding/), [import guide](https://developers.cloudflare.com/artifacts/guides/import-repositories/), [REST import](https://developers.cloudflare.com/artifacts/api/rest-api/#import-a-public-https-remote), Appendix A.)

Cloudflare does not document a numeric maximum/default depth, a universal import timeout or byte cap, exact tag selection, behavior for an empty remote, or the result of a nonexistent branch. Propose omitted depth as all reachable history of the selected branch, and a positive safe integer when supplied. Import one branch and no extra tag refs in the first implementation. Confirm tag inclusion, empty remote behavior, missing branch mapping, and async binding timing with probes. Do not confuse documented push caps with a confirmed Cloudflare import cap.

| Condition | Public code | Numeric code | Proposed HTTP status for grove REST |
| --- | --- | --- | --- |
| Missing/malformed options, non-HTTPS source, embedded credentials, prohibited destination | `INVALID_INPUT` | 10100 | 400 |
| Bad target name | `INVALID_REPO_NAME` | 10101 | 400 |
| HTTPS endpoint is not smart Git | `INVALID_URL` | 10104 | 400 |
| Remote demands authentication, including 401/403 auth challenge | `REMOTE_AUTH_REQUIRED` | 10106 | 400, verify upstream |
| Remote missing, normally HTTP 404 | `NOT_FOUND` | 10200 | 404 |
| Target already ready | `ALREADY_EXISTS` | 10201 | 409 |
| Target operation still importing | `IMPORT_IN_PROGRESS` | 10302 | 409 |
| Target still forking | `FORK_IN_PROGRESS` | 10303 | 409 |
| DNS/TLS/connectivity failure, timeout, upstream 5xx | `UPSTREAM_UNAVAILABLE` | 10401 | 502 |
| Operation exceeds safe memory | `MEMORY_LIMIT` | 10402 | 413, verify upstream |
| Unexpected internal failure | `INTERNAL_ERROR` | 10400 | 500 |

Names, numeric codes, and descriptions above come from [Artifacts errors](https://developers.cloudflare.com/artifacts/api/errors/) and Appendix A. The detailed HTTP classifications and statuses are proposed grove behavior unless the REST guide explicitly specifies them. Do not map every 403 to an auth error if the response is clearly rate limiting. Scrub remote bodies and credentials from errors. `CREATE_IN_PROGRESS` exists in the new npm union but is absent from the live numeric-code table; **its numeric code is unconfirmed**. Do not guess 10301 or ship a fake value. Confirm it before claiming full error parity.

### 3.1. A small smart-HTTP client in the store

Add `packages/store/src/fetch.ts` and a transport seam, separate from server-side `packages/git/src/git-http.ts`. Proposed entry point:

```ts
fetchGit(source: { url: string; branch?: string; depth?: number },
  options: { transport: GitTransport; signal: AbortSignal; limits: FetchLimits }
): Promise<{ branch: string; tip: string; shallow: string[]; pack: ReadableStream<Uint8Array> }>;
```

`GitTransport` is host-supplied and owns SSRF-safe requests. Store knows Git response errors, not Cloudflare error codes or Node DNS configuration. The signal covers discovery and pack consumption. No subprocess, Git installation, shell, credential helper, or third-party Git implementation is required in production. Real Git remains the test oracle.

1. GET `<remote>/info/refs?service=git-upload-pack` with `Git-Protocol: version=2`. Verify HTTP status, MIME type, pkt-line framing, protocol version, and advertised capabilities.
2. On v2, POST `command=ls-refs` with `symrefs` and `ref-prefix` for HEAD and the requested branch. Select the exact branch or HEAD's symbolic target; store its tip and branch name. POST `command=fetch`, `want <tip>`, optional `deepen <depth>`, `done`, and only supported capabilities. An empty target has no haves. Parse acknowledgement, shallow-info, and packfile sections, then strip sideband framing. Do not fetch arbitrary refs or include submodule URLs.
3. Fall back to v1/v0 advertisement parsing only when protocol negotiation actually yields the older protocol. Select HEAD via advertised symref, or the explicit branch. If HEAD is ambiguous and branch omitted, fail with a documented proposed input error rather than silently choosing main. Send want/deepen/flush/done using supported capabilities. Handle shallow/unshallow records and side-band-64k correctly. Never retry an auth, size, or security failure by changing protocol.
4. Require SHA-1 repositories initially; reject incompatible object format without writing refs. Bound discovery and pkt-line buffers. A server that lacks shallow support cannot silently turn a depth-limited request into a full import.

Use Git's primary [protocol v2](https://git-scm.com/docs/protocol-v2), [HTTP transport](https://git-scm.com/docs/http-protocol), and [pack protocol](https://git-scm.com/docs/pack-protocol) specifications for framing. This is a client addition; grove's current server-side protocol support does not implement these outgoing requests.

### 3.2. Streaming ingest and shallow history are store work

Add `Repository.receiveStream(stream,moves,{signal,shallow})` or an equivalent private import-ingest operation. Keep the existing Buffer-based `receive` wrapper for callers. Reuse object checks, delta limits, quarantine, batch writes, ref compare-and-set, and GC settlement. Imports may stage quarantined objects before the complete stream is known to fit; on overflow no ref publishes, and GC collects them. Preserve the existing Buffer receive guarantee that an oversized input is rejected before storing it.

Refactor the Rust pack reader behind `format/ingest.ts` so both passes can use bounded, seekable staged data. A minimal reliable approach streams compressed pack chunks into an SQL staging table of the import's incarnation with an incremental SHA-1 and byte count, then reads slices to index zlib entries and resolve deltas. This avoids requiring a filesystem in either host and handles forward REF_DELTA bases. Reuse the current resolver with a random-access byte source in place of a contiguous pack buffer. Delete staging in bounded transactions on completion or abandoned-attempt recovery. Do not call `arrayBuffer()` on the complete upstream response.

Persist shallow boundary commit IDs in a dedicated store table. A shallow boundary authorizes only omitted **parent links** of those known commits. It never authorizes a missing tree, blob, delta base, or arbitrary object. Update `connected.ts`, `select.ts`, `history.ts`, `send.ts`, `git-http.ts`, `gc.ts`, the clone's `bundle`/`unbundle`, and grove-artifacts' `flows.ts` as needed so every graph walk understands boundaries. Publish selected ref, boundaries, and event receipt atomically only after the pack checksum and graph checks succeed. Preserve original commit bytes/hashes. Clone/fetch from an imported shallow repository must advertise its shallow boundaries correctly. Fork/copy retain them; GC stops at them. A shallow source cannot supply parents it does not store. Serve requests to deepen only as far as locally available history permits; automatic re-fetch from the original external source is later work, not an implied background network call. Test ordinary deepen requests against a full grove source separately from fetches against a shallow imported source. A later normal push cannot create new shallow exceptions by sending an arbitrary list.

Limits are explicit grove policy initially: 64 MiB compressed pack, 50,000 objects, 32 MiB object/file budget, 1 MiB ref commands, existing 128 MiB held delta bases and 1 GiB total inflated budget. Retain current object and connectivity validation. Add 1 MiB discovery/section metadata, 5 redirects, 30-second connect/header timeout, 30-second idle-body timeout, 5-minute total fetch timeout, and at most two simultaneous imports per namespace by default. All are configurable downward. These import-specific caps are **proposals**, not documented Cloudflare limits. Byte/object caps map to `INVALID_INPUT` with a safe limit message until upstream probes establish otherwise; actual memory exhaustion prevention maps to `MEMORY_LIMIT`. Expose metrics for rejection cause. Never disable validation to make a large import pass.

Streaming ingest estimate: **4–6 days**. Shallow graph support estimate: **4–6 days**. The main risk is accidentally treating missing history as corrupt, or allowing shallow state to hide actual corruption. A stored compressed pack plus SQLite's cache also consumes disk and memory; enforce cleanup and measure it.

### 3.3. Import lifecycle and host execution

Extend `repos.ts` with `Kind = create | fork | import` and state `importing`. Persist normalized import intent separately from fork source fields: source URL, requested/resolved branch, depth, target description/readOnly, and selected tip. (A retry starts over on a new incarnation, so no attempt ID or fence is needed.) Add `importOpts`, `importRepo`, and an `ImportHost` extension for import execution, keeping the existing `RepoHost` focused. `Namespace.begin/renew/finish/abandon/get/beginDelete` must understand the new state; a live import returns `IMPORT_IN_PROGRESS` rather than `FORK_IN_PROGRESS` or `NOT_FOUND`.

Choose **restartable transfer**, not arbitrary byte resume. A lapsed or failed import is abandoned like any make (its incarnation destroyed), and a retry starts over on a new incarnation. The remote may have moved, so never splice attempts. Record the resolved tip for each attempt. A stale runner can only write to its own orphaned incarnation, and its `Namespace.finish` matches no row. Initialize the target with the resolved branch as its default branch, not a guessed main. Read-only targets ingest privately as writable and become read-only at seal. Tokens and normal Git access remain unavailable until the public operation policy permits them.

Renew the existing 60-second lease every 20 seconds with an owned, cancellable runner and awaited shutdown. Rivet namespace wake currently releases leases because its runners lived there; do not retain that assumption if the import now runs in a repo actor. Instead prove the runner died or wait for expiry. OpenOrange binding requests must not own durable background work: place execution in the internal repo/operation object and recover it with alarms or a durable queue. Return only after ready for the binding in the first version. This fits the declaration's result and still allows concurrent `get` to signal progress; REST's documented early-return option can be added only with a durably scheduled job and a persisted initial-token receipt. The docs permit in-progress REST responses but do not prove the binding must return early.

Rivet actor code can use fetch and stream into its SQLite-backed Repository. OpenOrange's Node runtime/internal DO can do the same using a privileged internal network transport. Neither host needs a Git subprocess. Do not run the privileged importer through an untrusted Worker's override of global fetch. Namespace finish emits `repo.imported` and the initial token-created event once, and stores `source` in an agreed public representation. The exact external-source string representation is not specified by the docs; retain a canonical sanitized URL internally and probe the public metadata value.

### 3.4. SSRF policy must constrain the socket

HTTPS validation alone is insufficient. Reject userinfo, fragments, unsupported ports by default, and credential-bearing query parameters. Do not forward Authorization, Cookie, proxy credentials, or request headers from the caller. No private repositories or embedded secrets. A URL cannot be used as a tunnel to the Rivet engine, metadata service, Orange internal DO route, or a loopback listener.

For each request and each redirect, canonicalize the URL, resolve all addresses, and reject private, loopback, link-local, unspecified, multicast, reserved, IPv4-mapped IPv6 private addresses, and other non-public ranges. Include IPv4 alternative numeric spellings and IPv6 zone IDs. Reject mixed public/private DNS answers. Disable automatic redirects; apply the same policy at every hop, including same-host hops. Restrict redirects to HTTPS and do not carry credentials across origins.

Critically, pin the validated address to the actual TLS connection while retaining hostname verification and SNI, or send traffic through an egress proxy that enforces the policy at connection time. A DNS lookup followed by unconstrained global fetch is vulnerable to rebinding. In the Node-based Rivet and Orange hosts use an internal transport with a controlled resolver/dispatcher, or the same protected egress proxy. If actor fetch offers no such control, unrestricted actor fetch alone is **not an adequate SSRF boundary**. Fail closed until that host has protected egress. Test proxy bypass through environment variables and redirect resolution. These are grove security requirements, not a claim that Cloudflare documents its own implementation.

Lifecycle, network policy, and host wiring estimate: **3–4 days**, assuming a usable protected transport. If Rivet cannot supply one without an egress service, budget that deployment separately.

### End-to-end import proof

Use a local TLS Git smart-HTTP fixture with controlled DNS/transport for allowed test destinations, not a public GitHub dependency in CI. Keep the production deny policy intact. Drive import through both hosts, then clone with real Git and run `git fsck --strict`; compare selected ref and file bytes with the source. Cover v2 and forced v1, remote default branch not named main, explicit branch, depth 1 and 3, merges, thin/forward deltas, read-only target, fork/copy of a shallow import, fetch and push after import, and GC/restart at every stage. Verify unrelated branches cannot be read by object ID.

Use the fixture to return 401, 403, 404, 500, HTML instead of Git, bad checksums, truncated and slow streams, over-limit packs, and unsupported shallow capabilities. Verify errors above, no ready repo after failure, bounded resident memory, and staging cleanup. Kill a runner after staging, after ref publication, after seal, and before namespace finish. Reclaim the lease and ensure the old runner cannot write or clear the replacement. Race two imports and a delete/recreate. SSRF cases include literal private addresses, DNS rebinding, public-to-private redirects, IPv6, metadata addresses, and credentials. A few deterministic parser tests supplement these process-level checks.

## 4. REST API at Rivet's front door

### Endpoint and wire contract

Cloudflare's base URL is `https://api.cloudflare.com/client/v4/accounts/:accountId/artifacts`. Requests use a Cloudflare API Bearer token; Git repo tokens do not authorize REST. Use Artifacts Read for read operations and Artifacts Edit for mutations. Successful JSON uses `{result,success:true,errors:[],messages:[]}`; errors use `{result:null,success:false,errors:[{code:number,message,...}],messages:[]}`. Optional error fields are `documentation_url` and `source.pointer`. Binary successes bypass the envelope; binary failures still use JSON. ([REST](https://developers.cloudflare.com/artifacts/api/rest-api/), [authentication](https://developers.cloudflare.com/artifacts/guides/authentication/).)

In the table, `N` means `/namespaces/:namespace`, relative to that account Artifacts base. Every row is from the [live REST reference](https://developers.cloudflare.com/artifacts/api/rest-api/). Fields below preserve REST snake_case rather than binding camelCase.

| Method and suffix | Input | Success result inside envelope, unless noted |
| --- | --- | --- |
| POST `/namespaces` | `{namespace, jurisdiction?:"eu"|"us"}` | Namespace metadata; exact result fields unspecified. Jurisdiction immutable, omitted means unrestricted. |
| GET `/namespaces` | `limit,cursor` | Namespace page; exact shape/defaults unspecified. |
| GET `N` | none | Namespace metadata; exact fields unspecified. |
| DELETE `N` | none; must be empty | **204, no body**; 404 missing/deleted; 409 nonempty or activation/deletion underway. |
| POST `N/repos` | `{name,description?,default_branch?,read_only?}` | `{id,name,description,default_branch,remote,token}`. |
| GET `N/repos` | `limit=50` max 200, `cursor`, `search`, `sort=created_at|updated_at|last_push_at|name` default created_at, `direction=asc|desc` default desc | `RepoWithRemote[]`; cursor `result_info:{cursor,per_page,count}`. |
| GET `N/repos/:name` | none | `RepoWithRemote`. |
| DELETE `N/repos/:name` | none | **202**; `{id}`. |
| POST `N/repos/:name/fork` | `{name,description?,read_only?,default_branch_only?}` | Create result plus `objects:number`. |
| POST `N/repos/:name/import` | `{url,branch?,depth?,read_only?}` | Create result. REST does not declare description for this request. 409 if operation underway. |
| GET `N/repos/:name/log` | `ref,limit,offset` | JSON history; concrete REST schema not declared. |
| GET `N/repos/:name/commit/:hash` | SHA-1 | JSON commit; concrete REST schema not declared. |
| GET `N/repos/:name/tree/:hash` | SHA-1 | JSON tree; concrete REST schema not declared. |
| GET `N/repos/:name/blob/:hash` | SHA-1 | Raw bytes. |
| GET `N/repos/:name/file` | `ref,path` | Raw bytes, `application/octet-stream`. |
| GET `N/repos/:name/raw/:ref/:path` | encoded ref and path | Raw bytes with sniffed Content-Type. |
| GET `N/repos/:name/tokens` | `state=active|expired|revoked|all` default active, `per_page=30` max 100, `page=1` | TokenInfo array and offset `result_info:{page,per_page,total_pages,count,total_count}`. |
| POST `N/tokens` | `{repo,scope?:"read"|"write",ttl?:number}` | `{id,plaintext,scope,expires_at}`. Default scope write; TTL 86400, range 60–31536000 seconds. |
| DELETE `N/tokens/:id` | token ID; no repo in path | `{id}`. Missing/already revoked behavior needs probe. |

`RepoWithRemote` is `{id,name,description:string|null,default_branch,created_at,updated_at,last_push_at:string|null,source:string|null,read_only:boolean,remote}`. REST TokenInfo is `{id,scope,state,created_at,expires_at}`. Create/fork/import token expiry is encoded in `?expires=`; those response shapes have no `tokenExpiresAt`. Offset and cursor pagination are distinct. ([REST shared types and endpoints](https://developers.cloudflare.com/artifacts/api/rest-api/).)

### Implementation design

Add `packages/rivet/src/rest.ts`, called before the Git matcher in `server.ts`. Translate HTTP input to grove-artifacts validators/flows and translate results through `packages/artifacts/src/rest-results.ts`. Keep policy out of the Node router. Preserve git's streaming proxy and its separate repo authentication. Bound JSON bodies to a proposed 1 MiB, reject unsupported methods/content types, decode segments once, and never echo internal exceptions or tokens. For raw URLs with slash-containing refs, use recorded Cloudflare behavior to settle encoding; the query file route avoids ambiguity.

The current front door is an unauthenticated Git proxy whose actors check repo tokens. A REST mutation layer needs its own explicit admin authorization. Accept locally configured admin Bearer credentials mapped to an account and read/edit permissions, using timing-safe validation, or delegate to an existing trusted gateway. This emulates the permission boundary; it cannot validate arbitrary Cloudflare-issued tokens. Never reuse Rivet's engine token as a public API token. Require TLS outside local development and isolate account IDs in actor keys. Actor administrative actions also need a protected gateway so users cannot bypass REST authorization.

Extend `Namespace` with `listRest({limit,cursor,search,sort,direction})`, `listTokensRest`, `revokeTokenById`, and `deleteWithReceipt`. Keep binding list semantics unchanged. The existing delete returns only a boolean and the row is gone after tombstoning; REST needs the deleted incarnation ID. Add a receipt in the same transaction as deletion instead of doing get then delete with a race. REST token revocation needs namespace-wide lookup by ID; its path contains no repo name. Sort cursors encode the selected sort value plus immutable tie-breaker, filter, and direction; validate them before SQL. Probe search matching/case, null `last_push_at` ordering, cursor expiry, and concurrent insertion behavior. `fork.objects` needs a cheap count from the completed destination, with its exact definition confirmed; never invent zero.

Add `packages/artifacts/src/catalog.ts` for account namespace records and crash-safe create/delete state, hosted by a Rivet account actor registered in `registry.ts`. Proposed methods `createNamespace`, `listNamespaces`, `getNamespace`, `beginDeleteNamespace`, `finishDeleteNamespace`. Catalog creation precedes creating repos; preserve Cloudflare's automatic namespace creation on repo creation ([namespaces](https://developers.cloudflare.com/artifacts/concepts/namespaces/)). Namespace deletion checks ready and in-progress rows and fences repo creation before draining. Do not enumerate live actors as authoritative metadata. Jurisdiction requests must fail explicitly unless storage and processing can actually be pinned to the requested region; saving a label is not enforcement.

OpenOrange **does not need this REST API** to expose `env.ARTIFACTS`. Its private DO fetch endpoints remain private implementation details. Keep Cloudflare account administration out of a user Worker's request router. Add REST to Orange only if it later promises an external control plane. This also matches the distinction that Cloudflare's current local simulator exposes binding and Git, not a local REST server ([local development](https://developers.cloudflare.com/artifacts/guides/local-development/)).

### Proof, estimate, and risks

A curl/HTTP e2e creates a namespace and repo, lists/searches/sorts/paginates them, pushes through the returned Git remote, reads all content routes, forks, imports, creates/lists/revokes tokens, deletes a repo and namespace, and restarts the front door and actors. Assert whole JSON shapes, numeric error envelopes, binary headers/bytes, 202 versus 204, no metadata read waking repo actors, and no secret logs. Test wrong-account tokens, read-only admin credentials, repo tokens rejected for REST, missing auth, traversal/encoding, tied timestamps, nonempty namespace deletion, and creation racing deletion. Compare documented Cloudflare responses using a small checked-in transcript fixture; record undocumented differences separately.

Estimate: **4–6 days**, including catalog and auth. Region placement and a complete Cloudflare IAM clone are excluded. Risks: unresolved namespace/content response schemas, timestamp ordering, protected actor actions, and jurisdiction enforcement. REST cannot be called fully conformant until those probes pass.

## 5. Event subscriptions

### Types, payloads, and delivery

Cloudflare product events are routed through event subscriptions to Queues, consumed by Workers or HTTP pull consumers. Account lifecycle subscriptions use source `artifacts`; repo-specific subscriptions use `artifacts.repo`, configured with `namespace` and `repo_name`. The event itself uses `source.repoName`, not `repo_name`. ([Artifacts events](https://developers.cloudflare.com/artifacts/guides/event-subscriptions/), [Queues event subscriptions](https://developers.cloudflare.com/queues/event-subscriptions/).)

The documented envelope is:

```ts
// Transcription of the documented JSON structure, not an exported Cloudflare type.
type ArtifactEvent<P> = {
  type: string;
  source: { type: "artifacts" | "artifacts.repo"; namespace: string; repoName: string };
  payload: P;
  metadata: {
    accountId: string;
    eventSubscriptionId: string;
    eventSchemaVersion: 1;
    eventTimestamp: string; // ISO timestamp
  };
};
type LifecyclePayload = {
  repoId: string;
  defaultBranch: string;
  description: string | null;
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
  lastPushAt: string | null;
};
type PushCommit = {
  id: string;
  message: string;
  messageTruncated: boolean;
  timestamp: string;
  author: { name: string; email: string };
  committer: { name: string; email: string };
  parents: string[];
};
type PushPayload = {
  ref: string;
  before: string;
  after: string;
  commits: PushCommit[];
  totalCommitsCount: number;
  commitsTruncated: boolean;
};
```

| Full event type | Source type and payload | Grove trigger |
| --- | --- | --- |
| `cf.artifacts.repo.created` | artifacts; LifecyclePayload | Namespace transaction that makes create ready. |
| `cf.artifacts.repo.deleted` | artifacts; LifecyclePayload | Logical tombstone transaction, capturing metadata before row removal. |
| `cf.artifacts.repo.forked` | artifacts; LifecyclePayload plus `{namespace,repoName}` for destination. **Source namespace/repoName identify the source repo.** | Successful fork/copy finish; destination identity in payload. |
| `cf.artifacts.repo.imported` | artifacts; LifecyclePayload plus `{sourceUrl,branch}` | Successful import finish. |
| `cf.artifacts.repo.pushed` | artifacts.repo; PushPayload | Each actual ref change in `moved`, including file commit and updateRefs as grove's proposed extension. |
| `cf.artifacts.repo.cloned` | artifacts.repo; `{}` | Successful upload-pack transfer classified as clone. |
| `cf.artifacts.repo.fetched` | artifacts.repo; `{}` | Successful upload-pack transfer classified as fetch. |
| `cf.artifacts.repo.token.created` | artifacts.repo; `{tokenId,scope,expiresAt}` | Token issue, including create/fork/import initial tokens. Never plaintext. |
| `cf.artifacts.repo.token.revoked` | artifacts.repo; `{tokenId}` | First successful revocation. |

These names and payload fields are from the [event examples](https://developers.cloudflare.com/artifacts/guides/event-subscriptions/). Initial-token events are explicitly confirmed by [local development](https://developers.cloudflare.com/artifacts/guides/local-development/#test-event-subscriptions). Do not invent token-expired events. The latter page also says Cloudflare's local simulator currently emits lifecycle/token events, **not push/clone/fetch**. Therefore simulator differential tests cannot prove those production events; use recorded production probes or mark them unconfirmed.

The guide does not specify before/after values for new/deleted refs, tag peeling, force-push commit enumeration, merge ordering, truncation caps, commit timestamp choice, duplicate lifecycle emissions, or how clone differs from fetch at wire level. Probe these cases before declaring exact parity. Proposed grove defaults: null ref endpoints encode as Git's 40 zeros; emit one pushed event per successful changed ref, none for failed/no-op moves; enumerate reachable-after minus reachable-before commits including merged side history with a bounded walk, count exactly only within that budget, and represent tags carefully. The source examples are not a complete schema oracle. Do not claim an exact `totalCommitsCount` after stopping a walk early. If the count cannot be obtained within a safe bound, defer that event payload support rather than send a fabricated count. Determine Cloudflare's cap and required semantics first.

### Durable capture and package ownership

Add a generic store change journal in `refs.ts`/`storage.ts`, written in the same SQL transaction as each successful ref change. Include incarnation-local sequence, name/from/to, and operation time. Keep this record free of Cloudflare concepts. Add `Repository.pendingRefChanges` and an acknowledgement method, or equivalent internal drain methods. Existing returned `moved` remains the prompt wake-up signal. Broadcasting only after the write can lose an event on a crash between commit and broadcast.

Add Cloudflare mapping and an outbox in `packages/artifacts/src/events.ts` and `outbox.ts`. Namespace readiness, tombstones, token issue/revoke, and corresponding outbox rows must share transactions. Event IDs are stable internal delivery keys, not invented fields in the public payload. Retain payload snapshots for deletes. Namespace deletion cannot discard undelivered events. Fork/copy must clear source transient journals/outboxes and never replay source events as destination events.

Repo ref journals drain to the Artifacts outbox using idempotent `{incarnation,sequence}` keys. Pin the before/after graph while enriching commit payloads, or snapshot bounded payload data before releasing objects to GC. Ack a repo journal only after the durable outbox accepts it. Ack an outbox delivery only after the destination confirms enqueue; retries may duplicate delivery, so use stable internal deduplication keys. Do not claim exactly once. The documented envelope has no event ID; keep internal IDs in queue transport metadata if supported and preserve `eventTimestamp` across retries.

Clone/fetch needs a new completion result/hook from `gitHttp` or `send`, since `moved` cannot describe reads. A v1/v2 request with no haves is only a heuristic for clone; empty fetches look similar. Capture a read event after a successful stream completion, not on info/refs or ls-refs. If Cloudflare classification remains opaque, mark that distinction as a deviation rather than presenting the heuristic as fact.

### Host delivery

OpenOrange already has Queues bindings, but a binding does not automatically subscribe to Artifacts events. Add host-owned subscription records, match account/repo source and event filters, and dispatch outbox records through the existing Queue producer path. Durable-object alarms recover undelivered batches after process death; bindings themselves do not spawn an unowned background loop. Queue consumer retries/DLQs belong to the existing Queues implementation. Test both publication and consumer ack/retry. If `triggers.events` targets Workflows is supported, route the same envelope to that host trigger mechanism. Otherwise document it separately; a Queues producer is not Workflow-trigger compatibility.

Rivet can retain `branchMoved` broadcasts for interactive subscribers and additionally broadcast the Cloudflare envelope. Durable subscriptions need a queue/outbox actor or a host-configured webhook delivery worker. Recommend a queue actor with durable SQL retry state and a small adapter for webhooks; an ephemeral actor broadcast alone is not Queue parity. Webhook endpoints are operator-configured, use the same SSRF-protected egress policy, include delivery authentication, and have bounded retries with a dead-letter record. Host configuration chooses destination, event filters, account/subscription IDs, and delivery limits. No new public `Artifacts.subscribe()` binding method exists in the researched declarations.

Use a proposed 128 KiB payload budget pending confirmed Cloudflare truncation rules, bounded batches, exponential retry, and retained failed deliveries with operator visibility. These are grove operational defaults, not Cloudflare limits. Reject a subscription configuration that cannot carry the required payload instead of silently dropping it.

### Proof, estimate, and risks

Run a Worker queue consumer against OpenOrange and a durable queue/webhook receiver against Rivet. Create, import, fork/copy, push multiple branches/tags, force-update, delete refs, fetch, clone, issue/revoke tokens, and delete a repo. Assert source identity, payload casing, initial-token events, per-ref mapping, and no secrets. Refused/no-op writes emit no pushed event. Crash immediately after each SQL change and before enqueue/ack; restart, then verify eventual delivery with stable internal keys and no duplicate logical capture. Force retries/DLQ and fork a repo with pending events to prove source events are not replayed. Verify deleted repo metadata survives until delivered and unrelated namespaces/tenants see no event.

Estimate: **4–6 days**, assuming production event probes resolve payload questions. Risks: exact push payload semantics, graph lifetime during enrichment, crash windows across two actors, subscription provisioning, and the absence of local simulator push events.

## 6. Remaining index coverage and scope choices

The following is a page-by-page disposition of the current [llms.txt](https://developers.cloudflare.com/artifacts/llms.txt). Items marked later are explicit compatibility gaps, not prerequisites silently included in the estimate.

| Page or topic | Recommendation and implementation impact | Proof, effort, and risk |
| --- | --- | --- |
| [Overview](https://developers.cloudflare.com/artifacts/), [get started](https://developers.cloudflare.com/artifacts/get-started/), [Workers quickstart](https://developers.cloudflare.com/artifacts/get-started/workers/), [REST quickstart](https://developers.cloudflare.com/artifacts/get-started/rest-api/) | Do. Re-run their create/token/Git flows against both hosts with host URLs. No extra Repository methods. | Included in final acceptance. Risk: outdated examples; prefer current API pages and types. |
| [How it works](https://developers.cloudflare.com/artifacts/concepts/how-artifacts-works/), [repositories](https://developers.cloudflare.com/artifacts/concepts/repositories/), [namespaces](https://developers.cloudflare.com/artifacts/concepts/namespaces/), [best practices](https://developers.cloudflare.com/artifacts/concepts/best-practices/) | Do. Document incarnation identity, token capability boundaries, automatic namespace creation, and fork cleanup. Do not promise Cloudflare global durability on one Rivet node. | Cross-namespace/name-reuse e2e; included. Global replication is a separate project. |
| [Authentication](https://developers.cloudflare.com/artifacts/guides/authentication/) and [Git](https://developers.cloudflare.com/artifacts/api/git-protocol/) | Do. Test Bearer and Basic repo auth, read/write restrictions, TTL and revocation; maintain v1/v2 fetch and v1 push. Cloudflare documents shallow/deepen fetch, which grove must also support coherently with shallow imports. No SSH or LFS implementation is specified here. | Shallow/deepen and auth e2e included. Advanced server negotiation may extend the shallow estimate. |
| [Limits](https://developers.cloudflare.com/artifacts/platform/limits/) | Do hard safety parity: enforce 100,000 immediate tree entries in validation and file commits; add 1 GB per-repo quota for new repos and configurable account storage accounting. Existing 64 MiB/50,000-object/32 MiB/1 MiB push limits remain. Rate limits are 2,000/10s per namespace control plane and per artifact Git; implement host admission counters without moving policy into store. Namespace names are 2–63 chars, distinct from the current repo validator. | Add boundary e2e using lowered configurable budgets, then a real folder boundary check and measured accounting. Store `quotaUsage`/reserve/release and copy/fork/import accounting must be atomic and rebuildable. Clarify whether bytes mean logical, compressed, or physical with probes. **5–8 days** including final acceptance work below; quota interpretation is a risk. |
| [ArtifactFS](https://developers.cloudflare.com/artifacts/guides/artifact-fs/) | Later. It starts with a blobless clone and hydrates through Git. Existing grove should not claim efficient ArtifactFS support merely because clone works. Add v2 filter/promisor-compatible serving only when verified; do not import missing promised blobs into a store that requires complete trees. | Real FUSE mount, first read, edit and push; **3–5 days** separate. Platform/FUSE support and filtered fetch semantics are risks. |
| [Build/deploy on push](https://developers.cloudflare.com/artifacts/guides/build-and-deploy-on-push/) | Later integration. Reuse pushed events, Workflows, and sandbox/Git capabilities. No deployment policy belongs in grove-store. Cloudflare-native Builds is an external service, not part of a repo actor. | Queue event starts Workflow, builds pinned commit, deploys test target; **2–4 days** if host Workflow/event support exists. |
| [Data localization](https://developers.cloudflare.com/artifacts/guides/data-localization/) | Later, fail explicitly when unsupported. EU/US jurisdiction is immutable per namespace and covers storage and processing. A Rivet placement policy must cover actors, copies, import, backups, outbox, and delivery data. Orange must likewise enforce its deployment placement. | Placement audit and forbidden cross-region copy tests; **2–4 days** after infrastructure exists, infrastructure excluded. |
| [Local development](https://developers.cloudflare.com/artifacts/guides/local-development/) | Do persistent local-state isolation and stable reachable Git remotes on restart in Orange. Remote binding mode is later unless already implemented. The newest CF simulator uses local by default, requires Git >=2.32, and lacks push/clone/fetch events. Grove's native implementation need not acquire a Git dependency just to mirror that simulator implementation. | Separate local/prod namespaces, restart and clone; included. Differential tests must identify simulator limitations. |
| [Wrangler commands](https://developers.cloudflare.com/artifacts/api/wrangler/) | Later feature implementation in Orange CLI; generated CLI/help alignment during pin migration remains required now. Namespace/repo/token commands can use Rivet REST. Do not add a CLI into store or pretend help parity executes commands. | CLI-to-REST e2e; **2–3 days** beyond pin alignment. |
| [Metrics](https://developers.cloudflare.com/artifacts/observability/metrics/) | Do host operation/error/duration/import/outbox metrics; later Cloudflare GraphQL API compatibility. Cloudflare's dataset is `artifactsEventsAdaptiveGroups`, with operation/error dimensions and duration aggregates, retained for 31 days. | Counters reflect successful and rejected requests without token labels; included operational hooks. GraphQL replica **3–5 days** plus retention backend, later. |
| [Git client](https://developers.cloudflare.com/artifacts/examples/git-client/), [isomorphic-git](https://developers.cloudflare.com/artifacts/examples/isomorphic-git/), [Sandbox SDK](https://developers.cloudflare.com/artifacts/examples/sandbox-sdk-artifacts/) | Do client smoke coverage for ordinary Git and a Worker-side JS Git client. Later Sandbox SDK parity; run an existing sandbox against returned URL rather than building a sandbox in grove. | Clone/push/read fixture, **0.5–1 day** inside final acceptance; SDK/platform dependencies remain external. |
| [Changelog](https://developers.cloudflare.com/artifacts/platform/changelog/) and [pricing](https://developers.cloudflare.com/artifacts/platform/pricing/) | Monitor for API changes; skip Cloudflare billing reproduction. Record a researched version/date rather than claiming rolling latest compatibility. | No billing code. Refresh generated/probe fixtures on pin updates. |

The storage limit page also lists 1 TB per account, unlimited namespace/repo counts, and grandfathered 10 GB repos created before 2026-09-29. Grove has no pre-cutoff Cloudflare repositories to grandfather. Do not infer a physical-disk limit from that marketing unit without confirming accounting. Expose self-hosted quota policy and known deviations. The shared store needs bounded reservation/checks; the host owns account aggregation. Rate-limit status/body details and exact quota failure codes are not specified in that page and require probes. ([Limits](https://developers.cloudflare.com/artifacts/platform/limits/).)

## 7. Build order and acceptance

| Order | Deliverable | Days | Exit condition |
| --- | --- | --- | --- |
| 1 | Pin migration, generated diff review, and small upstream contract probes | 2–3 | Current declarations generated; unknown behavior recorded; support status honest. |
| 2 | Binding read/info adapters on both hosts | 3–4 | Worker fixture and real-Git comparison pass, including Blob semantics and stale handles. |
| 3 | Bounded streaming receive and staging cleanup | 4–6 | Incremental pack path preserves quarantine/checksums/limits under failure and restart. |
| 4 | Durable shallow graph support | 4–6 | Depth import pack can be validated, copied, GC'd, cloned, and deepened safely. |
| 5 | Smart-HTTP import client, lifecycle, and protected host egress | 3–4 | v2/v1 import e2e, error fixture, SSRF suite, and lease takeover pass. |
| 6 | Rivet REST adapter, account namespace catalog, and admin auth | 4–6 | All documented routes exercised; unknown wire shapes confirmed or declared deviations. |
| 7 | Durable event journal/outbox and host delivery | 4–6 | Crash/retry and consumer e2e pass; production-only event questions resolved or marked partial. |
| 8 | Remaining hard limits, accounting, docs, and full acceptance | 5–8 | Quota/folder/rate gates, both-host workflows, docs and conformance checks pass. |
| Total | Core completion, excluding explicit later items | **29–43** | All required evidence below recorded. |

Install event journal hooks while editing receive/ref transactions in steps 3–4, even though delivery lands in step 7. Resolve quota accounting and push-event probe questions in step 1 so the final limits work does not reveal a new storage model. The estimates overlap in implementation touch points but do not count the same work twice. Protected egress infrastructure, region enforcement, and a complete external subscription/IAM control plane are separate scope if the current hosts cannot provide them.

Acceptance is mostly end-to-end: extend grove's existing real-Git `scripts/e2e.sh` and OpenOrange's `tests/artifacts/` fixtures. Run grove `pnpm check` and its self-hosted e2e path; run Orange's conformance package `pnpm generate`/`pnpm check`, runtime type checks, and `pnpm test:e2e 'tests/artifacts/*.test.ts'`. Use real Git as object and graph oracle, the current generated declaration as type oracle, and versioned Cloudflare behavioral transcripts for service-specific semantics. Tests do not fetch mutable upstream examples at runtime. Keep only targeted pure tests for pkt-line boundaries, parser limits, identity decoding, and deterministic state transitions.

Record actor/DO restart and lease-takeover results, staging/outbox cleanup, import peak memory, bytes transferred, and absence of credentials in logs. Confirm create/get/list do not wake unrelated repo objects. Keep old store consumers working while the Workers API migrates. Do not mark the whole Artifacts module implemented while import, response-schema, payload, jurisdiction, or quota deviations remain concealed.

## Appendix A. Current Artifacts declarations, verbatim

Source: `@cloudflare/workers-types@5.20261117.1`, tarball `package/index.d.ts`, from `interface ArtifactsRepoInfo` through the closing `Artifacts` interface. Formatting, comments, and fields below are unchanged. This package is Cloudflare's Apache-2.0-licensed declaration code; see its [LICENSE](https://unpkg.com/@cloudflare/workers-types@5.20261117.1/LICENSE). The block is the research contract, not a proposed hand-edit to Orange's generated reference.

```ts
interface ArtifactsRepoInfo {
  /** Unique repository ID. */
  id: string;
  /** Repository name. */
  name: string;
  /** Repository description, or null if not set. */
  description: string | null;
  /** Default branch name (e.g. "main"). */
  defaultBranch: string;
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** ISO 8601 last-updated timestamp. */
  updatedAt: string;
  /** ISO 8601 timestamp of the last push, or null if never pushed. */
  lastPushAt: string | null;
  /** Fork source (e.g. "github:owner/repo", "artifacts:namespace/repo"), or null if not a fork. */
  source: string | null;
  /** Whether the repository is read-only. */
  readOnly: boolean;
  /** HTTPS git remote URL. */
  remote: string;
}
/** Result of creating a repository — includes the initial access token. */
interface ArtifactsCreateRepoResult {
  /** Unique repository ID. */
  id: string;
  /** Repository name. */
  name: string;
  /** Repository description, or null if not set. */
  description: string | null;
  /** Default branch name. */
  defaultBranch: string;
  /** HTTPS git remote URL. */
  remote: string;
  /** Plaintext access token (only returned at creation time). */
  token: string;
}
/** Paginated list of repositories. */
interface ArtifactsRepoListResult {
  /** Repositories in this page (without the `remote` field). */
  repos: Omit<ArtifactsRepoInfo, "remote">[];
  /** Total number of repositories in the namespace. */
  total: number;
  /** Cursor for the next page, if there are more results. */
  cursor?: string;
}
/** Result of creating an access token. */
interface ArtifactsCreateTokenResult {
  /** Unique token ID. */
  id: string;
  /** Plaintext token (only returned at creation time). */
  plaintext: string;
  /** Token scope: "read" or "write". */
  scope: "read" | "write";
  /** ISO 8601 token expiry timestamp. */
  expiresAt: string;
}
/** Token metadata (no plaintext). */
interface ArtifactsTokenInfo {
  /** Unique token ID. */
  id: string;
  /** Token scope: "read" or "write". */
  scope: "read" | "write";
  /** Token state: "active", "expired", or "revoked". */
  state: "active" | "expired" | "revoked";
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** ISO 8601 expiry timestamp. */
  expiresAt: string;
}
/** Paginated list of tokens for a repository. */
interface ArtifactsTokenListResult {
  /** Tokens in this page. */
  tokens: ArtifactsTokenInfo[];
  /** Total number of tokens for the repository. */
  total: number;
}
/**
 * Classification of a Git tree entry derived from its mode.
 *
 * `tree` is a directory, `blob` is a regular file, `symlink` is a symbolic link,
 * `gitlink` is a submodule reference, and `exec` is an executable file.
 */
type ArtifactsTreeEntryType = "tree" | "blob" | "symlink" | "gitlink" | "exec";
/** An immediate child of a Git tree returned by {@link ArtifactsRepo.readTree}. */
interface ArtifactsTreeEntry {
  /** Name relative to the tree being read. */
  name: string;
  /** Canonical Git mode, such as `100644` for a file or `40000` for a tree. */
  mode: string;
  /** Lowercase, 40-character SHA-1 object ID. */
  hash: string;
  /** Classification derived from `mode`. */
  type: ArtifactsTreeEntryType;
}
/** Decoded metadata returned by {@link ArtifactsRepo.readCommit} and {@link ArtifactsRepo.log}. */
interface ArtifactsCommitMetadata {
  /** Lowercase, 40-character SHA-1 commit ID. */
  hash: string;
  /** Lowercase, 40-character SHA-1 ID of the commit's root tree. */
  treeHash: string;
  /** Commit message with one trailing newline removed, if present. */
  message: string;
  /** Author identity from the commit. */
  author: {
    /** Author name. */
    name: string;
    /** Author email address. */
    email: string;
  };
  /** Committer identity from the commit. */
  committer: {
    /** Committer name. */
    name: string;
    /** Committer email address. */
    email: string;
  };
  /** Parent commit IDs in Git order; empty for a root commit. */
  parents: string[];
  /** Author timestamp in Unix seconds. */
  authoredAt: number;
  /** Committer timestamp in Unix seconds. */
  committedAt: number;
}
/**
 * Repository capability returned by {@link Artifacts.get}.
 *
 * Metadata is available through {@link info}, not as properties on the capability.
 * Methods may throw `ArtifactsError` with code `INTERNAL_ERROR` if an unexpected service error occurs.
 *
 * The capability is an RPC stub. Dispose of it when finished, for example with
 * `using repo = await env.ARTIFACTS.get(name);`, to release it before the request ends.
 */
interface ArtifactsRepo extends Disposable {
  /**
   * Create an access token for this repo.
   * @param scope Token scope: "write" (default) or "read".
   * @param ttl Time-to-live in seconds (default 86400, min 60, max 31536000).
   * @throws {ArtifactsError} with code `INVALID_TTL` if ttl is out of range.
   */
  createToken(
    scope?: "write" | "read",
    ttl?: number,
  ): Promise<ArtifactsCreateTokenResult>;
  /** List tokens for this repo (metadata only, no plaintext). */
  listTokens(): Promise<ArtifactsTokenListResult>;
  /**
   * Revoke a token by plaintext or ID.
   * @param tokenOrId Plaintext token or token ID.
   * @returns true if revoked, false if not found.
   * @throws {ArtifactsError} with code `INVALID_INPUT` if tokenOrId is empty.
   */
  revokeToken(tokenOrId: string): Promise<boolean>;
  /**
   * Retrieve current repository metadata. Each call performs a fresh lookup.
   * @returns Current public repository metadata.
   * @throws {ArtifactsError} `NOT_FOUND` if the repository was deleted, or `INTERNAL_ERROR` on
   * an unexpected lookup failure.
   */
  info(): Promise<ArtifactsRepoInfo>;
  /**
   * Read the raw bytes of a Git blob by object ID.
   * @param hash Lowercase, 40-character SHA-1 object ID.
   * @returns An untyped {@link Blob}, or `null` if the object is missing or is not a Git blob.
   * @throws {ArtifactsError} `INVALID_INPUT` for a malformed hash, `MEMORY_LIMIT` if the object
   * cannot be buffered safely, or `INTERNAL_ERROR` on an unexpected read failure.
   * @see {@link ArtifactsRepo.readFile} to resolve a file by ref and path.
   */
  readBlob(hash: string): Promise<Blob | null>;
  /**
   * Read the immediate children of a Git tree by object ID.
   * @param hash Lowercase, 40-character SHA-1 tree ID.
   * @returns Tree entries, or `null` if the object is missing.
   * @throws {ArtifactsError} `INVALID_INPUT` for a malformed hash, or `INTERNAL_ERROR` if the
   * object is not a valid tree or the read fails unexpectedly.
   * @see {@link ArtifactsTreeEntry}
   */
  readTree(hash: string): Promise<ArtifactsTreeEntry[] | null>;
  /**
   * Decode a Git commit by object ID.
   * @param hash Lowercase, 40-character SHA-1 commit ID.
   * @returns Commit metadata, or `null` if the object is missing.
   * @throws {ArtifactsError} `INVALID_INPUT` for a malformed hash, or `INTERNAL_ERROR` if the
   * object is not a valid commit or the read fails unexpectedly.
   * @see {@link ArtifactsCommitMetadata}
   */
  readCommit(hash: string): Promise<ArtifactsCommitMetadata | null>;
  /**
   * Resolve a file from a branch, tag, or commit ID and return its bytes with a browser-safe
   * content type in {@link Blob.type}.
   * @param args File lookup options.
   * @param args.ref Branch, tag, or commit ID to resolve.
   * @param args.path Non-empty repository-relative path.
   * @returns A MIME-typed {@link Blob}, or `null` if the ref or path cannot resolve to a file.
   * @throws {ArtifactsError} `INVALID_INPUT` if either argument is empty, `MEMORY_LIMIT` if the
   * file cannot be buffered safely, or `INTERNAL_ERROR` on an unexpected read failure.
   */
  readFile(args: { ref: string; path: string }): Promise<Blob | null>;
  /**
   * List commits along the first-parent chain, newest first.
   * @param opts History options. All fields are optional.
   * @param opts.ref Branch, tag, or commit ID; defaults to `HEAD`.
   * @param opts.limit Maximum results; defaults to `50` and is capped at `1000`.
   * @param opts.offset Number of matching commits to skip; defaults to `0`.
   * @returns Commit metadata, or an empty array if the ref cannot be resolved.
   * @throws {ArtifactsError} `INTERNAL_ERROR` on an unexpected traversal failure.
   * @see {@link ArtifactsCommitMetadata}
   */
  log(opts?: {
    ref?: string;
    limit?: number;
    offset?: number;
  }): Promise<ArtifactsCommitMetadata[]>;
  // ── Fork ──
  /**
   * Fork this repo to a new repo.
   * @param name Target repository name.
   * @param opts Optional: description, readOnly flag, defaultBranchOnly (default true).
   * @throws {ArtifactsError} with code `INVALID_REPO_NAME` if name is invalid.
   * @throws {ArtifactsError} with code `ALREADY_EXISTS` if the target repo already exists.
   * @throws {ArtifactsError} with code `FORK_IN_PROGRESS` if a fork is already running.
   */
  fork(
    name: string,
    opts?: {
      description?: string;
      readOnly?: boolean;
      defaultBranchOnly?: boolean;
    },
  ): Promise<ArtifactsCreateRepoResult>;
}
// ── Error types ──────────────────────────────────────────────────────────────
/**
 * Error codes returned by Artifacts binding operations.
 *
 * Each code maps to a numeric code available on `ArtifactsError.numericCode`.
 */
type ArtifactsErrorCode =
  | "ALREADY_EXISTS"
  | "NOT_FOUND"
  | "CREATE_IN_PROGRESS"
  | "IMPORT_IN_PROGRESS"
  | "FORK_IN_PROGRESS"
  | "INVALID_INPUT"
  | "INVALID_REPO_NAME"
  | "INVALID_TTL"
  | "INVALID_URL"
  | "REMOTE_AUTH_REQUIRED"
  | "UPSTREAM_UNAVAILABLE"
  | "MEMORY_LIMIT"
  | "INTERNAL_ERROR";
/**
 * Error thrown by Artifacts binding operations.
 *
 * Uses a string `.code` discriminator following the Cloudflare platform
 * convention (StreamError, ImagesError, etc.). The `.numericCode` matches
 * the REST API `errors[].code` values.
 */
interface ArtifactsError extends Error {
  readonly name: "ArtifactsError";
  /** String error code for programmatic matching. */
  readonly code: ArtifactsErrorCode;
  /** Numeric error code matching the REST API. */
  readonly numericCode: number;
}
// ── Binding ──────────────────────────────────────────────────────────────────
/**
 * Artifacts binding — namespace-level operations.
 *
 * Methods may throw `ArtifactsError` with code `INTERNAL_ERROR` if an unexpected service error occurs.
 */
interface Artifacts {
  /**
   * Create a new repository with an initial access token.
   * @param name Repository name (alphanumeric, dots, hyphens, underscores).
   * @param opts Optional: readOnly flag, description, default branch name.
   * @returns Repo metadata with initial token.
   * @throws {ArtifactsError} with code `INVALID_REPO_NAME` if name is invalid.
   * @throws {ArtifactsError} with code `ALREADY_EXISTS` if the repo already exists.
   */
  create(
    name: string,
    opts?: {
      readOnly?: boolean;
      description?: string;
      setDefaultBranch?: string;
    },
  ): Promise<ArtifactsCreateRepoResult>;
  /**
   * Get a handle to an existing repository.
   * @param name Repository name.
   * @returns Repo handle.
   * @throws {ArtifactsError} with code `NOT_FOUND` if the repo does not exist.
   * @throws {ArtifactsError} with code `CREATE_IN_PROGRESS` if the repo is still being created.
   * @throws {ArtifactsError} with code `IMPORT_IN_PROGRESS` if the repo is still importing.
   * @throws {ArtifactsError} with code `FORK_IN_PROGRESS` if the repo is still forking.
   */
  get(name: string): Promise<ArtifactsRepo>;
  /**
   * Import a repository from an external git remote.
   * @param params Source URL and optional branch/depth, plus target name and options.
   * @returns Repo metadata with initial token.
   * @throws {ArtifactsError} with code `INVALID_REPO_NAME` if the target name is invalid.
   * @throws {ArtifactsError} with code `INVALID_INPUT` if the source URL is not valid HTTPS.
   * @throws {ArtifactsError} with code `INVALID_URL` if the source URL does not point to a git repository.
   * @throws {ArtifactsError} with code `REMOTE_AUTH_REQUIRED` if the remote requires authentication.
   * @throws {ArtifactsError} with code `NOT_FOUND` if the remote repository does not exist.
   * @throws {ArtifactsError} with code `UPSTREAM_UNAVAILABLE` if the remote cannot be reached.
   * @throws {ArtifactsError} with code `MEMORY_LIMIT` if the import exceeds service memory limits.
   * @throws {ArtifactsError} with code `ALREADY_EXISTS` if the target repo already exists.
   */
  import(params: {
    source: {
      url: string;
      branch?: string;
      depth?: number;
    };
    target: {
      name: string;
      opts?: {
        description?: string;
        readOnly?: boolean;
      };
    };
  }): Promise<ArtifactsCreateRepoResult>;
  /**
   * List repositories with cursor-based pagination.
   * @param opts Optional: limit (1–200, default 50), cursor for next page.
   */
  list(opts?: {
    limit?: number;
    cursor?: string;
  }): Promise<ArtifactsRepoListResult>;
  /**
   * Delete a repository and all associated tokens.
   * @param name Repository name.
   * @returns true if deleted, false if not found.
   * @throws {ArtifactsError} with code `INVALID_REPO_NAME` if name is invalid.
   */
  delete(name: string): Promise<boolean>;
}
```

## Summary

Complete the binding contract first, then build imports on a streaming, quarantined receive path with durable shallow boundaries and protected egress. Reuse the existing incarnation/lease lifecycle rather than adding a second job model. Expose REST only at Rivet's authenticated front door, with a small namespace catalog and wire-format adapters. Capture lifecycle and ref events durably before delivering through Orange Queues or a Rivet queue actor. The core work is 29–43 engineer-days; the largest surprises are the breaking repo-capability/type changes, shallow history's effect on every graph walk, and the current Cloudflare local simulator's lack of push events.
