import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeStore } from "acpx/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { envNamesOnlyStore, namesOnlyFor } from "./env-names-only-store.js";

const SECRET = "pretend-value-0123456789";
const dirs: string[] = [];
const dir = () => {
  const made = mkdtempSync(join(tmpdir(), "paperclip-names-only-"));
  dirs.push(made);
  return made;
};
afterEach(() => {
  for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rec = (id = "r1", env: Record<string, string> | null = { A_KEY: SECRET, PLAIN: "x" }): any => ({
  acpxRecordId: id,
  acpSessionId: "s",
  agentCommand: "a",
  cwd: "/tmp",
  createdAt: "2026-12-30T00:00:00.000Z",
  lastUsedAt: "2026-12-30T00:00:00.000Z",
  lastSeq: 0,
  messages: [],
  updated_at: "2026-12-30T00:00:00.000Z",
  cumulative_token_usage: {},
  request_token_usage: {},
  eventLog: { active_path: "x", segment_count: 0, max_segment_bytes: 1, max_segments: 1 },
  acpx: env ? { session_options: { model: "m", env } } : { current_model_id: "m" },
});
const plain = (stateDir: string) => createRuntimeStore({ stateDir });
const onDisk = (stateDir: string) =>
  readdirSync(join(stateDir, "sessions")).map((file) => readFileSync(join(stateDir, "sessions", file), "utf8")).join("");
const envOf = async (store: { load(id: string): Promise<unknown> }, id = "r1") =>
  ((await store.load(id)) as ReturnType<typeof rec>).acpx.session_options.env;
const resetOf = async (store: { load(id: string): Promise<unknown> }) =>
  ((await store.load("r1")) as ReturnType<typeof rec>).acpx.reset_on_next_ensure;

describe("envNamesOnlyStore", () => {
  it("control: the plain store does write the value", async () => {
    const at = dir();
    await plain(at).save(rec());
    expect(onDisk(at)).toContain(SECRET);
  });

  it("writes the names and no value", async () => {
    const at = dir();
    await envNamesOnlyStore(plain(at), () => ({})).save(rec());
    expect(onDisk(at)).toContain("A_KEY");
    expect(onDisk(at)).toContain("PLAIN");
    expect(onDisk(at)).not.toContain(SECRET);
    expect(onDisk(at)).not.toMatch(/"PLAIN": "x"/);
  });

  it("gives the next turn in the same process the same values, and leaves the caller's record alone", async () => {
    const store = envNamesOnlyStore(plain(dir()), () => ({ A_KEY: "other" }));
    const record = rec();
    await store.save(record);
    expect(record.acpx.session_options.env.A_KEY).toBe(SECRET);
    const loaded = (await store.load("r1")) as ReturnType<typeof rec>;
    expect(loaded.acpx.session_options).toEqual({ model: "m", env: { A_KEY: SECRET, PLAIN: "x" } });
  });

  it("uses the run's own settings after a restart, never empty ones", async () => {
    const at = dir();
    await envNamesOnlyStore(plain(at), () => ({})).save(rec());
    expect(await envOf(envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" })))).toEqual({ A_KEY: "new" });
  });

  it("takes the values off an older file with the next save", async () => {
    const at = dir();
    await plain(at).save(rec());
    const store = envNamesOnlyStore(plain(at), () => ({ A_KEY: "new-value" }));
    const loaded = (await store.load("r1")) as ReturnType<typeof rec>;
    expect(loaded.acpx.session_options.env).toEqual({ A_KEY: "new-value" });
    await store.save(loaded);
    expect(onDisk(at)).not.toContain(SECRET);
    expect(onDisk(at)).not.toContain("new-value");
  });

  it("keeps two sessions apart", async () => {
    const store = envNamesOnlyStore(plain(dir()), () => ({}));
    await store.save(rec("r1", { K: "one-one-one" }));
    await store.save(rec("r2", { K: "two-two-two" }));
    expect(await envOf(store, "r1")).toEqual({ K: "one-one-one" });
    expect(await envOf(store, "r2")).toEqual({ K: "two-two-two" });
  });

  it("gives a record without any settings the run's own, and leaves a missing one alone", async () => {
    const at = dir();
    await plain(at).save(rec("r3", null));
    for (const on of [true, false]) {
      const store = envNamesOnlyStore(plain(at), () => ({ A: "b" }), on);
      expect(await envOf(store, "r3")).toEqual({ A: "b" });
      expect(await store.load("nope")).toBeUndefined();
    }
  });

  it("keeps a run's settings when another run of the same session is cancelled and closes it in between", async () => {
    const at = dir();
    const first = envNamesOnlyStore(plain(at), () => ({ A_KEY: "first" }));
    const second = envNamesOnlyStore(plain(at), () => ({ A_KEY: "second" }));
    await second.save(rec("r1", { A_KEY: "second" }));
    const closing = rec("r1", { A_KEY: "first" });
    closing.acpx.reset_on_next_ensure = true;
    await first.save(closing);
    const loaded = (await second.load("r1")) as ReturnType<typeof rec>;
    expect(loaded.acpx.session_options.env).toEqual({ A_KEY: "second" });
    await second.save(loaded);
    expect(await envOf(envNamesOnlyStore(plain(at), () => ({ A_KEY: "third" })))).toEqual({ A_KEY: "third" });
    expect(await envOf(envNamesOnlyStore(plain(at), () => ({ A_KEY: "third" }), false))).toEqual({ A_KEY: "third" });
  });

  it("marks the file so that a version without this store cannot start from the empty values", async () => {
    const at = dir();
    const store = envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" }));
    await store.save(rec());
    expect(await resetOf(plain(at))).toBe(true);
    // The mark is this store's own business: it never comes out of it.
    expect(await resetOf(store)).toBeUndefined();
    expect(await resetOf(envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" })))).toBeUndefined();
    expect(await resetOf(envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" }), false))).toBeUndefined();
  });

  it("keeps a reset that acpx itself asked for", async () => {
    const at = dir();
    const record = rec();
    record.acpx.reset_on_next_ensure = true;
    const store = envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" }));
    await store.save(record);
    expect(onDisk(at)).not.toContain(SECRET);
    expect(await resetOf(store)).toBe(true);
    expect(await resetOf(envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" })))).toBe(true);
    expect(await resetOf(envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" }), false))).toBe(true);
    // Its settings come back all the same: a run may load it once more before it is reset.
    expect(await envOf(store)).toEqual({ A_KEY: SECRET, PLAIN: "x" });
    expect(await envOf(envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" })))).toEqual({ A_KEY: "new" });
    // The same in a file from before, which still has its values.
    await plain(at).save(record);
    expect(await resetOf(store)).toBe(true);
  });

  it("switched off: reads and writes exactly as the plain store does", async () => {
    const at = dir();
    const store = envNamesOnlyStore(plain(at), () => ({ A_KEY: "new" }), false);
    await store.save(rec());
    expect(onDisk(at)).toContain(SECRET);
    expect(await store.load("r1")).toEqual(await plain(at).load("r1"));
  });

  it("switched off again: a file with names only gets the run's settings, and its values with the next save", async () => {
    const at = dir();
    await envNamesOnlyStore(plain(at), () => ({})).save(rec());
    expect(await envOf(plain(at))).toEqual({ A_KEY: "", PLAIN: "" });
    const store = envNamesOnlyStore(plain(at), () => ({ A_KEY: "new-value", PLAIN: "y" }), false);
    const loaded = (await store.load("r1")) as ReturnType<typeof rec>;
    expect(loaded.acpx.session_options.env).toEqual({ A_KEY: "new-value", PLAIN: "y" });
    await store.save(loaded);
    expect(await envOf(plain(at))).toEqual({ A_KEY: "new-value", PLAIN: "y" });
  });
});

describe("namesOnlyFor", () => {
  it.each([
    ["no file", () => { throw new Error("ENOENT"); }, false],
    ["an empty file", () => "\n", false],
    ["this agent", () => "a0\na1\n", true],
    ["another agent", () => "a2\n", false],
    ["part of an id", () => "a11\n", false],
    ["all", () => "all\n", true],
    ["Windows line ends", () => "a1\r\n", true],
  ])("%s", (_name, readSwitch, expected) => {
    expect(namesOnlyFor("a1", readSwitch)).toBe(expected);
  });
});
