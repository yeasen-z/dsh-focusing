// Model-facing wrapper around the deterministic weekly evidence pack.
// Keeps the tool's input narrow, enforces the conversation's bound scope, and
// refuses outputs that exceed the model result budget instead of truncating
// facts silently.

import { createWeekEvidence } from "./week-evidence.mjs";

const SOURCES = ["dsh", "codex", "claude"];
const string = { type: "string" };

function scopedArgs(args, bound) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected an argument object");
  const next = { ...args };
  const tags = Array.isArray(bound?.tags) ? bound.tags : [];
  const sourceTags = [...new Set(tags.filter(tag => typeof tag === "string" && tag.startsWith("source:")).map(tag => tag.slice(7)).filter(tag => SOURCES.includes(tag)))];
  if (sourceTags.length) {
    if (next.sources !== undefined) {
      if (!Array.isArray(next.sources) || next.sources.some(source => !sourceTags.includes(source))) {
        throw new Error("Requested sources are outside this conversation scope");
      }
    } else {
      next.sources = sourceTags;
    }
  }
  const workspaceTags = [...new Set(tags.filter(tag => typeof tag === "string" && tag.startsWith("workspace:")).map(tag => tag.slice(10)))];
  if (workspaceTags.length === 1) {
    if (next.cwd !== undefined && next.cwd !== workspaceTags[0]) throw new Error("Requested workspace is outside this conversation scope");
    if (next.cwd === undefined) next.cwd = workspaceTags[0];
  }
  const projectTags = [...new Set(tags.filter(tag => typeof tag === "string" && tag.startsWith("project:")).map(tag => tag.slice(8)))];
  if (projectTags.length === 1) {
    if (next.project !== undefined && next.project !== projectTags[0]) throw new Error("Requested project is outside this conversation scope");
    if (next.project === undefined) next.project = projectTags[0];
  }
  return next;
}

/**
 * Create the `focus_week_evidence` tool definition for a Host tool registry.
 * `bound` is the same window/tag scope used by the history tools.
 */
export function createWeekEvidenceTool(source, { bound = null, scope, resultLimit = 12000, excludedSessions, context } = {}) {
  const evidence = createWeekEvidence({ source, excludeSessions: excludedSessions });
  return {
    name: "focus_week_evidence",
    description: "Build a deterministic weekly evidence pack from DSH, Codex and Claude Code history: per-workspace sessions, changed files, commands, failures, unfinished sessions, carry-over and coverage warnings. Read-only; makes no model calls. Use it before writing a weekly review, then use focus_read_session for exact quotes. Evidence is bounded; narrow with cwd/project/sources if needed.",
    parameters: {
      type: "object",
      properties: {
        week: { type: "string", description: "ISO week such as 2026-W52. Alternatively provide start and end." },
        start: { type: "string", description: "Inclusive ISO timestamp with Z or explicit UTC offset." },
        end: { type: "string", description: "Exclusive ISO timestamp with Z or explicit UTC offset." },
        timeZone: { type: "string", description: "IANA time zone used to resolve the week and local days, e.g. Asia/Shanghai. Defaults to UTC." },
        sources: { type: "array", items: { type: "string", enum: SOURCES }, description: "Sources to include. Defaults to all enabled sources, narrowed by this conversation's bound tags." },
        cwd: { type: "string", description: "Only sessions from this exact workspace path." },
        project: { type: "string", description: "Only sessions with this project name." },
      },
      additionalProperties: false,
    },
    output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
    timeoutMs: 60000,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted();
      const activeBound = typeof scope === "function" ? await scope() : bound;
      if (scope && !activeBound) throw new Error("Weekly review is not configured. Set up a weekly review schedule first.");
      const scoped = scopedArgs(args, activeBound);
      if (scoped.timeZone === undefined) scoped.timeZone = "UTC";
      const pack = await evidence(scoped, { signal: exec?.signal });
      exec?.signal?.throwIfAborted();
      if (activeBound) {
        const start = Date.parse(pack.period.start);
        const end = Date.parse(pack.period.end);
        const boundStart = activeBound.start ?? 0;
        if (start < boundStart || (activeBound.end != null && end > activeBound.end)) {
          throw new Error("That week lies outside the window this conversation may search");
        }
      }
      if (typeof context === "function") {
        const extra = await context(scoped, pack);
        if (extra) pack.previousReview = extra;
      }
      const text = JSON.stringify(pack);
      if (text.length > resultLimit) {
        throw new Error(`Evidence pack is too large for the result budget (${text.length} > ${resultLimit}). Narrow it with cwd, project or sources.`);
      }
      return text;
    },
  };
}
