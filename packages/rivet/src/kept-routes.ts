import { type RepoRoute, type RouteRepo, isNamespaceAnswer } from "./front-door.js";

export const KEPT_LINKS = 64;
export const LINK_IDLE_MS = 10_000;
export const LINK_ANSWER_MS = 2_000;

export interface NamespaceLink {
  state(): "open" | "opening" | "closed";
  gitRoute(repo: string, token: string | null): Promise<RepoRoute>;
  dispose(): Promise<void>;
}

interface Kept {
  link: NamespaceLink;
  idle: NodeJS.Timeout;
}

interface KeptRoutes {
  route: RouteRepo;
  close(): Promise<void>;
}

export const linkState = (status: "idle" | "connecting" | "connected" | "disconnected") => (status === "connected" ? "open" : status === "connecting" ? "opening" : "closed");

type LinkAnswer = { route: RepoRoute } | { error: Error } | "late";

async function answerWithin(asked: Promise<RepoRoute>, ms: number): Promise<LinkAnswer> {
  let timer: NodeJS.Timeout | undefined;

  const late = new Promise<"late">((done) => {
    timer = setTimeout(() => done("late"), ms);
  });

  try {
    const first = await Promise.race([asked, late]);

    return first === "late" ? "late" : { route: first };
  } catch (e) {
    return { error: e instanceof Error ? e : new Error(String(e)) };
  } finally {
    clearTimeout(timer);
  }
}

export function keptRoutes(ask: RouteRepo, open: (namespace: string) => NamespaceLink, maxLinks: number, idleMs: number, answerMs: number): KeptRoutes {
  const kept = new Map<string, Kept>();

  const drop = async (ns: string, entry: Kept) => {
    if (kept.get(ns) === entry) kept.delete(ns);

    clearTimeout(entry.idle);
    await entry.link.dispose().catch(() => {});
  };

  const keep = (ns: string) => {
    const entry: Kept = { link: open(ns), idle: setTimeout(() => void drop(ns, entry), idleMs) };

    entry.idle.unref();
    kept.set(ns, entry);
  };

  const overLink = async (ns: string, entry: Kept, repo: string, token: string | null): Promise<RepoRoute | null> => {
    entry.idle.refresh();

    const state = entry.link.state();

    if (state === "opening") return null;

    const answer: LinkAnswer = state === "open" ? await answerWithin(entry.link.gitRoute(repo, token), answerMs) : "late";

    if (answer !== "late" && "route" in answer) return answer.route;

    if (answer !== "late" && isNamespaceAnswer(answer.error)) throw answer.error;

    void drop(ns, entry);

    return null;
  };

  return {
    route: async (ns, repo, token) => {
      const entry = kept.get(ns);
      const answered = entry === undefined ? null : await overLink(ns, entry, repo, token);

      if (answered !== null) return answered;

      const route = await ask(ns, repo, token);

      if (!kept.has(ns) && kept.size < maxLinks) keep(ns);

      return route;
    },
    close: async () => {
      await Promise.all([...kept].map(([ns, entry]) => drop(ns, entry)));
    },
  };
}
