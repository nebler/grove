import { execFile, execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ObjectType } from "../src/format/objects.js";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "pack.threads", GIT_CONFIG_VALUE_0: "1",
};

export interface GitObject {
  type: ObjectType;
  data: Buffer;
}

export class Git {
  readonly dir: string;

  constructor(refs: "files" | "reftable" = "files") {
    this.dir = mkdtempSync(join(tmpdir(), "grove-oracle-"));
    this.run("init", "-q", "-b", "main", `--ref-format=${refs}`);
  }

  run(...args: string[]): string {
    return this.bytes(Buffer.alloc(0), ...args).toString("utf8").trim();
  }

  async runAsync(...args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", args, { cwd: this.dir, env: ENV, maxBuffer: 256 << 20 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args.join(" ")}: ${stderr}`));
        else resolve(stdout.trim());
      });
    });
  }

  async exitAsync(input: Buffer, ...args: string[]): Promise<{ status: number; stdout: Buffer }> {
    return new Promise((resolve, reject) => {
      const child = execFile("git", args, { cwd: this.dir, env: ENV, encoding: "buffer", maxBuffer: 256 << 20 }, (error, stdout) => {
        if (error === null) resolve({ status: 0, stdout });
        else if (Number.isInteger(error.code) && !error.signal) resolve({ status: Number(error.code), stdout });
        else reject(new Error(`git ${args[0] ?? ""} didn't run: ${error.message}`));
      });

      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  }

  async bytesAsync(input: Buffer, ...args: string[]): Promise<Buffer> {
    const { status, stdout } = await this.exitAsync(input, ...args);

    if (status !== 0) throw new Error(`git ${args.join(" ")} exited ${status}`);

    return stdout;
  }

  bytes(input: Buffer, ...args: string[]): Buffer {
    return execFileSync("git", args, { cwd: this.dir, env: ENV, input, maxBuffer: 256 << 20, timeout: 600_000 });
  }

  runWithInputFile(path: string, ...args: string[]): void {
    const fd = openSync(join(this.dir, path), "r");

    try {
      execFileSync("git", args, { cwd: this.dir, env: ENV, stdio: [fd, "pipe", "pipe"], timeout: 600_000 });
    } finally {
      closeSync(fd);
    }
  }

  write(path: string, content: string | Buffer) {
    execFileSync("mkdir", ["-p", join(this.dir, path, "..")]);
    writeFileSync(join(this.dir, path), content);
  }

  commit(message: string): string {
    this.run("add", "-A");
    this.run("commit", "-q", "--allow-empty", "-m", message);

    return this.run("rev-parse", "HEAD");
  }

  objects(): Map<string, GitObject> {
    const out = new Map<string, GitObject>();
    const b = this.bytes(Buffer.alloc(0), "cat-file", "--batch-all-objects", "--batch");
    let p = 0;

    while (p < b.length) {
      const nl = b.indexOf(0x0a, p);
      const [oid = "", type = "", size = "0"] = b.subarray(p, nl).toString("ascii").split(" ");
      const start = nl + 1;
      const end = start + Number(size);

      out.set(oid, { type: objectType(type), data: Buffer.from(b.subarray(start, end)) });
      p = end + 1;
    }

    return out;
  }

  pack(revs: string[], ...flags: string[]): Buffer {
    return this.bytes(Buffer.from(`${revs.join("\n")}\n`), "pack-objects", "--stdout", "--revs", "-q", ...flags);
  }

  verifyPack(pack: Buffer, tip: string): void {
    const other = new Git();

    try {
      other.bytes(pack, "index-pack", "--strict", "--stdin");
      other.run("update-ref", "refs/heads/main", tip);
      other.run("fsck", "--full", "--strict", "--no-dangling");
    } finally {
      other.remove();
    }
  }

  remove() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

function objectType(t: string): ObjectType {
  if (t === "commit" || t === "tree" || t === "blob" || t === "tag") return t;

  throw new Error(`git printed an unknown object type ${t}`);
}
