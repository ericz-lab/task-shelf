import { expect, test } from "bun:test";
import { join } from "node:path";

// The package's declaration (space.release.yaml, spec 2) and the git deployment's (space.yaml,
// spec 1) describe the same app until the deployment moves to the package: they must not drift.

const root = join(import.meta.dir, "..");
const read = async (file: string) => Bun.YAML.parse(await Bun.file(join(root, file)).text()) as Record<string, unknown>;

test("space.release.yaml carries space.yaml's components", async () => {
  const source = await read("space.yaml");
  const release = await read("space.release.yaml");
  const { spec: _s, service: _sv, url: _u, deploy: _d, ...components } = source;
  const { spec, version, requires, offline, launch, build, counterparts, ...releaseComponents } = release;
  expect(releaseComponents).toEqual(components);
  expect(spec).toBe(2);
  expect(version).toBe((await Bun.file(join(root, "package.json")).json()).version);
  expect(requires).toMatchObject({ spaceApi: 1 });
  expect(offline).toBeDefined();
  expect(launch).toMatchObject({ kind: "process", entry: "dist/index.js", health: (source.service as { health: string }).health });
  expect(build).toMatchObject({ run: "bun run build" });
  // Spec 2 only: the package opens /api/remote to its copies on other machines.
  expect(counterparts).toEqual({ protocol: 1, paths: ["/api/remote"] });
  expect(source.counterparts).toBeUndefined();
});

// A package's agent runs in the installed directory: its prompt, its command line and what that loads must be in it.
test("the package carries what its agent runs", async () => {
  const { include } = (await read("space.release.yaml")).build as { include: string[] };
  const needed = new Set<string>(["src/cli.ts"]);
  for (const file of needed) for (const m of (await Bun.file(join(root, file)).text()).matchAll(/^import (?!type )[^;]*?from "\.\/([^"]+)";/gm)) needed.add(`src/${m[1]}`);
  expect(include).toEqual(expect.arrayContaining(["dist", "agents", ...needed]));
});

// The one way to the AI is ai-space's New conversation, with the agent the app declares; deleting waits for the person.
test("the agent may run every command but archive without asking", async () => {
  const m = (await read("space.yaml")) as { agents: { name: string; prompt: string; tools: string[] }[]; model?: unknown };
  expect(m.agents.map((a) => a.name)).toEqual(["keeper"]);
  expect(m.model).toBeUndefined();
  const { tools, prompt } = m.agents[0]!;
  const words = [...new Set(tools.flatMap((t) => /^Bash\(bun src\/cli\.ts (\w+)( \*)?\)$/.exec(t)?.[1] ?? []))];
  expect(words.sort()).toEqual(["chats", "conversation", "create", "help", "list", "machines", "pause", "preview", "restore", "resume", "run", "runs", "show", "update"]);
  expect(tools.filter((t) => !t.startsWith("Bash(bun src/cli.ts "))).toEqual(["Read", "Grep", "Glob"]);
  const text = await Bun.file(join(root, prompt)).text();
  for (const w of [...words.filter((w) => w !== "help"), "archive"]) expect(text).toContain(`bun src/cli.ts ${w}`);
  expect(text).toContain("Ask before you archive");
});
