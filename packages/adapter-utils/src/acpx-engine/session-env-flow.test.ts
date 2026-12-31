import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAcpRuntime, createRuntimeStore } from "acpx/runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAcpxEngineExecutor } from "./execute.js";

// A real child process that answers over ACP, can resume a session, and says which settings it was started with and whether it
// went on with an earlier conversation. It says so in hex, because what an agent writes is saved with the session: a value
// found on disk can then only come from its settings.
//
// With a file "hold" beside it, it waits at its prompt until the file is gone and then ends the way a cancelled run does: it says
// "cancelled" and exits. Every request it gets goes into "requests.jsonl", because a process that is started only to close a
// session never says anything.
const AGENT_SOURCE = `
import fs from "node:fs";
import { createInterface } from "node:readline";
const beside = (name) => new URL(name, import.meta.url);
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const NAMES = ["PAPERCLIP_RUN_ID", "A_KEY", "DATABASE_URL", "BETTER_AUTH_SECRET", "SHARED_SETTING"];
const seen = Object.fromEntries(NAMES.map((name) => [name, process.env[name] === undefined ? "absent" : process.env[name] === "" ? "empty" : process.env[name]]));
let conversation = "new";
createInterface({ input: process.stdin }).on("line", async (line) => {
  const request = JSON.parse(line);
  fs.appendFileSync(beside("requests.jsonl"), JSON.stringify({ pid: process.pid, method: request.method, seen }) + "\\n");
  let result = {};
  if (request.method === "initialize") {
    result = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } }, agentInfo: { name: "env-echo", version: "1.0.0" } };
  } else if (request.method === "session/new") {
    result = { sessionId: "session-1" };
  } else if (request.method === "session/resume" || request.method === "session/load") {
    conversation = request.params.sessionId + " again";
  } else if (request.method === "session/prompt") {
    if (fs.existsSync(beside("hold"))) {
      while (fs.existsSync(beside("hold"))) await new Promise((done) => setTimeout(done, 10));
      send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "cancelled" } });
      return setTimeout(() => process.exit(0), 20);
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: request.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SEEN" + Buffer.from(JSON.stringify({ seen, conversation })).toString("hex") + "NEES" } } } });
    result = { stopReason: "end_turn" };
  } else if (request.method === "session/cancel") return;
  if (request.id !== undefined) send({ jsonrpc: "2.0", id: request.id, result });
});
`;

const SECRET = "pretend-value-0123456789";
const AGENT_ID = "agent-1";
let root = "";
let instance = "";
const before: Record<string, string | undefined> = {};
const SERVER = { DATABASE_URL: "pretend-server-database", BETTER_AUTH_SECRET: "pretend-server-auth", SHARED_SETTING: "shared" };

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-session-env-"));
  instance = path.join(root, "home", "instances", "default");
  await fs.mkdir(instance, { recursive: true });
  await fs.writeFile(path.join(root, "agent.mjs"), AGENT_SOURCE);
  for (const [name, value] of Object.entries({ ...SERVER, PAPERCLIP_HOME: path.join(root, "home"), PAPERCLIP_INSTANCE_ID: "default" })) {
    before[name] = process.env[name];
    process.env[name] = value;
  }
});

afterEach(async () => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fs.rm(root, { recursive: true, force: true });
});

