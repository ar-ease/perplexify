import { test, expect, afterAll } from "bun:test";
import { app } from "./index";

const server = app.listen(0);
const { port } = server.address() as { port: number };
const base = `http://localhost:${port}`;

afterAll(() => server.close());

test("GET / returns ok", async () => {
  const res = await fetch(`${base}/`);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toEqual({ ok: true });
});
