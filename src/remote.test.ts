import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db.ts";
import { createServer } from "./index.ts";
import { GZIP_MARK, MAX_UNPACKED, TIMEOUTS, type Transport, callerAllowed, forwarder, machineFinder, ownCaller, readOwn, readRemote, remoteAnswer, remoteCallerAllowed, timeoutOf } from "./remote.ts";
import { fakeSpace } from "./testing.ts";

const NOW = Date.parse("2026-11-08T13:00:00.000Z");

describe("readRemote", () => {
  test("only the page's routes, with their methods", () => {
    expect(readRemote({ method: "get", path: "/api/overview" })).toEqual({ method: "GET", path: "/api/overview" });
    expect(readRemote({ method: "POST", path: "/api/jobs/3/pause", body: {} })).toMatchObject({ method: "POST", path: "/api/jobs/3/pause" });
    expect(readRemote({ method: "GET", path: "/api/rows/t1/runs?limit=10" })?.path).toBe("/api/rows/t1/runs?limit=10");
    expect(readRemote({ method: "DELETE", path: "/api/jobs/3" })).toBeNull();
    expect(readRemote({ method: "POST", path: "/api/remote" })).toBeNull();
    expect(readRemote({ method: "GET", path: "/api/m/x/api/overview" })).toBeNull();
    expect(readRemote({ method: "GET", path: "/healthz" })).toBeNull();
    expect(readRemote({ method: "GET", path: "/api/../healthz" })).toBeNull();
    expect(readRemote("nope")).toBeNull();
  });

  test("this machine's own command line may name another machine, and only its page routes", () => {
    expect(readOwn({ method: "GET", path: "/api/overview" })).toEqual({ method: "GET", path: "/api/overview" });
    expect(readOwn({ method: "GET", path: "/api/machines" })).toEqual({ method: "GET", path: "/api/machines" });
    expect(readOwn({ method: "POST", path: "/api/machines" })).toBeNull();
    expect(readOwn({ method: "POST", path: "/api/m/box/api/jobs/3/pause", body: { a: 1 } })).toEqual({ method: "POST", path: "/api/m/box/api/jobs/3/pause", body: { a: 1 } });
    expect(readOwn({ method: "GET", path: "/api/m/box/healthz" })).toBeNull();
    expect(readOwn({ method: "GET", path: "/api/m/box/api/m/far/api/overview" })).toBeNull();
    expect(readOwn({ method: "GET", path: "/api/m/box/../../healthz" })).toBeNull();
    expect(readOwn({ method: "POST", path: "/api/remote" })).toBeNull();
    const h = (o: Record<string, string>) => new Headers(o);
    expect(ownCaller(h({ "x-space-caller": "task-shelf" }), "task-shelf")).toBe(true);
    expect(ownCaller(h({ "x-space-caller": "hub/task-shelf" }), "task-shelf")).toBe(false);
    expect(ownCaller(h({ "x-space-caller": "task-shelf", "x-space-caller-app": "task-shelf" }), "task-shelf")).toBe(false);
  });

  test("callers: this app here or on another space", () => {
    expect(callerAllowed("seoul/task-shelf", "task-shelf")).toBe(true);
    expect(callerAllowed("task-shelf", "task-shelf")).toBe(true);
    expect(callerAllowed("seoul/hive", "task-shelf")).toBe(false);
    expect(callerAllowed("space", "task-shelf")).toBe(false);
    expect(callerAllowed(null, "task-shelf")).toBe(false);
  });
});