async function start(
  runId: string,
  sessionParams: unknown = {},
  env: Record<string, string> = { A_KEY: SECRET },
  execute = createAcpxEngineExecutor(),
  onMeta: () => Promise<void> = async () => {},
) {
  const logs: string[] = [];
  const result = await execute({
    runId,
    agent: { id: AGENT_ID, companyId: "company-1" },
    runtime: { sessionParams, taskKey: "task-1" },
    config: {
      agent: "custom",
      agentCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, "agent.mjs"))}`,
      mode: "persistent",
      cwd: root,
      env,
    },
    context: {},
    onLog: async (_stream: string, text: string) => logs.push(text),
    onMeta,
  } as never);
  return { result, logs };
}

async function run(...args: Parameters<typeof start>) {
  const { result, logs } = await start(...args);
  expect(result.exitCode, JSON.stringify({ result, logs }, null, 2)).toBe(0);
  const said = /SEEN([0-9a-f]+)NEES/.exec(logs.join(""))?.[1] ?? "";
  const { seen, conversation } = JSON.parse(Buffer.from(said, "hex").toString()) as { seen: Record<string, string>; conversation: string };
  return { result, seen, conversation, sessionParams: (result as { sessionParams?: unknown }).sessionParams };
}

async function sessionFiles() {
  const found: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(at);
      else if (path.basename(dir) === "sessions" && entry.name.endsWith(".json")) found.push(at);
    }
  };
  await walk(instance);
  return found;
}
const onDisk = async () => (await Promise.all((await sessionFiles()).map((file) => fs.readFile(file, "utf8")))).join("\n");
const sessionSwitch = (text: string) => fs.writeFile(path.join(instance, "session-env-names-only"), text);
const serverSwitch = (text: string) => fs.writeFile(path.join(instance, "server-only-env.txt"), text);

// Every run starts real processes, about a second each.
describe("what an agent's process gets, and what stays on disk", { timeout: 30_000 }, () => {
  it("no switch file: as before, the values are on disk and the server's settings arrive", async () => {
    const first = await run("run-1");
    expect(first.seen).toEqual({ PAPERCLIP_RUN_ID: "run-1", A_KEY: SECRET, ...SERVER });
    expect(await onDisk()).toContain(SECRET);
    const second = await run("run-2", first.sessionParams);
    expect(second.seen.A_KEY).toBe(SECRET);
  });

  it("names only: the process gets its values, the file does not, and a later run of the same session gets its own", async () => {
    await sessionSwitch("all\n");
    const first = await run("run-1");
    expect(first.seen).toMatchObject({ PAPERCLIP_RUN_ID: "run-1", A_KEY: SECRET });
    expect(await onDisk()).toContain("A_KEY");
    expect(await onDisk()).not.toContain(SECRET);
    const second = await run("run-2", first.sessionParams);
    expect(second.seen).toMatchObject({ PAPERCLIP_RUN_ID: "run-2", A_KEY: SECRET });
    expect(second.conversation).toBe("session-1 again");
    expect(await onDisk()).not.toContain(SECRET);
    expect(await sessionFiles()).toHaveLength(1);
    expect(second.sessionParams).toEqual(first.sessionParams);
  });

  it("names only for another agent: nothing changes for this one", async () => {
    await sessionSwitch("agent-2\n");
    await run("run-1");
    expect(await onDisk()).toContain(SECRET);
  });

  it("switched off again: the next run gets its settings, not empty ones", async () => {
    await sessionSwitch(`${AGENT_ID}\n`);
    const first = await run("run-1");
    expect(await onDisk()).not.toContain(SECRET);
    await fs.rm(path.join(instance, "session-env-names-only"));
    const second = await run("run-2", first.sessionParams);
    expect(second.seen).toMatchObject({ PAPERCLIP_RUN_ID: "run-2", A_KEY: SECRET });
    const third = await run("run-3", second.sessionParams);
    expect(third.seen.A_KEY).toBe(SECRET);
  });

  // A version without the names-only store: the same engine on acpx's plain file store.
  const olderVersion = (file: string) =>
    createAcpxEngineExecutor({
      createRuntime: (options) =>
        createAcpRuntime({ ...options, sessionStore: createRuntimeStore({ stateDir: path.dirname(path.dirname(file)) }) }),
    });

  it("back to an older version: it gets the run's settings and goes on with the same conversation", async () => {
    await sessionSwitch("all\n");
    const first = await run("run-1");
    const [file] = await sessionFiles();
    const second = await run("run-2", first.sessionParams, undefined, olderVersion(file!));
    expect(second.seen).toMatchObject({ PAPERCLIP_RUN_ID: "run-2", A_KEY: SECRET });
    expect(second.conversation).toBe("session-1 again");
  });

  it("control: without the flag in the file, the older version starts the agent with empty settings", async () => {
    await sessionSwitch("all\n");
    const first = await run("run-1");
    const [file] = await sessionFiles();
    const text = await fs.readFile(file!, "utf8");
    expect(text).toContain('"reset_on_next_ensure": true,');
    await fs.writeFile(file!, text.replace('"reset_on_next_ensure": true,', ""));
    const second = await run("run-2", first.sessionParams, undefined, olderVersion(file!));
    expect(second.seen).toMatchObject({ PAPERCLIP_RUN_ID: "empty", A_KEY: "empty" });
  });

  it("server-only settings: gone for the agents in the file, everything else still arrives", async () => {
    await serverSwitch(`${AGENT_ID}\n`);
    const { seen } = await run("run-1");
    expect(seen).toEqual({ PAPERCLIP_RUN_ID: "run-1", A_KEY: SECRET, DATABASE_URL: "absent", BETTER_AUTH_SECRET: "absent", SHARED_SETTING: "shared" });
    expect(process.env.DATABASE_URL).toBe(SERVER.DATABASE_URL);
  });

  it("server-only settings: an agent's own setting of the same name still arrives, also in a later run", async () => {
    await serverSwitch("all\n");
    await sessionSwitch("all\n");
    const own = { A_KEY: SECRET, DATABASE_URL: "own-read-only" };
    const first = await run("run-1", {}, own);
    expect(first.seen).toMatchObject({ DATABASE_URL: "own-read-only", BETTER_AUTH_SECRET: "absent" });
    const second = await run("run-2", first.sessionParams, own);
    expect(second.seen).toMatchObject({ PAPERCLIP_RUN_ID: "run-2", DATABASE_URL: "own-read-only", BETTER_AUTH_SECRET: "absent" });
    expect(await onDisk()).not.toContain("own-read-only");
  });

  it("a cancelled run that closes while the next one is starting: the next one keeps its settings, the closing process gets none of the server's", async () => {
    await sessionSwitch("all\n");
    await serverSwitch(`${AGENT_ID}\n`);
    const first = await run("run-1");
    const requests = async () =>
      (await fs.readFile(path.join(root, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { pid: number; method: string; seen: Record<string, string> });
    await fs.writeFile(path.join(root, "hold"), "");
    const cancelled = start("run-2", first.sessionParams);
    await expect.poll(async () => (await requests()).filter((request) => request.method === "session/prompt").length, { timeout: 10_000 }).toBe(2);
    // The next run has set up the session and is about to start its turn: only now the cancelled one dies and closes.
    const next = await run("run-3", first.sessionParams, undefined, undefined, async () => {
      await fs.rm(path.join(root, "hold"), { force: true });
      expect((await cancelled).result.exitCode).toBe(1);
      expect(await onDisk()).toContain('"env": {}');
    });
    expect(next.seen).toEqual({ PAPERCLIP_RUN_ID: "run-3", A_KEY: SECRET, DATABASE_URL: "absent", BETTER_AUTH_SECRET: "absent", SHARED_SETTING: "shared" });
    expect(next.conversation).toBe("session-1 again");
    expect((await run("run-4", next.sessionParams)).seen).toMatchObject({ PAPERCLIP_RUN_ID: "run-4", A_KEY: SECRET });
    const prompted = new Set((await requests()).filter((request) => request.method === "session/prompt").map((request) => request.pid));
    const closing = (await requests()).filter((request) => request.method === "session/close" && !prompted.has(request.pid));
    expect(closing.map((request) => request.seen)).toEqual([{ PAPERCLIP_RUN_ID: "absent", A_KEY: "absent", DATABASE_URL: "absent", BETTER_AUTH_SECRET: "absent", SHARED_SETTING: "shared" }]);
    expect(await onDisk()).not.toContain(SECRET);
  });

  it("server-only settings for another agent, or an empty file: nothing changes", async () => {
    await serverSwitch("agent-2\n");
    expect((await run("run-1")).seen).toMatchObject(SERVER);
    await serverSwitch("\n");
    expect((await run("run-2")).seen).toMatchObject(SERVER);
  });
});
