import type { Repository } from "grove-store";
import type { Git } from "grove-store/testing";

export type RawEntry = [mode: string, name: string, oid: string];

export const objectIn = (git: Git, type: string, body: Buffer) => git.bytes(body, "hash-object", "-w", "--literally", "-t", type, "--stdin").toString().trim();

export const treeIn = (git: Git, entries: RawEntry[]) => objectIn(git, "tree", Buffer.concat(entries.flatMap(([mode, name, oid]) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")])));

export async function pushTree(git: Git, repo: Repository, tree: string): Promise<string> {
  const commit = objectIn(git, "commit", Buffer.from(`tree ${tree}\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\n\nx\n`));

  await repo.receive(git.pack([commit]), [{ name: "refs/heads/main", expect: null, to: commit }]);

  return commit;
}
