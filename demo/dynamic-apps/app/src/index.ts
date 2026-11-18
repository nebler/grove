import { Hono } from "hono";

const app = new Hono();

app.get("/", (context) =>
  context.json({ ok: true, message: "Hello from Dynamic Apps" }),
);

export default app;
