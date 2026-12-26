import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db.ts";
import { createServer } from "./index.ts";
import { appTask, fakeSpace } from "./testing.ts";

const NOW = Date.parse("2026-11-08T13:00:00.000Z");
const space = fakeSpace({ now: () => NOW, tasks: [appTask("theme-watch", "refresh")], apps: [{ name: "theme-watch", title: "Theme Watch", url: "https://theme-watch.example/" }] });
const db = openDatabase(":memory:");
const app = createServer({
  db, space, port: 0, web: false, app: "task-shelf", machine: "box", machineZone: "America/Los_Angeles",
  dataDir: mkdtempSync(join(tmpdir(), "task-shelf-")), now: () => NOW, log: () => {},
});
afterAll(() => app.stop());
const base = `http://127.0.0.1:${app.port}`;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("routes", () => {
  test("health and meta", async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect(await (await fetch(`${base}/api/meta`)).json()).toMatchObject({ ok: true, app: "task-shelf", machine: "box", writable: true });
  });

  test("the icon is served from beside the source on every platform", async () => {
    const r = await fetch(`${base}/icon.png`);
    expect(r.status).toBe(200);
    expect((await r.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  test("create a job, see it in the overview, pause and run it", async () => {
    const res = await post("/api/jobs", { name: "nightly", kind: "command", command: "echo hi", schedule: { kind: "cron", expr: "0 3 * * *" }, zone: "Asia/Shanghai" });
    expect(res.status).toBe(201);
    const { job } = (await res.json()) as { job: { id: number; schedule: { tz: string } } };
    expect(job.schedule.tz).toBe("Asia/Shanghai");
    const ov = (await (await fetch(`${base}/api/overview`)).json()) as { rows: { owner: string; name: string }[]; counts: { total: number; mine: number } };
    expect(ov.counts).toMatchObject({ total: 1, mine: 1 });   // theme-watch's task is not listed
    expect(ov.rows.map((r) => `${r.owner}:${r.name}`)).toEqual(["mine:nightly"]);
    expect((await (await post(`/api/jobs/${job.id}/pause`, {})).json()) as object).toMatchObject({ ok: true, job: { enabled: false } });
    expect((await (await post(`/api/jobs/${job.id}/run`, {})).json()) as object).toMatchObject({ ok: true, started: true });
  });

  test("errors come back with a code", async () => {
    const res = await post("/api/jobs", { name: "x", kind: "command", command: "true", schedule: { kind: "cron", expr: "0 3 * * *", tz: "PST" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, code: "bad-zone" });
    expect((await post("/api/jobs/999/run", {})).status).toBe(404);
  });

  test("schedule preview", async () => {
    const r = (await (await post("/api/schedule/preview", { schedule: { kind: "cron", expr: "30 8 * * 1-5" }, zone: "America/Los_Angeles" })).json()) as { text: { zh: string }; next: string[] };
    expect(r.text.zh).toBe("工作日 08:30");
    expect(r.next[0]).toBe("2026-11-09T16:30:00.000Z");
  });

  test("writes from another site, or not as JSON, are refused", async () => {
    expect((await post("/api/jobs", { name: "evil", kind: "command", command: "true", schedule: { kind: "every", every: "1h" } }, { origin: "https://evil.example", host: "task-shelf.example" })).status).toBe(403);
    expect((await fetch(`${base}/api/jobs`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(403);
  });

  test("a change is logged for who made it", async () => {
    const { job } = (await (await post("/api/jobs", { name: "by-agent", kind: "command", command: "true", schedule: { kind: "every", every: "1h" }, actor: "assistant" })).json()) as { job: { id: number } };
    await post(`/api/jobs/${job.id}/pause`, { actor: "assistant" });
    await post(`/api/jobs/${job.id}/resume`, {});
    const { changes } = (await (await fetch(`${base}/api/jobs/${job.id}`)).json()) as { changes: { actor: string; action: string }[] };
    expect(changes.map((c) => `${c.actor}:${c.action}`)).toEqual(["page:resume", "assistant:pause", "assistant:create"]);
    await post(`/api/jobs/${job.id}/archive`, {});
  });

  test("the former chat can be read and not written", async () => {
    expect(await (await fetch(`${base}/api/chats`)).json()).toEqual({ ok: true, chats: [] });
    const add = db.query("INSERT INTO chat (session, role, text, actions, confirm, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    add.run(1, "user", "why did ping fail?", null, null, NOW - 9000);
    add.run(1, "assistant", "It timed out.", JSON.stringify([{ tool: "get_runs", ok: true, summary: "Read ping" }]), null, NOW - 8000);
    add.run(2, "user", "delete ping", null, null, NOW - 1000);
    expect(((await (await fetch(`${base}/api/chats`)).json()) as { chats: unknown[] }).chats).toEqual([
      { session: 2, messages: 1, first: "delete ping", startedAt: NOW - 1000, lastAt: NOW - 1000 },
      { session: 1, messages: 2, first: "why did ping fail?", startedAt: NOW - 9000, lastAt: NOW - 8000 },
    ]);
    const { messages } = (await (await fetch(`${base}/api/chats/1`)).json()) as { messages: { role: string; text: string; actions: unknown[] }[] };
    expect(messages.map((m) => `${m.role}: ${m.text} ${m.actions.length}`)).toEqual(["user: why did ping fail? 0", "assistant: It timed out. 1"]);
    expect((await fetch(`${base}/api/chats/9`)).status).toBe(404);
    expect((await post("/api/assistant", { message: "hi" })).status).toBe(404);
  });

  test("another app's task is not listed and its runs are not reachable", async () => {
    space.runsOf.set("theme-watch-refresh", [{ id: 1, taskId: "theme-watch-refresh", startedAt: NOW - 1000, endedAt: NOW, status: "ok", trigger: "schedule" }]);
    const o = (await (await fetch(`${base}/api/overview`)).json()) as { rows: { app: string }[] };
    expect(o.rows.some((r) => r.app === "theme-watch")).toBe(false);
    expect((await fetch(`${base}/api/rows/theme-watch-refresh/runs`)).status).toBe(404);
  });
});
