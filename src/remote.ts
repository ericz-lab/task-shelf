/**
 * One page over several machines. Every instance answers `POST /api/remote`: a request for one of
 * its own page routes, sent by the same app on another machine. The instance whose ai-space knows
 * other machines running this app lists them (`GET /api/machines`) and forwards the page's requests
 * for them (`/api/m/<name>/<route>`) over one of two transports:
 *
 * - `counterpart` (a package install, spec 2): the Space lists the same app on the machines of its
 *   connections (`GET /api/app/counterparts`) and hands out a short-lived service token for one of
 *   them (`POST /api/service-tokens`); the request goes to `${url}/api/remote` with `X-Space-Service`.
 * - `bus` (a git deployment, spec 1): the peer's catalogue lists the capability `ops`, and the request
 *   goes as `POST /api/call/<peer>/<app>/ops`.
 *
 * Both carry the same JSON envelope. Each machine's jobs stay on that machine and run there; the
 * write is made by that machine's instance with that machine's credential.
 */

import { gunzipSync } from "node:zlib";

export const CAPABILITY = "ops";

type Method = "GET" | "POST" | "PATCH";

/** The page routes a remote request may reach: the page's own, nothing else. */
const ROUTES: [Method[], RegExp][] = [
  [["GET"], /^\/api\/meta$/],
  [["GET"], /^\/api\/overview$/],
  [["GET"], /^\/api\/rows\/[^/]+\/(runs|transcript)$/],
  [["GET", "POST"], /^\/api\/jobs$/],
  [["GET", "PATCH"], /^\/api\/jobs\/\d+$/],
  [["POST"], /^\/api\/jobs\/\d+\/(pause|resume|run|archive|restore)$/],
  [["POST"], /^\/api\/reconcile$/],
  [["POST"], /^\/api\/schedule\/preview$/],
  [["GET"], /^\/api\/chats(\/\d+)?$/],
];

/**
 * One request for another machine. `gzip`: the caller unpacks a gzipped answer, so a large text
 * answer may come back packed (`remoteAnswer`); the hub sets it on the counterpart path only.
 */
export interface RemoteRequest { method: Method; path: string; body?: unknown; gzip?: boolean }

/** The request in a call's body, or null when it names no allowed route. `path` keeps its query. */
export function readRemote(v: unknown): RemoteRequest | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const method = typeof o.method === "string" ? o.method.toUpperCase() : "";
  const path = typeof o.path === "string" ? o.path : "";
  if (!path.startsWith("/api/") || path.includes("..") || path.includes("\\")) return null;
  let pathname: string;
  try { pathname = new URL(path, "http://x").pathname; } catch { return null; }
  if (!ROUTES.some(([methods, re]) => (methods as string[]).includes(method) && re.test(pathname))) return null;
  if (o.gzip !== undefined && typeof o.gzip !== "boolean") return null;
  return { method: method as Method, path, ...(o.body !== undefined ? { body: o.body } : {}), ...(o.gzip ? { gzip: true } : {}) };
}

/**
 * The same for a call this machine's own app made (`ownCaller`): its command line (src/cli.ts) comes in
 * through the bus, which wakes a sleeping package, and may also ask which machines there are and for a
 * page route of one of them. Another machine may not: a request goes one hop.
 */
export function readOwn(v: unknown): RemoteRequest | null {
  const r = readRemote(v);
  if (r || !v || typeof v !== "object") return r;
  const { path, ...rest } = v as { path?: unknown };
  if (typeof path !== "string") return null;
  if (path === "/api/machines") return (rest as { method?: unknown }).method === "GET" ? { method: "GET", path } : null;
  const m = /^\/api\/m\/[^/]+(\/api\/.*)$/.exec(path);
  const there = m && readRemote({ ...rest, path: m[1] });
  return there ? { ...there, path } : null;
}

/** Only this app calls `ops`: here (`task-shelf`) or on a hub (`<hub>/task-shelf`). */
export function callerAllowed(caller: string | null, app: string): boolean {
  return Boolean(caller) && (caller === app || caller!.endsWith(`/${app}`));
}

/**
 * Whether a request to `/api/remote` comes from this app on another machine. Both ways in are set by
 * ai-space and by nothing else (the service listens on loopback only):
 *
 * - A counterpart call carries `X-Space-Caller-App`: the platform drops every incoming
 *   `X-Space-Caller-*` header and sets it to the calling app's name. When it is present it alone
 *   decides, so another app cannot pass by adding a bus header of its own.
 * - A bus call carries `x-space-caller` (`task-shelf` or `<hub>/task-shelf`), written by the bus.
 */
