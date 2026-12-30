// Deterministic weekly evidence pack for the weekly-review workflow.
//
// This module only reads the existing cross-source context records and folds
// them into one fixed-shape, cited fact sheet. It never calls a model. The
// The Schedule prompt uses the pack to write the narrative, while counts,
// files, commands, failures, coverage and unfinished sessions stay reproducible.

import { isPersonal, projectOf, rangeStats, sliceRecord } from "./context-records.mjs";

const SOURCES = ["dsh", "codex", "claude"];
const DAY = 86400000;
const ISO_TIMESTAMP = /T.*(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_SESSIONS = 200;
const MAX_FILES = 120;
const MAX_COMMANDS = 120;
const MAX_TODOS = 50;
const MAX_CARRY_OVER = 50;
const MAX_WARNINGS = 20;
const VERIFICATION = /\b(?:npm|pnpm|yarn|bun|pytest|vitest|jest|mocha|playwright|cypress|cargo|go|dotnet|mvn|gradle|make|cmake|tsc|eslint|ruff|mypy|test|tests|build|lint|typecheck|check)\b/i;

function formatterFor(timeZone) {
  if (typeof timeZone !== "string" || !timeZone) throw new Error("Invalid timeZone");
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
  } catch {
    throw new Error(`Invalid timeZone: ${timeZone}`);
  }
}

function wallParts(ms, formatter) {
  const values = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  const hour = Number(values.hour);
  return {
    year: Number(values.year), month: Number(values.month), day: Number(values.day),
    hour: hour === 24 ? 0 : hour, minute: Number(values.minute), second: Number(values.second),
  };
}

function zonedMidnight(year, month, day, formatter) {
  const target = Date.UTC(year, month - 1, day, 0, 0, 0);
  let stamp = target;
  for (let i = 0; i < 4; i++) {
    const wall = wallParts(stamp, formatter);
    const represented = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
    const next = target - (represented - stamp);
    if (next === stamp) break;
    stamp = next;
  }
  return stamp;
}

function isoWeekOfUtcDate(stamp) {
  const date = new Date(stamp);
  const weekday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - weekday + 3);
  const isoYear = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const firstWeekday = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstWeekday + 3);
  const week = 1 + Math.round((date.getTime() - firstThursday.getTime()) / (7 * DAY));
  return { year: isoYear, week };
}

/** ISO week key for an instant in the given IANA time zone. */
export function isoWeekKeyAt(stamp, timeZone = "UTC") {
  const formatter = formatterFor(timeZone);
  const wall = wallParts(stamp, formatter);
  const { year, week } = isoWeekOfUtcDate(Date.UTC(wall.year, wall.month - 1, wall.day));
  return `${year}-W${pad(week)}`;
}

function pad(value, width = 2) {
  return String(value).padStart(width, "0");
}

/** ISO week bounds in the given IANA time zone. Week runs Monday 00:00 to next Monday 00:00. */
export function isoWeekRange(week, timeZone = "UTC") {
  const formatter = formatterFor(timeZone);
  const match = /^(\d{4})-W(\d{2})$/.exec(String(week ?? ""));
  if (!match) throw new Error("Invalid ISO week; expected YYYY-Www");
  const year = Number(match[1]);
  const number = Number(match[2]);
  if (number < 1 || number > 53) throw new Error("Invalid ISO week number");
  const january4 = Date.UTC(year, 0, 4);
  const firstWeekday = (new Date(january4).getUTCDay() + 6) % 7;
  const monday = january4 - firstWeekday * DAY + (number - 1) * 7 * DAY;
  const actual = isoWeekOfUtcDate(monday + 3 * DAY);
  if (actual.year !== year || actual.week !== number) throw new Error(`Invalid ISO week: ${week}`);
  const startDate = new Date(monday);
  const endDate = new Date(monday + 7 * DAY);
  return {
    week: `${year}-W${pad(number)}`,
    timeZone,
    start: zonedMidnight(startDate.getUTCFullYear(), startDate.getUTCMonth() + 1, startDate.getUTCDate(), formatter),
    end: zonedMidnight(endDate.getUTCFullYear(), endDate.getUTCMonth() + 1, endDate.getUTCDate(), formatter),
  };
}

function previousWeekOf(range, timeZone, formatter) {
  if (!range.week) {
    const span = range.end - range.start;
    return { week: null, start: range.start - span, end: range.start, timeZone };
  }
  const wall = wallParts(range.start, formatter);
  const previousMonday = Date.UTC(wall.year, wall.month - 1, wall.day - 7);
  const { year, week } = isoWeekOfUtcDate(previousMonday);
  return isoWeekRange(`${year}-W${pad(week)}`, timeZone);
}

