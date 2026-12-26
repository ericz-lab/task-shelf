/**
 * The command line of the shelf, for the app's agent (agents/keeper.md) and for a person in a shell:
 *
 *   bun src/cli.ts <command> [...]        (`help` lists them)
 *
 * It has no data of its own: every command is one of the service's page routes. In an agent's turn the
 * request goes through ai-space's bus (this app calling its own `ops` with SPACE_APP_TOKEN), which starts
 * a sleeping package and keeps the operator credential in the service. `SHELF_URL` names a service to
 * call directly instead: a local run, the tests.
 */
import { durationText, runDuration, scheduleText } from "./describe.ts";

export const HELP = `task-shelf: the jobs kept here. <ref> is a job's name or number.

  list [--archived | --all]              the jobs with schedule, next run, last result; every machine's
  show <ref>                             one job in full: what it runs, schedule, state, change log
  runs <ref> [--limit n]                 its recent runs, newest first (10; at most 50)
  runs <ref> --run <id>                  one run's whole output
  conversation <ref> <run id>            what the AI did in a run that names its session
  preview <schedule>                     a schedule in words and its next runs; changes nothing
  create <name> <what> <schedule> [--description t] [--timeout 10m] [--paused]
  update <ref> [--name n] [<what>] [<schedule>] [--description t] [--timeout 10m]
  pause <ref> | resume <ref> | run <ref> run: once, now
  archive <ref>                          delete: off the schedule, kept, can be restored
  restore <ref>
  machines                               the machines whose jobs can be read and changed
  chats [<number>]                       conversations of the page's former chat, read only

  <what>      --command <shell line> [--cwd /dir]
              --url <url> [--method POST] [--body text]
              --prompt <text> [--model runtime/tier]
  <schedule>  --cron "30 8 * * 1-5" --zone America/Los_Angeles
              --every 30m
              --at 2026-11-10T09:00 --zone Asia/Shanghai

  --machine <name>  on another machine (list: only that one)`;

export class CliError extends Error {}

/** One of the service's page routes; throws a CliError with its error. */
export type Call = <T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown) => Promise<T>;