export function remoteCallerAllowed(headers: Headers, app: string): boolean {
  const viaCounterpart = headers.get("x-space-caller-app");
  if (viaCounterpart !== null) return viaCounterpart.trim() === app;
  return callerAllowed(headers.get("x-space-caller"), app);
}

/** Whether the caller is this app on this very machine: the bus names a hub's call `<hub>/task-shelf`, a counterpart's comes with its own header. */
export const ownCaller = (headers: Headers, app: string): boolean => headers.get("x-space-caller-app") === null && headers.get("x-space-caller") === app;

// ---------------------------------------------------------------- packed answers

/**
 * A packed answer on the counterpart path. The marker header, not `Content-Encoding`: the platform
 * hops between the machines may or may not decode that, and the bytes must arrive as they were sent.
 */
export const GZIP_MARK = "x-task-shelf-gzip";
/** Below this an answer goes plain: packing would gain nothing. */
export const REMOTE_GZIP_MIN = 1024;
/** What a packed answer may unpack to; past it the answer is refused (a decompression bomb). */
export const MAX_UNPACKED = 64 * 1024 * 1024;

/** Text worth packing: JSON, text/*, XML, JavaScript. Not pictures or other already packed types. */
const compressible = (type: string | null): boolean =>
  Boolean(type) && /^(text\/|application\/(json|([\w.-]+\+)(json|xml)|xml|javascript)\b)/i.test(type!.trim());

/**
 * `/api/remote`'s answer: the route's status, content type and bytes. When the request asks for it
 * (`gzip`) and the answer is text above about 1 KB, the bytes go gzipped with `x-task-shelf-gzip: 1`.
 */
export function remoteAnswer(req: Pick<RemoteRequest, "gzip">, status: number, type: string | null, bytes: ArrayBuffer): Response {
  const headers = new Headers({ "cache-control": "no-store", "content-type": type ?? "application/json; charset=utf-8" });
  if (req.gzip && bytes.byteLength > REMOTE_GZIP_MIN && compressible(type)) {
    headers.set(GZIP_MARK, "1");
    return new Response(Bun.gzipSync(new Uint8Array(bytes)), { status, headers });
  }
  return new Response(bytes, { status, headers });
}

/** A packed answer's bytes unpacked, at most `MAX_UNPACKED` of them (node:zlib's cap stops inflating there). */
export function unpack(bytes: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
  const out = gunzipSync(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), { maxOutputLength: MAX_UNPACKED });
  return new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, out.byteLength);
}

// ---------------------------------------------------------------- the machine list

export interface Machines {
  /** This machine's SPACE_NAME. */
  local: string;
  /** The other machines running this app, by the name this space calls them (counterparts and bus peers). */
  peers: string[];
  error: string | null;
}

/** How a request reaches a machine: a counterpart (its Space id, for a service token) or the bus. */
export type Transport = { kind: "counterpart"; space: string } | { kind: "bus" };

/** The counterpart protocol this app speaks (`counterparts.protocol` in space.release.yaml). */
export const PROTOCOL = 1;

/** A peer's app appears as `<peer>/<app>` with `peer` set. */
type CapabilityList = { apps?: { app?: string; peer?: string; provides?: unknown }[] };

/** `GET /api/app/counterparts`: this app on the machines of this Space's connections. */
type CounterpartList = { counterparts?: { space?: unknown; name?: unknown; protocol?: unknown }[] };

const provides = (p: unknown, name: string): boolean =>
  Array.isArray(p) ? p.some((x) => (typeof x === "string" ? x : (x as { name?: string })?.name) === name) : Boolean(p && typeof p === "object" && name in (p as object));

type Found = { name: string; transport: Transport }[];

/**
 * The machines running this app, read with the app token from two sources and merged by name:
 * ai-space's counterparts (package installs) and its capability catalogue (git deployments that
 * provide `ops`). A name in both is the counterpart. Each source keeps its last good list through an
 * outage, so one failing does not empty the other. Kept for 30 s. `transport(name)` says how a listed
 * machine is reached.
 */