describe("machineFinder", () => {
  test("peers whose ai-space lists this app's ops, asked with the app token", async () => {
    const f = (async (_u: string, init: RequestInit) => (init.headers as Record<string, string>).authorization !== "Bearer t" ? new Response("{}", { status: 401 }) : Response.json({ ok: true, apps: [
      { app: "task-shelf", provides: [{ name: "ops" }] },
      { app: "thinkbook/task-shelf", peer: "thinkbook", provides: [{ name: "ops" }] },
      { app: "task-shelf", peer: "david", provides: [{ name: "ops" }] },
      { app: "old/task-shelf", peer: "old", provides: [] },
      { app: "x/hive", peer: "x", provides: [{ name: "ops" }] },
      { app: "y/x/task-shelf", peer: "y", provides: [{ name: "ops" }] },
    ] })) as unknown as typeof fetch;
    expect(await machineFinder({ apiUrl: "http://s", app: "task-shelf", local: "seoul", token: "t", fetch: f })()).toEqual({ local: "seoul", peers: ["david", "thinkbook"], error: null });
  });

  test("ai-space down: this machine only, with the error", async () => {
    const f = (async () => { throw new Error("refused"); }) as unknown as typeof fetch;
    expect(await machineFinder({ apiUrl: "http://s", app: "task-shelf", local: "seoul", token: "t", fetch: f })()).toMatchObject({ peers: [], error: "refused" });
  });
});