export function connect(env: Record<string, string | undefined>, f: typeof fetch = fetch): Call {
  const direct = (env.SHELF_URL ?? "").replace(/\/$/, "");
  const api = (env.SPACE_API_URL ?? "").replace(/\/$/, "");
  const app = env.SPACE_APP || "task-shelf";
  return async <T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> => {
    if (!direct && !(api && env.SPACE_APP_TOKEN)) throw new CliError("no service to talk to: run it from ai-space (SPACE_API_URL, SPACE_APP_TOKEN), or set SHELF_URL");
    let res: Response;
    try {
      res = direct
        ? await f(`${direct}${path}`, { method, headers: method === "GET" ? {} : { "content-type": "application/json" }, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }), signal: AbortSignal.timeout(180_000) })
        : await f(`${api}/api/call/${encodeURIComponent(app)}/ops`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.SPACE_APP_TOKEN}` }, body: JSON.stringify({ method, path, ...(method === "GET" ? {} : { body: body ?? {} }) }), signal: AbortSignal.timeout(180_000) });
    } catch (e) { throw new CliError(`Task Shelf cannot be reached: ${(e as Error).message}`); }
    const out = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: unknown };
    if (!res.ok || out.ok === false) throw new CliError(typeof out.error === "string" ? out.error : `HTTP ${res.status}`);
    return out as T;
  };
}

// ---------------------------------------------------------------- arguments

const FLAGS = new Set(["archived", "all", "paused"]);
const WHAT = ["command", "cwd", "url", "method", "body", "prompt", "model"];
const WHEN = ["cron", "every", "at", "zone"];
/** The options a command takes; any other is an error, never ignored. */
const COMMANDS: Record<string, { args: [number, number]; options?: string[] }> = {
  list: { args: [0, 0], options: ["archived", "all"] },
  show: { args: [1, 1] },
  runs: { args: [1, 1], options: ["limit", "run"] },
  conversation: { args: [2, 2] },
  preview: { args: [0, 0], options: WHEN },
  create: { args: [1, 1], options: [...WHAT, ...WHEN, "description", "timeout", "paused"] },
  update: { args: [1, 1], options: [...WHAT, ...WHEN, "name", "description", "timeout"] },
  pause: { args: [1, 1] }, resume: { args: [1, 1] }, run: { args: [1, 1] }, archive: { args: [1, 1] }, restore: { args: [1, 1] },
  machines: { args: [0, 0] },
  chats: { args: [0, 1] },
};

export interface Args { command: string; args: string[]; o: Record<string, string> }

/** `--key value`, `--key=value`, and flags without a value. */
export function readArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv;
  if (["help", "--help", "-h"].includes(command)) return { command: "help", args: [], o: {} };
  const spec = COMMANDS[command];
  if (!spec) throw new CliError(`no command ${command}; see: bun src/cli.ts help`);
  const allowed = new Set([...(spec.options ?? []), "machine"]);
  const args: string[] = [];
  const o: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) { args.push(a); continue; }
    const eq = a.indexOf("=");
    const key = a.slice(2, eq < 0 ? undefined : eq);
    if (!allowed.has(key)) throw new CliError(`${command} takes no --${key}`);
    if (FLAGS.has(key)) { if (eq >= 0) throw new CliError(`--${key} takes no value`); o[key] = "1"; continue; }
    const value = eq < 0 ? rest[++i] : a.slice(eq + 1);
    if (value === undefined) throw new CliError(`--${key} needs a value`);
    o[key] = value;
  }
  if (args.length < spec.args[0] || args.length > spec.args[1]) throw new CliError(`wrong number of arguments for ${command}; quote a text with spaces. See: bun src/cli.ts help`);
  return { command, args, o };
}

/** The schedule the options name, or undefined when they name none. A cron or a local time must come with its zone. */
export function scheduleOf(o: Record<string, string>): Record<string, unknown> | undefined {
  const kinds = ["cron", "every", "at"].filter((k) => o[k] !== undefined);
  if (kinds.length > 1) throw new CliError("give one schedule: --cron, --every or --at");
  if (!kinds.length) { if (o.zone !== undefined) throw new CliError("--zone goes with --cron or --at: give the whole schedule"); return undefined; }
  if (o.every !== undefined) { if (o.zone !== undefined) throw new CliError("--every takes no --zone"); return { kind: "every", every: o.every }; }
  if (!o.zone) throw new CliError("give the zone the time is meant in, e.g. --zone America/Los_Angeles");
  if (o.cron !== undefined) return { kind: "cron", expr: o.cron, tz: o.zone };
  return /(Z|[+-]\d\d:?\d\d)$/i.test(o.at!) ? { kind: "at", at: o.at, tz: o.zone } : { kind: "at", local: o.at, tz: o.zone };
}

/** The job fields the options name, as the service's create and update take them. */
export function fieldsOf(o: Record<string, string>): Record<string, unknown> {
  const kinds = (["command", "url", "prompt"] as const).filter((k) => o[k] !== undefined);
  if (kinds.length > 1) throw new CliError("a job runs one thing: --command, --url or --prompt");
  const out: Record<string, unknown> = {};
  if (kinds[0]) out.kind = { command: "command", url: "http", prompt: "agent" }[kinds[0]];
  for (const k of [...WHAT, "name", "description", "timeout"]) if (o[k] !== undefined) out[k] = (k === "body" || k === "model") && !o[k] ? null : o[k];
  const schedule = scheduleOf(o);
  if (schedule) out.schedule = schedule;
  return out;
}

// ---------------------------------------------------------------- what the service answers

type Schedule = Parameters<typeof scheduleText>[0];
interface Row {
  key: string; jobId: number | null; name: string; description: string; schedule: Schedule | null; zone: string | null; enabled: boolean; running: boolean;
  nextRunAt: string | null; lastRunAt: string | null; lastStatus: string | null; lastError: string | null; lastDurationMs: number | null; consecutiveErrors: number;
  target: { kind: string; text: string }; registered: boolean; syncError: string | null; archived: boolean;
}
interface Overview { machine: string; machineZone: string; writable: boolean; at: string; spaceError: string | null; rows: Row[] }
interface Job { id: number; name: string; description: string; kind: string; command: string | null; cwd: string | null; httpMethod: string | null; httpUrl: string | null; httpBody: string | null; prompt: string | null; agentModel: string | null; schedule: Schedule; timeoutMs: number; enabled: boolean }
interface Run { id: number; taskId: string; startedAt: number; endedAt: number; status: string; error?: string; output?: string; trigger: string; session?: string }
type Entry = { kind: "user" | "assistant"; text: string } | { kind: "tool"; name: string; title: string; input: string; result?: string; failed?: boolean };

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const oneLine = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const when = (s: Schedule | null, zone: string | null) => {
  if (!s) return "no schedule";
  const words = scheduleText(s.kind === "at" ? { ...s, tz: zone ?? undefined } : s, "en");
  return s.kind === "cron" ? `${words} [cron "${s.expr}" ${zone ?? s.tz ?? ""}]` : s.kind === "at" ? `${words} [${zone ?? "UTC"}]` : words;
};
const stateOf = (r: Row) => (r.archived ? "archived" : !r.registered ? `NOT REGISTERED (${r.syncError ?? "ai-space does not have it"})` : r.enabled ? "on" : "paused");
const lastOf = (r: Row) => (r.running ? "running now" : !r.lastStatus ? "never ran" : `${r.lastStatus}${r.consecutiveErrors > 1 ? ` x${r.consecutiveErrors} in a row` : ""} at ${r.lastRunAt}${r.lastError ? ` (${oneLine(r.lastError, 160)})` : ""}`);
const line = (r: Row) => [`#${r.jobId} ${r.name}`, stateOf(r), when(r.schedule, r.zone), `next ${r.nextRunAt ?? "-"}`, `last ${lastOf(r)}`, `${r.target.kind}: ${oneLine(r.target.text, 160)}`, ...(r.description ? [oneLine(r.description, 120)] : [])].join(" | ");

/** Run one command; the answer is what it prints. */
export async function run(argv: string[], call: Call): Promise<string> {
  const { command, args, o } = readArgs(argv);
  if (command === "help") return HELP;

  type Machines = { local: string; peers: string[]; error: string | null };
  const machines = () => call<Machines>("GET", "/api/machines");
  /** Where a machine's routes are: this one's own for its own name. */
  let at = "";
  if (o.machine !== undefined) {
    const m = await machines();
    if (o.machine !== m.local && !m.peers.includes(o.machine)) throw new CliError(`no machine ${o.machine}; there is ${[m.local, ...m.peers].filter(Boolean).join(", ")}${m.error ? ` (reading the others failed: ${m.error})` : ""}`);
    if (o.machine !== m.local) at = `/api/m/${encodeURIComponent(o.machine)}`;
  }
  const on = at ? ` on ${o.machine}` : "";
  const overview = (base = at) => call<Overview>("GET", `${base}/api/overview`);
  const find = async (ref: string): Promise<Row> => {
    const v = await overview();
    const r = v.rows.find((x) => x.name === ref) ?? v.rows.find((x) => String(x.jobId) === ref.replace(/^#/, ""));
    if (!r) throw new CliError(`no job ${ref}${on}; see list${v.spaceError ? ` (ai-space: ${v.spaceError})` : ""}`);
    return r;
  };
  /** What the log says made the change (src/index.ts `actorOf`). */
  const change = { actor: "assistant" };
  /** The job after a change, as `list` shows it. */
  const after = async (name: string, did: string) => `${did}${on}: ${line(await find(name))}`;
  const readRuns = async (r: Row, limit: number) => (await call<{ runs: Run[] }>("GET", `${at}/api/rows/${encodeURIComponent(r.key)}/runs?limit=${limit}`)).runs;
  const pickRun = async (r: Row, id: string) => {
    const run = (await readRuns(r, 50)).find((x) => `${x.taskId}:${x.id}` === id || String(x.id) === id);
    if (!run) throw new CliError(`no run ${id} of ${r.name} among its last 50`);
    return run;
  };

  switch (command) {
    case "list": {
      const keep = (r: Row) => Boolean(o.all) || r.archived === Boolean(o.archived);
      const show = (v: Overview) => {
        const rows = v.rows.filter(keep);
        return [`machine ${v.machine || "?"} | zone ${v.machineZone} | now ${v.at.replace(/\.\d{3}Z$/, "Z")}${v.writable ? "" : " | read-only: no ai-space operator credential there"}${v.spaceError ? ` | ai-space cannot be read, states are missing: ${v.spaceError}` : ""}`,
          ...(rows.length ? rows.map(line) : ["(no jobs)"])].join("\n");
      };
      if (o.machine !== undefined) return show(await overview());
      const m = await machines();
      const parts = await Promise.all(["", ...m.peers].map((peer) => overview(peer && `/api/m/${encodeURIComponent(peer)}`).then((v) => show(peer ? { ...v, machine: peer } : v), (e) => {
        if (!peer) throw e;
        return `machine ${peer} | cannot be read: ${(e as Error).message}`;
      })));
      if (m.error) parts.push(`(the other machines could not all be listed: ${m.error})`);
      if (m.peers.length) parts.push("To read or change a job of another machine than the first, add --machine <name>.");
      return parts.join("\n\n");
    }
    case "show": {
      const r = await find(args[0]!);
      const { job, changes } = await call<{ job: Job; changes: { at: number; actor: string; action: string; detail: string }[] }>("GET", `${at}/api/jobs/${r.jobId}`);
      const facts = [
        `#${job.id} ${job.name}${on}`, job.description && `description: ${job.description}`, `state: ${stateOf(r)}`, `schedule: ${when(job.schedule, "tz" in job.schedule ? job.schedule.tz ?? null : null)}`,
        `next: ${r.nextRunAt ?? "-"}`, `last: ${lastOf(r)}`, `timeout: ${durationText(job.timeoutMs, "en")}`, `kind: ${job.kind}`,
        job.kind === "command" && `command:\n${job.command}`, job.kind === "command" && job.cwd && `cwd: ${job.cwd}`,
        job.kind === "http" && `request: ${job.httpMethod} ${job.httpUrl}`, job.kind === "http" && job.httpBody && `body:\n${job.httpBody}`,
        job.kind === "agent" && `prompt:\n${job.prompt}`, job.kind === "agent" && `model: ${job.agentModel ?? "the runtime's default"}`,
      ];
      return [...facts.filter(Boolean), "changes:", ...changes.map((c) => `  ${iso(c.at)} ${c.actor} ${c.action}${c.detail ? ` (${oneLine(c.detail, 200)})` : ""}`)].join("\n");
    }
    case "runs": {
      const r = await find(args[0]!);
      if (o.run !== undefined) {
        const x = await pickRun(r, o.run);
        return [`${r.name}${on} run ${x.taskId}:${x.id} | ${x.status} | ${iso(x.startedAt)} | ${runDuration(x.endedAt - x.startedAt)} | ${x.trigger}`, x.error && `error: ${x.error}`, x.output?.trim() ? `output:\n${x.output}` : "(no output)", x.session && `conversation: bun src/cli.ts conversation ${r.name} ${x.taskId}:${x.id}`].filter(Boolean).join("\n");
      }
      const limit = Number(o.limit ?? 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new CliError("--limit is 1 to 50");
      const runs = await readRuns(r, limit);
      return runs.length ? runs.map((x) => [`${x.taskId}:${x.id}`, x.status, iso(x.startedAt), runDuration(x.endedAt - x.startedAt), x.trigger, oneLine(x.error || x.output || "", 200) || "(no output)", ...(x.session ? ["has a conversation"] : [])].join(" | ")).join("\n") : `${r.name}${on} has no runs yet`;
    }
    case "conversation": {
      const r = await find(args[0]!);
      const x = await pickRun(r, args[1]!);
      const t = await call<{ entries: Entry[]; truncated: boolean }>("GET", `${at}/api/rows/${encodeURIComponent(r.key)}/transcript?task=${encodeURIComponent(x.taskId)}&run=${x.id}`);
      return [...t.entries.map((e) => (e.kind === "tool" ? `[tool ${e.name}${e.failed ? ", failed" : ""}] ${e.title}\n${e.input}${e.result ? `\n-> ${e.result}` : ""}` : `[${e.kind}] ${e.text}`)), ...(t.truncated ? ["(cut: the session is longer)"] : [])].join("\n\n") || "(empty)";
    }
    case "preview": {
      const schedule = scheduleOf(o);
      if (!schedule) throw new CliError("give a schedule: --cron, --every or --at");
      const p = await call<{ schedule: Schedule; text: { en: string }; next: string[] }>("POST", `${at}/api/schedule/preview`, { schedule });
      return `${p.text.en}; next: ${p.next.join(", ")}`;
    }
    case "create": {
      const fields = fieldsOf(o);
      if (!fields.kind) throw new CliError("say what it runs: --command, --url or --prompt");
      if (!fields.schedule) throw new CliError("say when it runs: --cron, --every or --at");
      const { job } = await call<{ job: Job }>("POST", `${at}/api/jobs`, { ...fields, name: args[0], enabled: !o.paused, ...change });
      return after(job.name, "created");
    }
    case "update": {
      const fields = fieldsOf(o);
      if (!Object.keys(fields).length) throw new CliError("say what to change; see: bun src/cli.ts help");
      const r = await find(args[0]!);
      const { job } = await call<{ job: Job }>("PATCH", `${at}/api/jobs/${r.jobId}`, { ...fields, ...change });
      return after(job.name, "changed");
    }
    case "pause": case "resume": case "archive": case "restore": {
      const r = await find(args[0]!);
      await call("POST", `${at}/api/jobs/${r.jobId}/${command}`, change);
      return after(r.name, { pause: "paused", resume: "resumed", archive: "archived (restore brings it back)", restore: "restored" }[command]);
    }
    case "run": {
      const r = await find(args[0]!);
      const { started } = await call<{ started: boolean }>("POST", `${at}/api/jobs/${r.jobId}/run`, change);
      return started ? `started ${r.name}${on}; its result shows in: runs ${r.name}` : `${r.name}${on} is already running; not started again`;
    }
    case "machines": {
      const m = await machines();
      return [`${m.local || "?"} (this one)`, ...m.peers, ...(m.error ? [`(reading the others failed: ${m.error})`] : [])].join("\n");
    }
    default: {   // chats
      if (!args.length) {
        const { chats } = await call<{ chats: { session: number; messages: number; first: string; startedAt: number }[] }>("GET", `${at}/api/chats`);
        return chats.length ? chats.map((c) => `${c.session} | ${iso(c.startedAt)} | ${c.messages} messages | ${oneLine(c.first, 100)}`).join("\n") : "(none)";
      }
      if (!/^\d+$/.test(args[0]!)) throw new CliError("chats takes a conversation's number");
      const { messages } = await call<{ messages: { role: string; text: string; createdAt: number; actions: { ok: boolean; summary: string; error?: string }[]; confirm: { name: string; state: string } | null }[] }>("GET", `${at}/api/chats/${args[0]}`);
      return messages.map((m) => [`[${m.role} ${iso(m.createdAt)}] ${m.text}`, ...m.actions.map((a) => `  ${a.ok ? "done" : "failed"}: ${a.summary}${a.error ? ` (${a.error})` : ""}`), ...(m.confirm ? [`  asked to delete ${m.confirm.name}: ${m.confirm.state}`] : [])].join("\n")).join("\n");
    }
  }
}

if (import.meta.main) {
  try { console.log(await run(process.argv.slice(2), connect(process.env))); } catch (e) {
    console.error(e instanceof CliError ? e.message : String((e as Error)?.stack ?? e));
    process.exit(1);
  }
}