export function machineFinder(o: { apiUrl: string; app: string; local: string; token: string; fetch?: typeof fetch; now?: () => number }) {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const headers: Record<string, string> = o.token ? { authorization: `Bearer ${o.token}` } : {};
  let cache: { at: number; value: Machines; transports: Map<string, Transport> } | null = null;
  const kept: { counterparts?: Found; bus?: Found } = {};

  const counterparts = async (): Promise<Found> => {
    const res = await f(`${o.apiUrl}/api/app/counterparts`, { headers, signal: AbortSignal.timeout(8_000) });
    // A Space without counterparts does not know the route.
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`ai-space answered HTTP ${res.status} for counterparts`);
    const d = (await res.json()) as CounterpartList;
    const out: Found = [];
    for (const c of d.counterparts ?? []) {
      if (typeof c.name !== "string" || !c.name || typeof c.space !== "string" || !c.space || c.name === o.local) continue;
      if (typeof c.protocol === "number" && c.protocol !== PROTOCOL) continue;
      out.push({ name: c.name, transport: { kind: "counterpart", space: c.space } });
    }
    return out;
  };

  const bus = async (): Promise<Found> => {
    const res = await f(`${o.apiUrl}/api/capabilities`, { headers, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`ai-space answered HTTP ${res.status}`);
    const d = (await res.json()) as CapabilityList;
    return (d.apps ?? [])
      .filter((a) => a.peer && (a.app === o.app || a.app === `${a.peer}/${o.app}`) && provides(a.provides, CAPABILITY))
      .map((a) => ({ name: a.peer!, transport: { kind: "bus" } as Transport }));
  };

  const find = async (): Promise<Machines> => {
    if (cache && now() - cache.at < 30_000) return cache.value;
    const errors: string[] = [];
    const settle = async (which: "counterparts" | "bus", get: () => Promise<Found>): Promise<Found> => {
      try { return (kept[which] = await get()); }
      catch (e) {
        // Keep the last good list through a short outage; the local machine always works.
        if (kept[which]) return kept[which]!;
        errors.push((e as Error).message);
        return [];
      }
    };
    const [fromCounterparts, fromBus] = await Promise.all([settle("counterparts", counterparts), settle("bus", bus)]);
    const byName = new Map<string, Transport>();
    for (const m of fromBus) byName.set(m.name, m.transport);
    for (const m of fromCounterparts) byName.set(m.name, m.transport);
    const value: Machines = { local: o.local, peers: [...byName.keys()].sort(), error: errors.length ? [...new Set(errors)].join("; ") : null };
    cache = { at: now(), value, transports: byName };
    return value;
  };
  /** How `name` is reached: as last listed (a name not listed goes by the bus, as before). */
  const transport = async (name: string): Promise<Transport> => {
    await find();
    return cache?.transports.get(name) ?? { kind: "bus" };
  };
  return Object.assign(find, { transport });
}

// ---------------------------------------------------------------- forwarding

/**
 * How long a forwarded request waits for the machine. A machine that went to sleep can leave its
 * tunnel accepting connections that never answer, so a read gives up sooner (past the 15 s the
 * machine itself waits for its ai-space); a counterpart's read gets 30 s, its connection channel may
 * be slow. A write keeps the long wait it needs.
 */
export interface Timeouts { read: number; write: number; counterpartRead: number }
export const TIMEOUTS: Timeouts = { read: 20_000, write: 170_000, counterpartRead: 30_000 };

export function timeoutOf(req: Pick<RemoteRequest, "method">, t: Timeouts = TIMEOUTS, via: Transport["kind"] = "bus"): number {
  if (req.method !== "GET") return t.write;
  return via === "counterpart" ? t.counterpartRead : t.read;
}

/** A service token for one counterpart: where to send, what to send, until when (ms). */
type ServiceToken = { url: string; token: string; until: number };

/** A token is used until this long before its `expiresAt`, so it does not run out on the way. */
const TOKEN_MARGIN_MS = 60_000;

export type Forward = (peer: string, req: RemoteRequest) => Promise<Response>;

const unreachable = (peer: string, error: string, status = 502) =>
  Response.json({ ok: false, code: "peer-unreachable", error: `${peer}: ${error}` }, { status, headers: { "cache-control": "no-store" } });

const waited = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/**
 * Forward one page request to another machine's instance: to a counterpart with a service token, or
 * through ai-space's bus. An answer from the instance is JSON with `ok` and comes back as is;
 * anything else came from the platform on the way and becomes `peer-unreachable` (always 502 on the
 * counterpart path, so the page never reads a platform 404 as "no such machine"); 504 when the
 * machine is silent past its wait.
 */
