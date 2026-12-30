// Opt-in, read-only cross-source history tools for ordinary DSH sessions.
//
// These are the same three tools the Focusing Ask page gives its own sessions
// (focus_list_sessions / focus_read_session / focus_activity), registered in
// the global tool scope so native DSH chats can answer history questions with
// the history-ask skill instead of a separate Focusing chat shell. They stay
// disabled until the person turns on "Native history tools" in interface
// settings, and they only read.

import fs from "node:fs/promises";
import { createContextTools } from "./context-tools.mjs";

export async function isSettingEnabled(file, key, fallback = false) {
  if (!file) return fallback;
  try {
    const value = JSON.parse(await fs.readFile(file, "utf8"));
    if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, key)) return fallback;
    return value[key] === true;
  } catch {
    return fallback;
  }
}

export function createGlobalHistoryTools({ getSource, isEnabled, resultLimit = 12000 } = {}) {
  if (typeof getSource !== "function") throw new Error("Global history tools need a source getter");
  const live = () => {
    const source = getSource();
    if (!source) throw new Error("Focusing history is not ready yet");
    return source;
  };
  const delegated = {
    record: id => live().record(id),
    events: (id, options) => live().events(id, options),
    records: options => live().records(options),
    errors: () => getSource()?.errors?.() ?? [],
    eventsReader: (sources, signal) => live().eventsReader?.(sources, signal),
  };
  const definitions = createContextTools(delegated, { resultLimit });
  return definitions.map(definition => ({
    ...definition,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted();
      if (!(await isEnabled())) {
        throw new Error("Focusing history tools are disabled. Enable 'Native history tools' in Focusing settings → Interface.");
      }
      return definition.execute(args, exec);
    },
  }));
}