function zonedDate(stamp, formatter) {
  const wall = wallParts(stamp, formatter);
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}`;
}

function parseInput(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected an argument object");
  const allowed = ["week", "start", "end", "timeZone", "sources", "cwd", "project"];
  for (const key of Object.keys(args)) if (!allowed.includes(key)) throw new Error(`Unknown argument: ${key}`);
  const timeZone = args.timeZone === undefined ? "UTC" : args.timeZone;
  const formatter = formatterFor(timeZone);
  const hasWeek = args.week !== undefined;
  const hasStart = args.start !== undefined;
  const hasEnd = args.end !== undefined;
  if (hasWeek && (hasStart || hasEnd)) throw new Error("Use either week or start/end, not both");
  if (hasStart !== hasEnd) throw new Error("Both start and end are required");
  let range;
  if (hasWeek) {
    range = isoWeekRange(args.week, timeZone);
  } else if (hasStart) {
    const parse = value => {
      if (typeof value !== "string" || !ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) {
        throw new Error("start and end must be ISO timestamps with explicit timezone");
      }
      return Date.parse(value);
    };
    const start = parse(args.start);
    const end = parse(args.end);
    if (end <= start) throw new Error("end must be after start");
    if (end - start > 31 * DAY) throw new Error("Range is too large; at most 31 days");
    range = { week: null, start, end, timeZone };
  } else {
    throw new Error("Provide week or start/end");
  }
  const sources = args.sources === undefined ? [...SOURCES] : args.sources;
  if (!Array.isArray(sources) || !sources.length || sources.some(source => !SOURCES.includes(source))) throw new Error("Invalid sources");
  for (const key of ["cwd", "project"]) {
    if (args[key] !== undefined && (typeof args[key] !== "string" || args[key].length > 1000)) throw new Error(`${key} must be a string`);
  }
  return {
    range, formatter, timeZone,
    sources: [...new Set(sources)],
    cwd: args.cwd || "", project: args.project || "",
  };
}

function citationOf(slice) {
  return {
    sessionId: slice.id,
    source: slice.source,
    title: slice.title || "",
    firstAt: slice.firstAt,
    lastAt: slice.lastAt,
  };
}

function iso(stamp) {
  return new Date(stamp).toISOString();
}

/**
 * Create a week-evidence builder bound to one context source.
 * The returned function accepts `{ week | start+end, timeZone, sources, cwd, project }`.
 */
export function createWeekEvidence({ source, excludeSessions } = {}) {
  if (!source?.records) throw new Error("Week evidence needs a context source");

  return async function build(args = {}, { signal } = {}) {
    const input = parseInput(args);
    signal?.throwIfAborted();
    const { range, formatter, timeZone, sources, cwd, project } = input;
    const previous = previousWeekOf(range, timeZone, formatter);
    const localDate = stamp => zonedDate(stamp, formatter);
    const records = await source.records({ since: Math.min(range.start, previous.start), sources, signal });
    signal?.throwIfAborted();
    const excluded = new Set((await excludeSessions?.()) ?? []);

    const entries = [];
    for (const record of records ?? []) {
      signal?.throwIfAborted();
      if (excluded.has(record.id)) continue;
      const recordSource = record.source ?? "dsh";
      if (!sources.includes(recordSource) || !isPersonal(record)) continue;
      if (cwd && record.cwd !== cwd) continue;
      if (project && record.project !== project) continue;
      const current = sliceRecord(record, range, localDate);
      const prior = sliceRecord(record, previous, localDate);
      if (current || prior) entries.push({ record, current, prior });
    }

    const warnings = [];
    try {
      for (const warning of source.errors?.() ?? []) if (warning) warnings.push(String(warning));
    } catch { /* coverage warnings are best effort; facts still return */ }
    let truncated = false;

    const currentEntries = entries.filter(entry => entry.current)
      .sort((a, b) => (b.current.lastAt ?? 0) - (a.current.lastAt ?? 0) || String(a.current.id).localeCompare(String(b.current.id)));
    const included = currentEntries.slice(0, MAX_SESSIONS);
    if (currentEntries.length > included.length) {
      truncated = true;
      warnings.push(`Only the newest ${MAX_SESSIONS} of ${currentEntries.length} sessions are included`);
    }
    const slices = included.map(entry => entry.current);
    const stats = { ...rangeStats(currentEntries.map(entry => entry.current)) };

    const grouped = new Map();
    for (const entry of included) {
      const slice = entry.current;
      const workspace = slice.cwd || entry.record.cwd || "";
      const name = slice.project || projectOf(workspace) || "(unknown)";
      const key = workspace ? `workspace:${workspace}` : `project:${name}`;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = {
          id: key, name, cwd: workspace, sessions: [], citations: [],
          files: new Set(), commands: new Set(), verifications: new Set(), todos: new Set(),
          failedCalls: 0, unfinishedSessions: 0,
        };
        grouped.set(key, bucket);
      }
      const session = {
        id: slice.id, source: slice.source, title: slice.title || "",
        project: name, cwd: workspace,
        turns: slice.turns, calls: slice.calls, failed: slice.failed,
        firstAt: slice.firstAt, lastAt: slice.lastAt,
        unfinished: !!slice.unfinished, endReason: slice.endReason ?? null,
      };
      bucket.sessions.push(session);
      bucket.citations.push(citationOf(slice));
      for (const file of slice.files ?? []) bucket.files.add(file);
      for (const command of slice.commands ?? []) {
        bucket.commands.add(command);
        if (VERIFICATION.test(command)) bucket.verifications.add(command);
      }
      bucket.failedCalls += slice.failed ?? 0;
      if (slice.unfinished || slice.open) bucket.unfinishedSessions += 1;
      for (const todo of slice.todos ?? []) {
        if (todo && typeof todo.content === "string" && todo.status !== "completed") bucket.todos.add(todo.content);
      }
    }

    const projects = [...grouped.values()]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map(bucket => {
        const files = [...bucket.files].sort();
        const commands = [...bucket.commands].sort();
        const todos = [...bucket.todos].sort();
        if (files.length > MAX_FILES || commands.length > MAX_COMMANDS || todos.length > MAX_TODOS) truncated = true;
        return {
          id: bucket.id,
          name: bucket.name,
          cwd: bucket.cwd,
          sessions: bucket.sessions.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || a.id.localeCompare(b.id)),
          facts: {
            filesChanged: files.slice(0, MAX_FILES),
            commandsRun: commands.slice(0, MAX_COMMANDS),
            verificationCommands: [...bucket.verifications].sort().slice(0, MAX_COMMANDS),
            failedCalls: bucket.failedCalls,
            unfinishedSessions: bucket.unfinishedSessions,
            openTodos: todos.slice(0, MAX_TODOS),
          },
          citations: bucket.citations,
        };
      });

    const currentIds = new Set(currentEntries.map(entry => entry.record.id));
    const carryOver = [];
    const previousEntries = entries.filter(entry => entry.prior)
      .sort((a, b) => (b.prior.lastAt ?? 0) - (a.prior.lastAt ?? 0) || String(a.prior.id).localeCompare(String(b.prior.id)));
    for (const entry of previousEntries) {
      const slice = entry.prior;
      if (!(slice.unfinished || slice.open)) continue;
      if (carryOver.length >= MAX_CARRY_OVER) { truncated = true; warnings.push(`Only the newest ${MAX_CARRY_OVER} carry-over items are included`); break; }
      const text = (slice.title || entry.record.fallbackTitle || slice.requests?.at(-1)?.text || "").replace(/\s+/g, " ").trim().slice(0, 240);
      carryOver.push({
        text: text || "(unfinished session)",
        fromWeek: previous.week,
        fromPeriod: { start: iso(previous.start), end: iso(previous.end) },
        status: currentIds.has(entry.record.id) ? "progress" : "unknown",
        citations: [citationOf(slice)],
      });
    }

    const uniqueFiles = new Set();
    for (const slice of slices) for (const file of slice.files ?? []) uniqueFiles.add(file);
    stats.uniqueFiles = uniqueFiles.size;
    const sourceStatus = sources.map(id => ({
      id,
      status: warnings.some(warning => warning.startsWith(`${id}:`) || warning.includes(`${id}:`)) ? "partial" : "ok",
    }));
    const visibleWarnings = warnings.slice(0, MAX_WARNINGS);
    return {
      period: { week: range.week, start: iso(range.start), end: iso(range.end), timeZone },
      coverage: { complete: warnings.length === 0 && !truncated, sources: sourceStatus, warnings: visibleWarnings },
      stats,
      projects,
      carryOver,
      truncated,
      warnings: visibleWarnings,
    };
  };
}
