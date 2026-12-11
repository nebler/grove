import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { Repository } from "grove-store";
import { memorySql } from "grove-store/testing";
import { NEGOTIATION_BYTES } from "grove-store/transport";
import { gitHttp } from "../src/git-http.js";

interface StreamInit extends RequestInit {
  duplex: "half";
}

describe("what a request reads", () => {
  it("a body is read only with the access it needs, and then at most to its limit, again after gunzip", async () => {
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 1 << 20, maxObjects: 10, maxFileBytes: 1 << 20, maxRefBytes: 4 << 10 } });

    await repo.init({ defaultBranch: "main" });

    const endless = (path: string) => {
      const read = { bytes: 0 };

      const body = new ReadableStream<Uint8Array>({
        pull(ctl) {
          read.bytes += 64 << 10;

          ctl.enqueue(new Uint8Array(64 << 10).fill(0x30));

          if (read.bytes >= 64 << 20) ctl.close();
        },
      }, { highWaterMark: 0 });

      const init: StreamInit = { method: "POST", body, duplex: "half" };

      return { read, request: new Request(`http://x/r.git/${path}`, init) };
    };

    const answer = async (path: string, access: { read: boolean; write: boolean }) => {
      const { read, request } = endless(path);
      const { response } = await gitHttp(repo, request, access);

      return { status: response.status, read: read.bytes };
    };

    assert.deepEqual(await answer("git-receive-pack", { read: false, write: false }), { status: 401, read: 0 });
    assert.deepEqual(await answer("git-receive-pack", { read: true, write: false }), { status: 403, read: 0 });

    const push = await answer("git-receive-pack", { read: true, write: true });

    assert.ok(push.status === 200 && push.read <= (2 << 20) + (128 << 10), `a push read ${push.read} bytes, answered ${push.status}`);

    const fetch = await answer("git-upload-pack", { read: true, write: false });

    assert.ok(fetch.status === 413 && fetch.read <= NEGOTIATION_BYTES + (128 << 10), `a fetch read ${fetch.read} bytes`);

    const zipped = new Request("http://x/r.git/git-upload-pack", { method: "POST", body: gzipSync(Buffer.alloc(64 << 20)), headers: { "content-encoding": "gzip" } });

    assert.equal((await gitHttp(repo, zipped, { read: true, write: false })).response.status, 413, "64 MiB from 64 KiB of gzip");
  });
});
