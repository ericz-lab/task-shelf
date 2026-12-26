import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError, connect, fieldsOf, readArgs, run, scheduleOf } from "./cli.ts";
import { openDatabase } from "./db.ts";
import { createServer } from "./index.ts";
import { forwarder } from "./remote.ts";
import { fakeSpace } from "./testing.ts";

const NOW = Date.parse("2026-11-08T13:00:00.000Z");
const mk = (machine: string, extra: Partial<Parameters<typeof createServer>[0]> = {}) => {
  const space = fakeSpace({ now: () => NOW });
  const db = openDatabase(":memory:");
  const app = createServer({ db, space, port: 0, web: false, app: "task-shelf", machine, machineZone: "UTC", dataDir: mkdtempSync(join(tmpdir(), "task-shelf-")), now: () => NOW, log: () => {}, ...extra });
  return { app, space, db, base: `http://127.0.0.1:${app.port}` };
};

const far = mk("box");
const here = mk("home", {
  machines: async () => ({ local: "home", peers: ["box"], error: null }),
  forward: forwarder({ apiUrl: "http://space", app: "task-shelf", token: "t", fetch: (async (_u: string, init: RequestInit) => fetch(`${far.base}/api/remote`, { ...init, headers: { ...(init.headers as Record<string, string>), "x-space-caller": "home/task-shelf" } })) as unknown as typeof fetch }),
});
afterAll(() => { here.app.stop(); far.app.stop(); });

/** ai-space's bus for this app calling its own capability. */
const asked: string[] = [];
const bus = (async (url: string, init: RequestInit) => {
  asked.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
  return fetch(`${here.base}/api/remote`, { method: "POST", headers: { "content-type": "application/json", "x-space-caller": "task-shelf" }, body: init.body });
}) as unknown as typeof fetch;
const call = connect({ SPACE_API_URL: "http://space/", SPACE_APP: "task-shelf", SPACE_APP_TOKEN: "tok" }, bus);
const sh = (...argv: string[]) => run(argv, call);
const failure = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e instanceof CliError ? e.message : `not a CliError: ${e}`; } return "no error"; };

describe("arguments", () => {
  test("options with a value, flags, and what a command does not take", () => {
    expect(readArgs(["create", "ping", "--url=https://x.example/a=b", "--every", "1h", "--paused"])).toEqual({ command: "create", args: ["ping"], o: { url: "https://x.example/a=b", every: "1h", paused: "1" } });
    expect(readArgs(["create", "x", "--command", "--weird"]).o.command).toBe("--weird");
    for (const bad of [["delete", "x"], ["pause"], ["pause", "x", "--force"], ["update", "x", "--name"], ["create", "two", "words"], ["list", "--all=1"]]) expect(() => readArgs(bad)).toThrow(CliError);
    expect(readArgs([]).command).toBe("help");
  });

  test("a time always comes with its zone, and a job runs one thing", () => {
    expect(scheduleOf({ cron: "0 8 * * *", zone: "Asia/Shanghai" })).toEqual({ kind: "cron", expr: "0 8 * * *", tz: "Asia/Shanghai" });
    expect(scheduleOf({ at: "2026-11-10T09:00", zone: "UTC" })).toEqual({ kind: "at", local: "2026-11-10T09:00", tz: "UTC" });
    expect(scheduleOf({ at: "2026-11-10T09:00-08:00", zone: "UTC" })).toEqual({ kind: "at", at: "2026-11-10T09:00-08:00", tz: "UTC" });
    expect(scheduleOf({})).toBeUndefined();
    for (const bad of [{ cron: "0 8 * * *" }, { at: "2026-11-10T09:00" }, { every: "1h", cron: "0 8 * * *" }, { zone: "UTC" }]) expect(() => scheduleOf(bad as unknown as Record<string, string>)).toThrow(CliError);
    expect(fieldsOf({ prompt: "Sum up", model: "" })).toEqual({ kind: "agent", prompt: "Sum up", model: null });
    expect(() => fieldsOf({ command: "a", url: "b" })).toThrow(CliError);
  });
});

