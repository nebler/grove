export interface Engine {
  endpoint: string;
  namespace: string;
  token: string;
}

interface Listed {
  actors: { actor_id: string; key: string }[];
  pagination: { cursor: string | null };
}

const PAGE = "100";

async function engineCall(engine: Engine, method: string, path: string, query: URLSearchParams): Promise<Response> {
  const res = await fetch(`${engine.endpoint}${path}?${query}`, { method, headers: { authorization: `Bearer ${engine.token}` } });

  if (!res.ok) throw new Error(`the engine answered ${method} ${path} with ${res.status}: ${await res.text()}`);

  return res;
}

export async function workspacesOfRun(engine: Engine, run: string): Promise<{ id: string; key: string }[]> {
  const found: { id: string; key: string }[] = [];
  const query = new URLSearchParams({ namespace: engine.namespace, name: "workspace", limit: PAGE });

  for (;;) {
    const listed: Listed = await (await engineCall(engine, "GET", "/actors", query)).json();

    found.push(...listed.actors.flatMap((a) => (a.key.startsWith(`${run}-`) ? [{ id: a.actor_id, key: a.key }] : [])));

    if (listed.actors.length === 0 || listed.pagination.cursor === null) return found;

    query.set("cursor", listed.pagination.cursor);
  }
}

export async function destroyActor(engine: Engine, id: string): Promise<void> {
  await engineCall(engine, "DELETE", `/actors/${encodeURIComponent(id)}`, new URLSearchParams({ namespace: engine.namespace }));
}
