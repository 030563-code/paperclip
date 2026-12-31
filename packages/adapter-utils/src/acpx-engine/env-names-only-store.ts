// Keeps an agent's settings out of the session files on disk.
// acpx saves session_options.env with its values and builds the next turn's process from the saved record, so the values
// cannot simply be dropped: the store writes the NAMES only and puts the values back from memory when it loads.
//
// Such a file also carries acpx's own reset flag. A version without this store would start the agent with the empty values it
// finds; with the flag it sets the session up from the run's own settings and resumes the conversation by its id. Before going
// back to an older version, switch this off and let the running agents finish: a first run that the restart cuts off would
// start its conversation anew.
type Env = Record<string, string>;
type StoredRecord = {
  acpxRecordId: string;
  acpx?: { reset_on_next_ensure?: boolean; session_options?: { env?: Env } & object } & object;
};
type Store<R> = { load(id: string): Promise<R | undefined>; save(record: R): Promise<void> };

const withEnv = <R extends StoredRecord>(record: R, env: Env, reset: boolean): R => ({
  ...record,
  acpx: {
    ...record.acpx,
    reset_on_next_ensure: reset || undefined,
    session_options: { ...record.acpx?.session_options, env },
  },
});

export function envNamesOnlyStore<R extends StoredRecord>(store: Store<R>, currentEnv: () => Env, namesOnly = true): Store<R> {
  const envOf = new Map<string, Env>();
  return {
    async load(id) {
      const record = await store.load(id);
      if (!record) return record;
      const stored = record.acpx?.session_options?.env ?? {};
      // Not one value: this store wrote the file. Real settings are never all empty, PAPERCLIP_RUN_ID is always among them.
      const written = Object.values(stored).every((value) => value === "");
      // Switched off: the file as it is. Only one that was written while it was on still needs its values back,
      // or the agent would start without settings.
      if (!namesOnly && !written) return record;
      // Next to names the flag is this store's own and comes off. Without names it is acpx's, see save.
      const reset = record.acpx?.reset_on_next_ensure === true && !(written && Object.keys(stored).length > 0);
      // After a restart nothing is in memory: this run's own settings, which Paperclip has just prepared.
      return withEnv(record, envOf.get(record.acpxRecordId) ?? { ...currentEnv() }, reset);
    },
    async save(record) {
      const env = record.acpx?.session_options?.env;
      if (!env || !namesOnly) return store.save(record);
      envOf.set(record.acpxRecordId, { ...env });
      // A session acpx wants reset, after a cancelled run for one, is saved without names: that is how load tells the two apart.
      const names = record.acpx?.reset_on_next_ensure ? [] : Object.keys(env);
      await store.save(withEnv(record, Object.fromEntries(names.map((name) => [name, ""])), true));
    },
  };
}

// The switch, read at every start, so that one agent can go first and nothing needs a second restart.
// No file, or an empty one: as before. "all", or agent ids, one per line: names only for them.
export function namesOnlyFor(agentId: string, readSwitch: () => string): boolean {
  let text = "";
  try {
    text = readSwitch();
  } catch {
    return false;
  }
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.includes("all") || lines.includes(agentId);
}