describe("the shelf from the command line, through the bus", () => {
  test("create, read, change, pause, resume, run", async () => {
    expect(await sh("create", "report", "--command", "bun scripts/report.ts\necho done", "--cwd", "/srv/x", "--cron", "30 8 * * 1-5", "--zone", "America/Los_Angeles", "--description", "Daily report"))
      .toContain('created: #1 report | on | Weekdays at 08:30 [cron "30 8 * * 1-5" America/Los_Angeles] | next 2026-11-09T16:30:00.000Z | last never ran');
    expect(asked[0]).toBe("http://space/api/call/task-shelf/ops Bearer tok");
    const shown = await sh("show", "1");
    expect(shown).toContain("command:\nbun scripts/report.ts\necho done\ncwd: /srv/x");
    expect(shown).toMatch(/assistant create/);
    expect(await sh("update", "report", "--timeout", "20m", "--every", "2h")).toContain("changed: #1 report | on | Every 2h");
    expect(await sh("show", "report")).toContain("timeout: 20m");
    expect(await sh("pause", "report")).toContain("paused: #1 report | paused");
    expect(await sh("resume", "#1")).toContain("resumed: #1 report | on");
    expect(await sh("run", "report")).toStartWith("started report");
    expect(await sh("run", "report")).toContain("already running");
  });

  test("runs: a line each, one in full", async () => {
    const task = here.space.tasks.find((t) => t.name === "report")!;
    task.state.runningAt = undefined;
    const output = `first line\n${"x".repeat(400)}\nlast line`;
    here.space.runsOf.set(task.id, [{ id: 7, taskId: task.id, startedAt: NOW - 5000, endedAt: NOW, status: "error", error: "exit 1", output, trigger: "schedule" }]);
    const list = await sh("runs", "report");
    expect(list).toBe(`${task.id}:7 | error | 2026-11-08T12:59:55Z | 5.0 s | schedule | exit 1`);
    expect(await sh("runs", "report", "--run", `${task.id}:7`)).toEndWith(`error: exit 1\noutput:\n${output}`);
    expect(await failure(sh("runs", "report", "--run", "99"))).toContain("no run 99");
    expect(await failure(sh("conversation", "report", "7"))).toBe("this run names no session");
  });

  test("archive keeps the job, restore brings it back", async () => {
    expect(await sh("archive", "report")).toContain("archived");
    expect(await sh("list", "--machine", "home")).toContain("(no jobs)");
    expect(await sh("list", "--machine", "home", "--archived")).toContain("#1 report | archived");
    expect(await failure(sh("pause", "report"))).toContain("restore it first");
    expect(await sh("restore", "report")).toContain("restored: #1 report | on");
  });

  test("another machine's jobs", async () => {
    expect(await sh("machines")).toBe("home (this one)\nbox");
    expect(await sh("create", "ping", "--machine", "box", "--url", "https://x.example/", "--method", "GET", "--every", "1h")).toStartWith("created on box: #1 ping");
    expect(far.space.tasks.map((t) => t.name)).toEqual(["ping"]);
    const all = await sh("list");
    expect(all).toContain("machine home | zone UTC | now 2026-11-08T13:00:00Z\n#1 report");
    expect(all).toContain("machine box | zone UTC | now 2026-11-08T13:00:00Z\n#1 ping");
    expect(await failure(sh("show", "ping"))).toContain("no job ping");
    expect(await sh("show", "ping", "--machine", "box")).toContain("request: GET https://x.example/");
    expect(await failure(sh("list", "--machine", "moon"))).toBe("no machine moon; there is home, box");
  });

  test("what the service refuses comes back as its words", async () => {
    expect(await failure(sh("create", "Bad Name", "--command", "true", "--every", "1h"))).toContain("lowercase letters");
    expect(await failure(sh("create", "x", "--command", "true", "--cron", "0 8 * * *", "--zone", "PST"))).toContain("PST");
    expect(await failure(sh("create", "x", "--command", "true"))).toContain("say when it runs");
    expect(await failure(sh("update", "report"))).toContain("say what to change");
  });

  test("a schedule in words", async () => {
    expect(await sh("preview", "--cron", "0 8 * * *", "--zone", "Asia/Shanghai")).toMatch(/08:00; next: 2026-11-09T00:00:00.000Z/);
  });

  test("the former chat", async () => {
    expect(await sh("chats")).toBe("(none)");
    here.db.query("INSERT INTO chat (session, role, text, actions, confirm, created_at) VALUES (3, 'user', 'delete ping', NULL, NULL, ?), (3, 'assistant', 'Sure?', NULL, ?, ?)").run(NOW, JSON.stringify({ name: "ping", state: "declined" }), NOW);
    expect(await sh("chats")).toBe("3 | 2026-11-08T13:00:00Z | 2 messages | delete ping");
    expect(await sh("chats", "3")).toContain("asked to delete ping: declined");
  });
});

test("SHELF_URL calls a service directly; without a service it says so", async () => {
  expect(await run(["machines"], connect({ SHELF_URL: here.base }))).toContain("home (this one)");
  expect(await failure(run(["list"], connect({})))).toContain("no service to talk to");
});