describe("one page over two machines", () => {
  const mk = (machine: string, extra: Partial<Parameters<typeof createServer>[0]> = {}) => createServer({
    db: openDatabase(":memory:"), space: fakeSpace({ now: () => NOW }), port: 0, web: false, app: "task-shelf", machine, machineZone: "UTC",
    dataDir: mkdtempSync(join(tmpdir(), "task-shelf-")), now: () => NOW, log: () => {}, ...extra,
  });
  const peer = mk("david");
  const peerBase = `http://127.0.0.1:${peer.port}`;
  // The bus between them: the hub's call arrives at the peer's /api/remote as `<hub>/task-shelf`.
  const bus = (async (_url: string, init: RequestInit) => fetch(`${peerBase}/api/remote`, { ...init, headers: { ...(init.headers as Record<string, string>), "x-space-caller": "seoul/task-shelf" } })) as unknown as typeof fetch;
  const hub = mk("seoul", {
    machines: async () => ({ local: "seoul", peers: ["david"], error: null }),
    forward: forwarder({ apiUrl: "http://space", app: "task-shelf", token: "t", fetch: bus }),
  });
  const base = `http://127.0.0.1:${hub.port}`;
  afterAll(() => { hub.stop(); peer.stop(); });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  test("the hub lists its machines", async () => {
    expect(await (await fetch(`${base}/api/machines`)).json()).toEqual({ ok: true, local: "seoul", peers: ["david"], error: null });
  });

  test("a job made on the hub's page for the peer lives on the peer", async () => {
    const res = await post("/api/m/david/api/jobs", { name: "ping", kind: "http", method: "GET", url: "https://example.com", schedule: { kind: "every", every: "1h" } });
    expect(res.status).toBe(201);
    const { job } = (await res.json()) as { job: { id: number } };
    const there = (await (await fetch(`${peerBase}/api/overview`)).json()) as { machine: string; rows: { name: string }[] };
    expect(there.rows.map((r) => r.name)).toEqual(["ping"]);
    const here = (await (await fetch(`${base}/api/overview`)).json()) as { rows: unknown[] };
    expect(here.rows).toEqual([]);
    const via = (await (await fetch(`${base}/api/m/david/api/overview`)).json()) as { machine: string; rows: { name: string }[] };
    expect(via.machine).toBe("david");
    expect((await (await post(`/api/m/david/api/jobs/${job.id}/pause`, {})).json()) as object).toMatchObject({ ok: true, job: { enabled: false } });
  });

  test("errors keep their code across machines", async () => {
    const res = await post("/api/m/david/api/jobs/999/run", {});
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, code: "not-found" });
  });

  test("an unknown machine, a cross-site write and a route outside the page are refused", async () => {
    expect((await fetch(`${base}/api/m/nowhere/api/overview`)).status).toBe(404);
    expect((await post("/api/m/david/api/jobs", {}, { origin: "https://evil.example", host: "task-shelf.example" })).status).toBe(403);
    expect((await fetch(`${base}/api/m/david/healthz`)).status).toBe(404);
  });

  test("ops answers only this app", async () => {
    const call = (caller: string) => fetch(`${peerBase}/api/remote`, { method: "POST", headers: { "content-type": "application/json", "x-space-caller": caller }, body: JSON.stringify({ method: "GET", path: "/api/meta" }) });
    expect((await call("seoul/task-shelf")).status).toBe(200);
    expect((await call("seoul/hive")).status).toBe(403);
    expect((await fetch(`${peerBase}/api/remote`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
  });
});

describe("counterparts", () => {
  type Cp = { space: string; name: string; protocol?: number };
  /** ai-space for the finder: its counterparts (or a status, or a failure) and its catalogue. */
  const spaceFetch = (o: { counterparts?: Cp[] | number | Error; apps?: unknown[] | number | Error }) =>
    (async (u: string) => {
      const part = u.endsWith("/api/app/counterparts") ? o.counterparts : o.apps;
      if (part instanceof Error) throw part;
      if (typeof part === "number") return Response.json({ ok: false, error: "x" }, { status: part });
      return Response.json(u.endsWith("/api/app/counterparts") ? { ok: true, counterparts: part ?? [] } : { ok: true, apps: part ?? [] });
    }) as unknown as typeof fetch;
  const busPeer = (peer: string) => ({ app: `${peer}/task-shelf`, peer, provides: [{ name: "ops" }] });
  const find = (f: typeof fetch, now?: () => number) => machineFinder({ apiUrl: "http://s", app: "task-shelf", local: "hub", token: "t", fetch: f, ...(now ? { now } : {}) });

  test("the list merges counterparts and bus peers by name; a name in both is the counterpart", async () => {
    const m = find(spaceFetch({
      counterparts: [{ space: "sp-box", name: "box", protocol: 1 }, { space: "sp-laptop", name: "laptop" }, { space: "sp-new", name: "newer", protocol: 2 }, { space: "sp-hub", name: "hub" }],
      apps: [busPeer("box"), busPeer("old")],
    }));
    expect(await m()).toEqual({ local: "hub", peers: ["box", "laptop", "old"], error: null });
    expect(await m.transport("box")).toEqual({ kind: "counterpart", space: "sp-box" });
    expect(await m.transport("laptop")).toEqual({ kind: "counterpart", space: "sp-laptop" });
    expect(await m.transport("old")).toEqual({ kind: "bus" });
    expect(await m.transport("nowhere")).toEqual({ kind: "bus" });
  });

  test("a Space without counterparts (404) lists the bus peers, with no error", async () => {
    expect(await find(spaceFetch({ counterparts: 404, apps: [busPeer("old")] }))()).toEqual({ local: "hub", peers: ["old"], error: null });
  });

  test("one source failing does not empty the other", async () => {
    expect(await find(spaceFetch({ counterparts: 500, apps: [busPeer("old")] }))()).toEqual({ local: "hub", peers: ["old"], error: "ai-space answered HTTP 500 for counterparts" });
    expect(await find(spaceFetch({ counterparts: [{ space: "sp-l", name: "laptop" }], apps: new Error("connection refused") }))()).toEqual({ local: "hub", peers: ["laptop"], error: "connection refused" });
  });

  test("each source keeps its last good list through an outage; the list is kept for 30 s", async () => {
    let t = 0;
    let fail = false;
    let reads = 0;
    const f = (async (u: string) => {
      reads++;
      if (fail && u.endsWith("/api/app/counterparts")) return new Response("down", { status: 503 });
      return u.endsWith("/api/app/counterparts") ? Response.json({ ok: true, counterparts: [{ space: "sp-l", name: "laptop" }] }) : Response.json({ ok: true, apps: [busPeer("old")] });
    }) as unknown as typeof fetch;
    const m = find(f, () => t);
    expect((await m()).peers).toEqual(["laptop", "old"]);
    fail = true;
    t = 10_000;
    await m();
    expect(reads).toBe(2);
    t = 31_000;
    expect(await m()).toEqual({ local: "hub", peers: ["laptop", "old"], error: null });
    expect(await m.transport("laptop")).toEqual({ kind: "counterpart", space: "sp-l" });
  });

  test("the caller: the platform's X-Space-Caller-App alone decides when present", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    expect(remoteCallerAllowed(h({ "x-space-caller-app": "task-shelf" }), "task-shelf")).toBe(true);
    expect(remoteCallerAllowed(h({ "x-space-caller-app": "hive" }), "task-shelf")).toBe(false);
    // Another app cannot pass by adding a bus header of its own.
    expect(remoteCallerAllowed(h({ "x-space-caller-app": "hive", "x-space-caller": "hub/task-shelf" }), "task-shelf")).toBe(false);
    expect(remoteCallerAllowed(h({ "x-space-caller": "hub/task-shelf" }), "task-shelf")).toBe(true);
    expect(remoteCallerAllowed(h({}), "task-shelf")).toBe(false);
  });

  test("waits: a counterpart read 30 s, a bus read 20 s, writes as long as before", () => {
    expect(timeoutOf({ method: "GET" }, TIMEOUTS, "counterpart")).toBe(30_000);
    expect(timeoutOf({ method: "GET" }, TIMEOUTS, "bus")).toBe(20_000);
    expect(timeoutOf({ method: "POST" }, TIMEOUTS, "counterpart")).toBe(170_000);
    expect(timeoutOf({ method: "PATCH" }, TIMEOUTS, "bus")).toBe(170_000);
    expect(TIMEOUTS.counterpartRead).toBeGreaterThan(TIMEOUTS.read);
  });

  test("waits: a silent counterpart read gives up after its own wait, a bus read after the shorter one", async () => {
    const silent = (async (u: string, init: RequestInit) => {
      if (u.endsWith("/api/service-tokens")) return Response.json({ ok: true, url: "https://peer.example", token: "tok", expiresAt: new Date(Date.now() + 600_000).toISOString() });
      return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as unknown as typeof fetch;
    const via = (kind: Transport["kind"]) => forwarder({ apiUrl: "http://space", app: "task-shelf", token: "t", fetch: silent, timeouts: { read: 20, counterpartRead: 60 }, transport: () => (kind === "bus" ? { kind } : { kind, space: "sp" }) });
    const cp = await via("counterpart")("laptop", { method: "GET", path: "/api/overview" });
    expect(cp.status).toBe(504);
    expect(((await cp.json()) as { error: string }).error).toBe("laptop: did not answer in 60 ms");
    const b = await via("bus")("old", { method: "GET", path: "/api/overview" });
    expect(b.status).toBe(504);
    expect(((await b.json()) as { error: string }).error).toBe("old: did not answer in 20 ms");
  });

  test("packing: a large text answer goes gzipped with the marker; a small one, a picture or an unasked one plain", () => {
    const big = new TextEncoder().encode(JSON.stringify({ ok: true, rows: "x".repeat(4000) })).buffer as ArrayBuffer;
    const packed = remoteAnswer({ gzip: true }, 200, "application/json; charset=utf-8", big);
    expect(packed.headers.get(GZIP_MARK)).toBe("1");
    expect(packed.headers.get("content-encoding")).toBeNull();
    expect(remoteAnswer({ gzip: true }, 200, "application/json", new TextEncoder().encode('{"ok":true}').buffer as ArrayBuffer).headers.get(GZIP_MARK)).toBeNull();
    expect(remoteAnswer({ gzip: true }, 200, "image/png", new Uint8Array(4000).buffer).headers.get(GZIP_MARK)).toBeNull();
    expect(remoteAnswer({}, 200, "application/json", big).headers.get(GZIP_MARK)).toBeNull();
    expect(readRemote({ method: "GET", path: "/api/overview", gzip: true })).toEqual({ method: "GET", path: "/api/overview", gzip: true });
    expect(readRemote({ method: "GET", path: "/api/overview", gzip: false })).toEqual({ method: "GET", path: "/api/overview" });
    expect(readRemote({ method: "GET", path: "/api/overview", gzip: "yes" })).toBeNull();
  });

  test("the bus is never asked for a packed answer", async () => {
    const sent: Record<string, unknown>[] = [];
    const f = (async (_u: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ ok: true }); }) as unknown as typeof fetch;
    await forwarder({ apiUrl: "http://space", app: "task-shelf", token: "t", fetch: f, transport: () => ({ kind: "bus" }) })("old", { method: "GET", path: "/api/meta", gzip: true });
    expect(sent).toEqual([{ method: "GET", path: "/api/meta" }]);
  });

  /** A counterpart that answers with `answer` once the token is good. */
  const counterpartFetch = (answer: () => Response) =>
    (async (u: string) => {
      if (u.endsWith("/api/service-tokens")) return Response.json({ ok: true, url: "https://peer.example/", token: "tok", expiresAt: new Date(Date.now() + 600_000).toISOString() });
      return answer();
    }) as unknown as typeof fetch;
  const cpForward = (f: typeof fetch) => forwarder({ apiUrl: "http://space", app: "task-shelf", token: "t", fetch: f, transport: () => ({ kind: "counterpart", space: "sp" }) });

  test("an older receiver answers plain, and that comes back as is", async () => {
    const res = await cpForward(counterpartFetch(() => Response.json({ ok: true, machine: "laptop" })))("laptop", { method: "GET", path: "/api/meta" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, machine: "laptop" });
  });

  test("a packed answer that does not unpack, or unpacks past the cap, is 502", async () => {
    const garbage = await cpForward(counterpartFetch(() => new Response("not gzip at all", { headers: { [GZIP_MARK]: "1", "content-type": "application/json" } })))("laptop", { method: "GET", path: "/api/overview" });
    expect(garbage.status).toBe(502);
    expect(await garbage.json()).toMatchObject({ ok: false, code: "peer-unreachable" });
    const bomb = Bun.gzipSync(new Uint8Array(MAX_UNPACKED + 1024));
    const big = await cpForward(counterpartFetch(() => new Response(bomb, { headers: { [GZIP_MARK]: "1", "content-type": "application/json" } })))("laptop", { method: "GET", path: "/api/overview" });
    expect(big.status).toBe(502);
    expect(((await big.json()) as { error: string }).error).toContain("larger than 64 MB");
  });

  test("the platform's own refusals are 502, never a 404 the page would read as no such machine", async () => {
    const lost = await cpForward(counterpartFetch(() => Response.json({ ok: false, error: "no route" }, { status: 404 })))("laptop", { method: "GET", path: "/api/overview" });
    expect(lost.status).toBe(502);
    expect(await lost.json()).toMatchObject({ ok: false, code: "peer-unreachable", error: "laptop: no route" });
    // The app's own 404 (it carries a code) passes through.
    const own = await cpForward(counterpartFetch(() => Response.json({ ok: false, code: "not-found", error: "no such job" }, { status: 404 })))("laptop", { method: "GET", path: "/api/jobs/9" });
    expect(own.status).toBe(404);
    expect(await own.json()).toMatchObject({ code: "not-found" });
  });
});

