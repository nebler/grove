import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Repository } from "grove-store";
import { ZERO, memorySql } from "grove-store/testing";
import { DELIM, FLUSH, fetchMeter, pkt } from "grove-store/transport";
import { gitHttp, uploadPack } from "../src/git-http.js";

describe("CPU bounds", () => {
  it("ls-refs with 30,000 refs and 30,000 prefixes compares each ref with one prefix", { timeout: 20_000 }, async () => {
    const sql = memorySql();
    const repo = new Repository(sql);

    await repo.init({ defaultBranch: "main" });

    for (let i = 0; i < 30_000; i++) await sql.execute("INSERT INTO refs (name, oid) VALUES (?, ?)", `refs/tags/t${i}`, "1".repeat(40));

    const prefixes = Array.from({ length: 30_000 }, (_, i) => pkt(`ref-prefix refs/heads/p${i}\n`));
    const body = Buffer.concat([pkt("command=ls-refs\n"), DELIM, ...prefixes, pkt("ref-prefix refs/tags/t2999\n"), FLUSH]);
    const res = await uploadPack(repo, body, "main", true, fetchMeter());
    const text = Buffer.from(await res.arrayBuffer()).toString("latin1");

    assert.deepEqual(text.match(/refs\/tags\/\S+/g), ["refs/tags/t2999", ...Array.from({ length: 10 }, (_, i) => `refs/tags/t2999${i}`)]);
  });

  it("a push's ref updates over its limit are refused as they are read, before anything is stored", async () => {
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 1 << 20, maxObjects: 10, maxFileBytes: 1 << 20, maxRefBytes: 4 << 10 } });

    await repo.init({ defaultBranch: "main" });

    const commands = Array.from({ length: 60 }, (_, i) => pkt(`${ZERO} ${"1".repeat(40)} refs/heads/b${i}${i ? "" : "\0report-status"}\n`));
    const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: Buffer.concat([...commands, FLUSH]) });
    const { response, push } = await gitHttp(repo, request, { read: true, write: true });

    assert.match(Buffer.from(await response.arrayBuffer()).toString(), /^[0-9a-f]{4}unpack ref updates over 4 KiB\n0000$/);
    assert.equal(push?.results.length, 0, "no line per ref: the commands past the limit were never read");
    assert.equal((await repo.metrics()).objects, 0);
  });
});