export function forwarder(o: {
  apiUrl: string; app: string; token: string; fetch?: typeof fetch; timeouts?: Partial<Timeouts>;
  /** How a machine is reached (machineFinder's `transport`); without it every machine goes by the bus. */
  transport?: (peer: string) => Promise<Transport> | Transport;
  now?: () => number;
}): Forward {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const t = { ...TIMEOUTS, ...o.timeouts };
  const tokens = new Map<string, ServiceToken>();
  const asking = new Map<string, Promise<ServiceToken>>();

  /** A service token for `space`, kept until shortly before it expires; `fresh` drops the kept one. */
  const tokenFor = (space: string, fresh = false): Promise<ServiceToken> => {
    if (fresh) tokens.delete(space);
    const have = tokens.get(space);
    if (have && now() < have.until) return Promise.resolve(have);
    const inFlight = asking.get(space);
    if (inFlight) return inFlight;
    const p = (async () => {
      const res = await f(`${o.apiUrl}/api/service-tokens`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
        body: JSON.stringify({ space }),
        // Its own wait: requests that share one token request must not share one request's wait.
        signal: AbortSignal.timeout(10_000),
      });
      const d = (await res.json().catch(() => ({}))) as { ok?: boolean; url?: unknown; token?: unknown; expiresAt?: unknown; error?: unknown };
      if (!res.ok || d.ok === false || typeof d.url !== "string" || !d.url || typeof d.token !== "string" || !d.token) {
        throw new Error(`no service token (${typeof d.error === "string" ? d.error : `HTTP ${res.status}`})`);
      }
      const expires = typeof d.expiresAt === "string" ? Date.parse(d.expiresAt) : NaN;
      // Without a readable expiry the token is used for a minute; a 401 replaces it sooner anyway.
      const until = Number.isFinite(expires) ? expires - TOKEN_MARGIN_MS : now() + 60_000;
      const st = { url: d.url.replace(/\/+$/, ""), token: d.token, until };
      tokens.set(space, st);
      return st;
    })().finally(() => asking.delete(space));
    asking.set(space, p);
    return p;
  };

  const viaBus = async (peer: string, req: RemoteRequest, signal: AbortSignal): Promise<[Response, ArrayBuffer]> => {
    // The bus answers plain: a capability's answer passes through as it is.
    const { gzip: _, ...plain } = req;
    const res = await f(`${o.apiUrl}/api/call/${encodeURIComponent(peer)}/${encodeURIComponent(o.app)}/${CAPABILITY}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
      body: JSON.stringify(plain),
      signal,
    });
    return [res, await res.arrayBuffer()];
  };

  const viaCounterpart = async (space: string, req: RemoteRequest, signal: AbortSignal): Promise<[Response, ArrayBuffer]> => {
    const send = async (st: ServiceToken): Promise<[Response, ArrayBuffer]> => {
      const res = await f(`${st.url}/api/remote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-space-service": st.token },
        // The answer may come back gzipped (`remoteAnswer`); an older machine ignores the ask.
        body: JSON.stringify({ ...req, gzip: true }),
        signal,
      });
      return [res, await res.arrayBuffer()];
    };
    const first = await send(await tokenFor(space));
    // 401: the token expired or was revoked (this app's own routes never answer 401). Once more with a new one.
    if (first[0].status !== 401) return first;
    return send(await tokenFor(space, true));
  };

  return async (peer, req) => {
    let way: Transport;
    try { way = o.transport ? await o.transport(peer) : { kind: "bus" }; } catch (e) { return unreachable(peer, (e as Error).message); }
    const ms = timeoutOf(req, t, way.kind);
    // One wait for the call and the answer's body (a retry after a 401 included); a service token has its own.
    const signal = AbortSignal.timeout(ms);
    let res: Response;
    let bytes: ArrayBuffer | Uint8Array<ArrayBuffer>;
    try {
      [res, bytes] = way.kind === "counterpart" ? await viaCounterpart(way.space, req, signal) : await viaBus(peer, req, signal);
    } catch (e) {
      const name = (e as Error).name;
      if (name === "TimeoutError" || name === "AbortError") return unreachable(peer, `did not answer in ${waited(ms)}`, 504);
      return unreachable(peer, (e as Error).message);
    }
    // A packed answer (counterpart path, `remoteAnswer`); without the marker it is plain, as from an older machine.
    if (res.headers.get(GZIP_MARK) === "1") {
      try { bytes = unpack(bytes); }
      catch (e) {
        const big = (e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE";
        return unreachable(peer, big ? `sent an answer larger than ${MAX_UNPACKED / 1024 / 1024} MB unpacked` : `sent a packed answer that does not unpack (${(e as Error).message})`);
      }
    }
    const text = new TextDecoder().decode(bytes);
    // An answer from the machine's instance is JSON with `ok`; anything else came from the platform on the way.
    // On the counterpart path the platform's own refusals are `{ ok: false, error }` too: this app's
    // failures always carry a `code`, and a 401 after the retry is the platform refusing the token.
    let parsed: { ok?: unknown; code?: unknown; error?: unknown } | null = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    const counterpart = way.kind === "counterpart";
    const fromApp = parsed && typeof parsed === "object" && "ok" in parsed && (!counterpart || (res.status !== 401 && (parsed.ok === true || typeof parsed.code === "string")));
    if (fromApp) {
      return new Response(text, { status: res.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    const error = parsed && typeof parsed.error === "string" ? parsed.error : text.slice(0, 300) || `HTTP ${res.status}`;
    return unreachable(peer, error, counterpart || res.ok ? 502 : res.status);
  };
}