describe("one page over two machines, over a service token", () => {
  const mk = (machine: string, extra: Partial<Parameters<typeof createServer>[0]> = {}) => createServer({
    db: openDatabase(":memory:"), space: fakeSpace({ now: () => NOW }), port: 0, web: false, app: "task-shelf", machine, machineZone: "UTC",
    dataDir: mkdtempSync(join(tmpdir(), "task-shelf-")), now: () => NOW, log: () => {}, ...extra,
  });
  const peer = mk("laptop");
  const peerBase = `http://127.0.0.1:${peer.port}`;
  const platform = { tokens: 0, issued: [] as string[], valid: new Set<string>(), refuse: false, envelopes: [] as Record<string, unknown>[], marks: [] as (string | null)[] };
  // The platform between them: tokens from the hub's Space, the call into the peer with the caller named.
  const f = (async (u: string, init: RequestInit) => {
    if (u === "http://space/api/service-tokens") {
      if (platform.refuse) return Response.json({ ok: false, error: "connection has no same-app access" }, { status: 403 });
      const token = `tok-${++platform.tokens}`;
      platform.issued.push(token);
      platform.valid.add(token);
      return Response.json({ ok: true, url: "https://peer.example", token, expiresAt: new Date(Date.now() + 600_000).toISOString() });
    }
    if (u === "https://peer.example/api/remote") {
      const token = (init.headers as Record<string, string>)["x-space-service"]!;
      if (!platform.valid.has(token)) return Response.json({ ok: false, error: "token expired" }, { status: 401 });
      platform.envelopes.push(JSON.parse(String(init.body)));
      const res = await fetch(`${peerBase}/api/remote`, { ...init, headers: { "content-type": "application/json", "x-space-caller-app": "task-shelf", "x-space-caller-space": "sp-hub", "x-space-caller-name": "hub" } });
      platform.marks.push(res.headers.get(GZIP_MARK));
      return res;
    }
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;
  const hub = mk("hub", {
    machines: async () => ({ local: "hub", peers: ["laptop"], error: null }),
    forward: forwarder({ apiUrl: "http://space", app: "task-shelf", token: "t", fetch: f, transport: () => ({ kind: "counterpart", space: "sp-laptop" }) }),
  });
  const base = `http://127.0.0.1:${hub.port}`;
  afterAll(() => { hub.stop(); peer.stop(); });
  const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  test("a job made on the hub's page for the counterpart lives there; the token is kept", async () => {
    for (const n of [1, 2, 3, 4]) {
      const res = await post("/api/m/laptop/api/jobs", { name: `ping-${n}`, description: "a ping that checks the site answers, with a long enough description to fill the list".repeat(2), kind: "http", method: "GET", url: "https://example.com", schedule: { kind: "every", every: "1h" } });
      expect(res.status).toBe(201);
    }
    const there = (await (await fetch(`${peerBase}/api/overview`)).json()) as { rows: unknown[] };
    expect(there.rows.length).toBe(4);
    expect(platform.tokens).toBe(1);
    expect(platform.envelopes.every((e) => e.gzip === true)).toBe(true);
  });

  test("a large answer comes back packed and the page gets it plain; a small one goes plain", async () => {
    platform.marks.length = 0;
    const res = await fetch(`${base}/api/m/laptop/api/overview`);
    expect(res.status).toBe(200);
    expect(res.headers.get(GZIP_MARK)).toBeNull();
    const d = (await res.json()) as { machine: string; rows: { name: string }[] };
    expect(d.machine).toBe("laptop");
    expect(d.rows.map((r) => r.name).sort()).toEqual(["ping-1", "ping-2", "ping-3", "ping-4"]);
    expect(platform.marks).toEqual(["1"]);
    expect(await (await fetch(`${base}/api/m/laptop/api/meta`)).json()).toMatchObject({ ok: true, machine: "laptop" });
    expect(platform.marks).toEqual(["1", null]);
  });

  test("an expired token is renewed once on 401", async () => {
    platform.valid.clear();
    const before = platform.tokens;
    expect((await fetch(`${base}/api/m/laptop/api/meta`)).status).toBe(200);
    expect(platform.tokens).toBe(before + 1);
  });

  test("a token the platform will not give, or one it keeps refusing, is 502", async () => {
    platform.valid.clear();
    platform.refuse = true;
    const res = await fetch(`${base}/api/m/laptop/api/meta`);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, code: "peer-unreachable", error: "laptop: no service token (connection has no same-app access)" });
    platform.refuse = false;
    // Every token issued is refused at the door: one retry, then 502.
    const always = forwarder({ apiUrl: "http://space", app: "task-shelf", token: "t", transport: () => ({ kind: "counterpart", space: "sp" }), fetch: (async (u: string) => u.endsWith("/api/service-tokens")
      ? Response.json({ ok: true, url: "https://peer.example", token: "x", expiresAt: new Date(Date.now() + 600_000).toISOString() })
      : Response.json({ ok: false, error: "token revoked" }, { status: 401 })) as unknown as typeof fetch });
    const r = await always("laptop", { method: "GET", path: "/api/meta" });
    expect(r.status).toBe(502);
  });

  test("the receiver refuses another app named by the platform", async () => {
    const call = (h: Record<string, string>) => fetch(`${peerBase}/api/remote`, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ method: "GET", path: "/api/meta" }) });
    expect((await call({ "x-space-caller-app": "task-shelf" })).status).toBe(200);
    expect((await call({ "x-space-caller-app": "hive", "x-space-caller": "hub/task-shelf" })).status).toBe(403);
  });
});
