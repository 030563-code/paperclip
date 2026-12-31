import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runChildProcess, sanitizeInheritedPaperclipEnv, SERVER_ONLY_ENV, withoutServerOnlyEnv } from "./server-utils.js";

describe("sanitizeInheritedPaperclipEnv", () => {
  it("drops the host-only Paperclip CLI command pointer", () => {
    expect(sanitizeInheritedPaperclipEnv({
      PAPERCLIPAI_CMD: "node /missing/paperclipai/dist/index.js",
      PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    })).toEqual({
      PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    });
  });
});

describe("withoutServerOnlyEnv", () => {
  const inherited = {
    ...Object.fromEntries(SERVER_ONLY_ENV.map((name) => [name, "pretend-server-value"])),
    PATH: "/usr/bin",
    SHARED_SETTING: "shared",
  };
  const rest = { PATH: "/usr/bin", SHARED_SETTING: "shared" };

  it.each([
    ["no file", null, "agent-1", inherited],
    ["an empty file", "", "agent-1", inherited],
    ["a file with blank lines only", "\n  \n", "agent-1", inherited],
    ["an empty file, no agent", "", undefined, inherited],
    ["all", "all\n", "agent-1", rest],
    ["this agent", "agent-0\nagent-1\n", "agent-1", rest],
    ["a file from Windows", "agent-0\r\nagent-1\r\n", "agent-1", rest],
    ["only another agent", "agent-10\n", "agent-1", inherited],
    ["another agent, but the process is for none", "agent-10\n", undefined, rest],
  ])("%s", (_name, text, agentId, expected) => {
    const read = () => {
      if (text === null) throw new Error("ENOENT");
      return text;
    };
    const before = { ...inherited };
    expect(withoutServerOnlyEnv(inherited, agentId, read)).toEqual(expected);
    expect(inherited).toEqual(before);
  });

  it("names the same settings as the acpx patch", () => {
    const patch = readFileSync(new URL("../../../patches/acpx@0.12.0.patch", import.meta.url), "utf8");
    const list = /^\+const SERVER_ONLY_ENV = (\[.*\]);$/m.exec(patch);
    expect(JSON.parse(list?.[1] ?? "null")).toEqual(SERVER_ONLY_ENV);
  });
});

// Real processes: what a program that Paperclip starts really finds in its settings.
describe("runChildProcess and the server's own settings", () => {
  const SERVER = { DATABASE_URL: "pretend-server-database", BETTER_AUTH_SECRET: "pretend-server-auth", SHARED_SETTING: "shared" };
  const before: Record<string, string | undefined> = {};
  let root = "";
  let instance = "";

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-server-only-"));
    instance = path.join(root, "instances", "default");
    await fs.mkdir(instance, { recursive: true });
    for (const [name, value] of Object.entries({ ...SERVER, PAPERCLIP_HOME: root, PAPERCLIP_INSTANCE_ID: "default" })) {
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

  const start = async (env: Record<string, string>) => {
    const names = [...Object.keys(SERVER), "PAPERCLIP_AGENT_ID"];
    const source = `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, process.env[name] ?? "absent"]))))`;
    const run = await runChildProcess(`run-${Math.random()}`, process.execPath, ["-e", source], {
      cwd: root,
      env,
      timeoutSec: 20,
      graceSec: 1,
      onLog: async () => {},
    });
    return JSON.parse(run.stdout);
  };
  const on = (text: string) => fs.writeFile(path.join(instance, "server-only-env.txt"), text);

  it("without the file everything stays as it was", async () => {
    expect(await start({ PAPERCLIP_AGENT_ID: "agent-1" })).toEqual({ ...SERVER, PAPERCLIP_AGENT_ID: "agent-1" });
  });

  it("with \"all\" the server's own settings stay out and the shared one still arrives", async () => {
    await on("all\n");
    expect(await start({ PAPERCLIP_AGENT_ID: "agent-1" })).toEqual({
      DATABASE_URL: "absent",
      BETTER_AUTH_SECRET: "absent",
      SHARED_SETTING: "shared",
      PAPERCLIP_AGENT_ID: "agent-1",
    });
  });

  it("an agent's own setting of the same name still reaches it", async () => {
    await on("all\n");
    expect(await start({ PAPERCLIP_AGENT_ID: "agent-1", DATABASE_URL: "pretend-own-database" })).toMatchObject({
      DATABASE_URL: "pretend-own-database",
      BETTER_AUTH_SECRET: "absent",
    });
  });

  it("one agent can go first, and the file counts from the next start on", async () => {
    await on("agent-1\n");
    expect(await start({ PAPERCLIP_AGENT_ID: "agent-1" })).toMatchObject({ DATABASE_URL: "absent" });
    expect(await start({ PAPERCLIP_AGENT_ID: "agent-2" })).toMatchObject({ DATABASE_URL: SERVER.DATABASE_URL });
    await fs.rm(path.join(instance, "server-only-env.txt"));
    expect(await start({ PAPERCLIP_AGENT_ID: "agent-1" })).toMatchObject({ DATABASE_URL: SERVER.DATABASE_URL });
  });
});
