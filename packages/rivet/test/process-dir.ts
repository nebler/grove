import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const running = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const ownerOf = (name: string, prefix: string) => (name.startsWith(prefix) ? Number(name.slice(prefix.length).split("-")[0]) : 0);

export function processDir(prefix: string, root = tmpdir()): string {
  for (const name of readdirSync(root)) {
    const owner = ownerOf(name, prefix);

    if (Number.isSafeInteger(owner) && owner > 0 && owner !== process.pid && !running(owner)) rmSync(join(root, name), { recursive: true, force: true });
  }

  return mkdtempSync(join(root, `${prefix}${process.pid}-`));
}
