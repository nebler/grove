import type { IncomingMessage, ServerResponse } from "node:http";

export interface Served {
  answer(req: IncomingMessage, res: ServerResponse): Promise<void>;
  read(commit: string, path: string): Promise<number>;
  collect(): Promise<{ again: boolean }>;
  restart(): Promise<void>;
  storedBytes(): Promise<number>;
  statements(): number;
}

export interface MemoryWindow {
  open(): void;
  close(): number;
}

export interface Host {
  memory: MemoryWindow;
  open(name: string): Promise<Served>;
}
