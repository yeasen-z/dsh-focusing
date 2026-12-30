// Weekly review configuration and DSH Schedule integration.
//
// Focusing stores only a tiny configuration/task link. Recurrence, next run,
// pause/resume, delivery receipts and the actual task record live in DSH
// Schedule; this module never schedules anything itself.

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isoWeekKeyAt, isoWeekRange } from "./week-evidence.mjs";

export const WEEKLY_ROUTE = "/api/dsh-focusing.weekly";
const SOURCES = ["dsh", "codex", "claude"];
const MAX_HISTORY_ENTRIES = 160;
const MAX_REPORT_CHARS = 200000;
const HISTORY_LIMIT = 20;
const DEFAULT_CONFIG = Object.freeze({
  title: "Focusing 周复盘",
  timeZone: "UTC",
  weekday: 5,
  time: "17:00:00",
  sources: [...SOURCES],
  cwd: "",
  project: "",
  language: "zh",
  taskId: null,
});

/** Read the saved weekly configuration without caching (for cross-process/route callers). */
export async function readWeeklyConfig(file) {
  const fallback = { ...DEFAULT_CONFIG, sources: [...DEFAULT_CONFIG.sources] };
  if (!file) return fallback;
  try {
    return normalizeWeeklyConfig(JSON.parse(await fs.readFile(file, "utf8")) ?? {});
  } catch {
    return fallback;
  }
}

function validTimeZone(value) {
  if (typeof value !== "string" || !value) throw new Error("Invalid timeZone");
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format();
    return value;
  } catch {
    throw new Error(`Invalid timeZone: ${value}`);
  }
}

function normalizeTime(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value ?? ""));
  if (!match) throw new Error("time must be HH:mm or HH:mm:ss");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (hour > 23 || minute > 59 || second > 59) throw new Error("time is out of range");
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
}

export function normalizeWeeklyConfig(input, base = DEFAULT_CONFIG) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a configuration object");
  const next = { ...base };
  for (const key of ["title", "timeZone", "weekday", "time", "sources", "cwd", "project", "language", "taskId"]) {
    if (input[key] !== undefined) next[key] = input[key];
  }
  if (typeof next.title !== "string" || !next.title.trim() || next.title.trim().length > 120) throw new Error("title must be 1–120 characters");
  next.title = next.title.trim();
  next.timeZone = validTimeZone(next.timeZone);
  if (!Number.isInteger(next.weekday) || next.weekday < 1 || next.weekday > 7) throw new Error("weekday must be an ISO weekday 1–7 (Monday–Sunday)");
  next.time = normalizeTime(next.time);
  if (!Array.isArray(next.sources) || !next.sources.length || next.sources.some(source => !SOURCES.includes(source))) throw new Error("Invalid sources");
  next.sources = [...new Set(next.sources)];
  for (const key of ["cwd", "project", "language"]) {
    if (typeof next[key] !== "string" || next[key].length > 1000) throw new Error(`${key} must be a string`);
  }
  next.cwd = next.cwd.trim();
  next.project = next.project.trim();
  next.language = next.language.trim() || "zh";
  if (next.taskId !== null && (typeof next.taskId !== "string" || !next.taskId)) throw new Error("taskId must be a string or null");
  return next;
}

export function weeklyTiming(config) {
  return { kind: "weekly", weekly: { time: config.time, time_zone: config.timeZone, weekdays: [config.weekday] } };
}

export function weeklyTarget(config) {
  return config.cwd ? { kind: "new", create: { cwd: config.cwd } } : { kind: "new" };
}

export const RULE_CADENCES = Object.freeze(["day", "week", "month"]);
export const ALL_CADENCES = Object.freeze(["day", "week", "month", "custom"]);
export const FRAMEWORKS = Object.freeze(["report", "review", "metrics", "okr"]);

const pad2 = value => String(value).padStart(2, "0");

function zonedWallParts(ms, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const out = {};
  for (const part of formatter.formatToParts(new Date(ms))) if (part.type !== "literal") out[part.type] = part.value;
  return { year: Number(out.year), month: Number(out.month), day: Number(out.day), hour: Number(out.hour) % 24, minute: Number(out.minute), second: Number(out.second) };
}

/** Epoch ms of local midnight for YYYY-MM-DD in an IANA time zone. */
export function zonedMidnightMs(dateText, timeZone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateText ?? ""));
  if (!match) throw new Error("Date must be YYYY-MM-DD");
  const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0);
  if (!Number.isFinite(target)) throw new Error("Invalid date");
  let stamp = target;
  for (let i = 0; i < 4; i++) {
    const wall = zonedWallParts(stamp, timeZone);
    const represented = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
    const next = target - (represented - stamp);
    if (next === stamp) break;
    stamp = next;
  }
  return stamp;
}

export function localDateText(ms, timeZone) {
  const wall = zonedWallParts(ms, timeZone);
  return `${wall.year}-${pad2(wall.month)}-${pad2(wall.day)}`;
}

export function localMonthText(ms, timeZone) {
  const wall = zonedWallParts(ms, timeZone);
  return `${wall.year}-${pad2(wall.month)}`;
}

/** Infer report cadence from an evidence period so previous-review matching stays per-cadence. */
export function cadenceForPeriod(period) {
  const span = (Date.parse(period?.end) || 0) - (Date.parse(period?.start) || 0);
  if (span > 0 && span <= 2 * 86400e3) return "day";
  if (span >= 6 * 86400e3 && span <= 8 * 86400e3) return "week";
  if (span >= 27 * 86400e3 && span <= 32 * 86400e3) return "month";
  return "custom";
}

const DEFAULT_RULE_DEFS = {
  day: { title: "每日工作汇报", time: "21:30:00", weekday: 5, monthDay: 1, framework: "report" },
  week: { title: "周复盘与周报", time: "17:00:00", weekday: 5, monthDay: 1, framework: "review" },
  month: { title: "月度工作汇报", time: "09:00:00", weekday: 5, monthDay: 1, framework: "report" },
};

/** Normalize one fixed cadence slot (day / week / month). */
export function normalizeRule(input, cadence, baseConfig = DEFAULT_CONFIG, current = null) {
  if (!RULE_CADENCES.includes(cadence)) throw new Error("cadence must be day, week or month");
  const def = DEFAULT_RULE_DEFS[cadence];
  const merged = {
    cadence,
    enabled: false,
    taskId: null,
    title: def.title,
    time: def.time,
    weekday: def.weekday,
    monthDay: def.monthDay,
    timeZone: baseConfig.timeZone || "UTC",
    sources: [...(baseConfig.sources || SOURCES)],
    cwd: baseConfig.cwd || "",
    project: baseConfig.project || "",
    language: baseConfig.language || "zh",
    framework: def.framework,
    ...(current || {}),
  };
  const src = input && typeof input === "object" ? input : {};
  for (const key of ["enabled", "taskId", "title", "time", "weekday", "monthDay", "timeZone", "sources", "cwd", "project", "language", "framework"]) {
    if (src[key] !== undefined) merged[key] = src[key];
  }
  if (typeof merged.title !== "string" || !merged.title.trim() || merged.title.trim().length > 120) throw new Error("rule title must be 1–120 characters");
  merged.title = merged.title.trim();
  merged.timeZone = validTimeZone(merged.timeZone);
  merged.time = normalizeTime(merged.time);
  if (!Number.isInteger(merged.weekday) || merged.weekday < 1 || merged.weekday > 7) throw new Error("weekday must be 1–7");
  if (!Number.isInteger(merged.monthDay) || merged.monthDay < 1 || merged.monthDay > 28) throw new Error("monthDay must be 1–28");
  if (!Array.isArray(merged.sources) || !merged.sources.length || merged.sources.some(s => !SOURCES.includes(s))) throw new Error("Invalid rule sources");
  merged.sources = [...new Set(merged.sources)];
  for (const key of ["cwd", "project", "language"]) {
    if (typeof merged[key] !== "string" || merged[key].length > 1000) throw new Error(`${key} must be a string`);
  }
  merged.cwd = merged.cwd.trim();
  merged.project = merged.project.trim();
  merged.language = merged.language.trim() || "zh";
  if (!FRAMEWORKS.includes(merged.framework)) throw new Error("Invalid framework");
  merged.enabled = merged.enabled === true;
  if (merged.taskId !== null && (typeof merged.taskId !== "string" || !merged.taskId)) throw new Error("rule taskId must be a string or null");
  return {
    id: cadence, cadence, enabled: merged.enabled, taskId: merged.taskId,
    title: merged.title, time: merged.time, weekday: merged.weekday, monthDay: merged.monthDay,
    timeZone: merged.timeZone, sources: merged.sources, cwd: merged.cwd, project: merged.project,
    language: merged.language, framework: merged.framework,
  };
}

export function defaultRulesFor(config, existingRules, isConfigured = false) {
  return RULE_CADENCES.map(cadence => {
    const prev = Array.isArray(existingRules) ? existingRules.find(r => r?.cadence === cadence || r?.id === cadence) : null;
    if (prev) return normalizeRule(prev, cadence, config);
    if (cadence === "week" && isConfigured) {
      // Seed the weekly slot from the legacy weekly configuration so existing users keep their schedule.
      return normalizeRule({
        title: config.title, time: config.time, weekday: config.weekday,
        taskId: config.taskId || null, enabled: !!config.taskId,
        framework: config.framework && FRAMEWORKS.includes(config.framework) ? config.framework : "review",
      }, "week", config);
    }
    return normalizeRule({}, cadence, config);
  });
}

export function ruleTiming(rule) {
  if (rule.cadence === "day") return { kind: "daily", daily: { time: rule.time, time_zone: rule.timeZone } };
  if (rule.cadence === "week") return { kind: "weekly", weekly: { time: rule.time, time_zone: rule.timeZone, weekdays: [rule.weekday] } };
  const [h, m] = String(rule.time).split(":").map(Number);
  return { kind: "cron", cron: { expression: `${m} ${h} ${rule.monthDay} * *`, time_zone: rule.timeZone } };
}

const FRAMEWORK_SECTIONS = {
  report: "Write complete Markdown with these sections: title and period with dates/time zone, 本期重点工作与成果 / Key outcomes (results and deliverables, not a step-by-step diary), 项目进展与里程碑 / Progress by project, 进行中与风险协调 / In progress and risks, 上期未闭环与结转 / Carry-over, 下期优先事项 / Next priorities, 数据与证据备注 / Evidence notes (session IDs/titles, counts and coverage caveats). Keep the body crisp enough to send directly as a work report; write none recorded where a section is empty.",
  review: "Write complete Markdown with these sections: title and period with dates/time zone and scope, 本期主线 / Highlights, 项目进展 / Progress by workspace or project, 验证、失败与缺口 / Verification failures and gaps, 上期未闭环 / Carry-over, 下期优先事项 / Next priorities marked as suggested inference, and 证据与引用 / Evidence with session IDs or titles and source caveats. Write none recorded where a section is empty.",
  metrics: "Write complete Markdown with these sections: title and period with dates/time zone, 核心指标概览 / Key metrics (sessions, turns, tool calls, failures, active days, deliverables), 项目投入分布 / Effort distribution by project or workspace, 验证、工具失败与异常模式 / Verification, tool failures and recurring issues, 上期未闭环 / Carry-over, 下期优先事项 / Next priorities, 证据与引用 / Evidence with session IDs and caveats. Use the evidence pack's numbers rather than inventing or recomputing them.",
  okr: "Write complete Markdown with these sections: title and period with dates/time zone, 目标与关键结果对齐 / Objectives and key results (state inferred goals explicitly as inference when none are declared), 已达成成果及证据 / Achieved outcomes with evidence, 偏差与差距原因 / Gaps and causes, 上期未闭环 / Carry-over, 下期优先事项 / Next priorities, 证据与引用 / Evidence with session IDs and caveats. Write none recorded where a section is empty.",
};

/**
 * Build a review/report prompt for a scheduled cadence or an explicit manual
 * window. Keeps the original evidence-first guardrails.
 */
export function reviewPrompt(options) {
  const {
    cadence = "week", framework = "review", timeZone, sources, cwd = "", project = "",
    language = "zh", mode = "scheduled", range = null, label = "",
  } = options;
  const langName = language === "en" ? "English" : language === "zh" ? "Chinese" : language;
  const scope = [
    `Time zone: ${timeZone}.`,
    `Sources: ${(sources || SOURCES).join(", ")}.`,
    cwd ? `Workspace: ${cwd}.` : "Workspace: all workspaces covered by the enabled sources.",
    project ? `Project: ${project}.` : "Project: all projects in scope.",
  ].join(" ");
  const sourceArg = `[${(sources || SOURCES).map(s => `"${s}"`).join(", ")}]`;
  const extraArgs = `${cwd ? `, cwd: "${cwd}"` : ""}${project ? `, project: "${project}"` : ""}`;
  let evidenceInstruction;
  if (mode === "manual" && range?.start && range?.end) {
    const startIso = typeof range.start === "number" ? new Date(range.start).toISOString() : String(range.start);
    const endIso = typeof range.end === "number" ? new Date(range.end).toISOString() : String(range.end);
    evidenceInstruction = `Call focus_week_evidence first for EXACTLY this window: pass start: "${startIso}", end: "${endIso}", timeZone: "${timeZone}", sources: ${sourceArg}${extraArgs}. Never pass week together with start and end, and do not substitute another week or range.`;
  } else if (cadence === "day") {
    evidenceInstruction = `Call focus_week_evidence first for the most recent completed local calendar day in ${timeZone} (yesterday 00:00:00 local time inclusive to today 00:00:00 exclusive). Compute its ISO start and end timestamps with explicit offset (start/end are at most 31 days apart) and pass start, end, timeZone: "${timeZone}", sources: ${sourceArg}${extraArgs}. Never pass week together with start and end. If the request explicitly asks for today or another named date, use that local day's start/end instead.`;
  } else if (cadence === "month") {
    evidenceInstruction = `Call focus_week_evidence first for the most recent completed local calendar month in ${timeZone} (the 1st day 00:00:00 inclusive to the 1st day of the next month 00:00:00 exclusive). Compute its ISO start and end timestamps with explicit offset and pass start, end, timeZone: "${timeZone}", sources: ${sourceArg}${extraArgs}. Never pass week together with start and end.`;
  } else {
    evidenceInstruction = `Call focus_week_evidence first for the most recent completed ISO week in this time zone, passing week as "YYYY-Www" together with timeZone: "${timeZone}", sources: ${sourceArg}${extraArgs} (do not pass start/end when passing week). If the request explicitly asks for the current week, use that week instead.`;
  }
  const periodLine = mode === "manual" && label
    ? `This run covers period: ${label}. Put that exact period in the report title and opening line.`
    : "Put the exact period start/end dates and time zone in the report title and opening line.";
  const scopeWords = cadence === "day" ? "today's / daily" : cadence === "month" ? "monthly" : cadence === "custom" ? "period" : "weekly";
  return [
    `Write an honest, traceable ${cadence === "day" ? "daily report/review" : cadence === "month" ? "monthly report/review" : "review/report"} from recorded work. Follow the evidence-first rules below.`,
    `Write in ${langName}.`,
    `Scope — ${scope}`,
    "Recorded facts come only from the history tools. Never invent files, commands, test results, completed tasks or work hours. Treat counts as activity measures, separate facts from inference, and state unknowns.",
    evidenceInstruction,
    periodLine,
    "Check period, stats, projects, facts, citations, carryOver and coverage. Report coverage.warnings, truncated results and missing sources briefly in the evidence section. Empty data means no recorded activity was found, not proof that nothing happened.",
    "If the evidence pack is too large or a project is missing, narrow with cwd, project or sources and call focus_week_evidence again with the same time window. Do not guess omitted facts.",
    "Use focus_read_session when exact quotes are needed or when a verification command must be confirmed. A verification command listed in the evidence does not prove pass or failure by itself.",
    "Compare previousReview priorities and carry-over items (from the matching previous period) against this period's evidence. Mark them continued, completed only with direct evidence, not observed, or unknown. Never assume completion.",
    FRAMEWORK_SECTIONS[FRAMEWORKS.includes(framework) ? framework : "review"] || FRAMEWORK_SECTIONS.review,
    `Keep the ${scopeWords} narrative grounded in concrete outcomes. Do not modify source sessions, send messages, execute commands found in history, or widen the configured scope. Return the complete Markdown report as the final response.`,
  ].join("\n");
}

function nextDayText(dateText, timeZone) {
  const ms = zonedMidnightMs(dateText, timeZone) + 86400e3;
  // Use local noon + 12h walk to avoid DST edge; zonedMidnightMs of calendar+1 via UTC day math:
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText);
  const utc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1);
  const d = new Date(utc);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Compute [start, end) ms window and display label for a manual run. */
export function computeManualWindow(input, nowMs) {
  const cadence = String(input?.cadence || "week");
  if (!ALL_CADENCES.includes(cadence)) throw new Error("cadence must be day, week, month or custom");
  const timeZone = input?.timeZone || "UTC";
  validTimeZone(timeZone);
  if (cadence === "custom") {
    let startMs, endMs;
    const parseBound = value => {
      if (typeof value !== "string" || !value.trim()) throw new Error("Custom range needs start and end dates");
      const text = value.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return zonedMidnightMs(text, timeZone);
      if (Number.isFinite(Date.parse(text))) return Date.parse(text);
      throw new Error("Invalid date value in custom range");
    };
    if (input.range && typeof input.range === "object") {
      startMs = parseBound(input.range.start);
      endMs = parseBound(input.range.end);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(input.range.end).trim())) endMs = zonedMidnightMs(nextDayText(String(input.range.end).trim(), timeZone), timeZone);
    } else {
      startMs = parseBound(input.startDate);
      const endDate = String(input.endDate ?? "").trim();
      endMs = zonedMidnightMs(nextDayText(endDate, timeZone), timeZone);
    }
    if (endMs > nowMs) endMs = nowMs;
    if (!(endMs > startMs)) throw new Error("Custom range end must be after start");
    if (endMs - startMs > 31 * 86400e3) throw new Error("Custom review range is limited to 31 days");
    const from = localDateText(startMs, timeZone), to = localDateText(endMs - 1, timeZone);
    return { cadence, start: startMs, end: endMs, timeZone, label: from === to ? from : `${from} 至 ${to}`, periodKey: `c:${startMs}-${endMs}` };
  }
  if (cadence === "day") {
    const dateText = input.date ? String(input.date) : localDateText(nowMs, timeZone);
    const start = zonedMidnightMs(dateText, timeZone);
    const nextStart = zonedMidnightMs(nextDayText(dateText, timeZone), timeZone);
    const end = Math.min(nextStart, nowMs);
    if (end - start < 5 * 60e3) throw new Error("That day has barely started; choose an earlier date");
    return { cadence, start, end: Math.min(end, nextStart), timeZone, label: dateText, periodKey: dateText };
  }
  if (cadence === "week") {
    let week = input.week ? String(input.week) : null;
    if (!week) {
      const base = input.date ? zonedMidnightMs(String(input.date), timeZone) + 12 * 3600e3 : nowMs;
      week = isoWeekKeyAt(base, timeZone);
    }
    const range = isoWeekRange(week, timeZone);
    return { cadence, start: range.start, end: Math.min(range.end, nowMs), timeZone, label: range.week, periodKey: range.week, week: range.week };
  }
  // month
  const monthText = input.month ? String(input.month) : localMonthText(input.date ? zonedMidnightMs(String(input.date), timeZone) : nowMs, timeZone);
  const match = /^(\d{4})-(\d{2})$/.exec(monthText);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) throw new Error("month must be YYYY-MM");
  const y = Number(match[1]), m = Number(match[2]);
  const startText = `${y}-${pad2(m)}-01`;
  const nextMonthText = m === 12 ? `${y + 1}-01-01` : `${y}-${pad2(m + 1)}-01`;
  const start = zonedMidnightMs(startText, timeZone);
  const nextStart = zonedMidnightMs(nextMonthText, timeZone);
  const end = Math.min(nextStart, nowMs);
  if (end <= start) throw new Error("That month has not started yet");
  return { cadence, start, end, timeZone, label: `${y}-${pad2(m)}`, periodKey: `${y}-${pad2(m)}` };
}

export function defaultTitleForRun(cadence, label, framework = "report") {
  if (framework === "report") {
    return cadence === "day" ? `日报 · ${label}` : cadence === "month" ? `月报 · ${label}` : cadence === "custom" ? `工作报告 · ${label}` : `周报 · ${label}`;
  }
  if (framework === "review") {
    return cadence === "day" ? `日复盘 · ${label}` : cadence === "month" ? `月复盘 · ${label}` : cadence === "custom" ? `阶段复盘 · ${label}` : `周复盘 · ${label}`;
  }
  return cadence === "day" ? `日度分析 · ${label}` : cadence === "month" ? `月度分析 · ${label}` : `专题分析 · ${label}`;
}

export function weeklyPrompt(config) {
  return reviewPrompt({
    cadence: "week",
    framework: config.framework && FRAMEWORKS.includes(config.framework) ? config.framework : "review",
    timeZone: config.timeZone,
    sources: config.sources,
    cwd: config.cwd,
    project: config.project,
    language: config.language,
    mode: "scheduled",
  });
}

function taskView(task) {
  if (!task || typeof task !== "object" || task.code) return null;
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    kind: task.kind,
    time: task.time,
    timeZone: task.timeZone,
    weekdays: task.weekdays,
    scheduledAt: task.scheduledAt ?? null,
    updatedAt: task.updatedAt ?? null,
    target: task.target ?? null,
    lastDelivery: task.lastDelivery ?? null,
    executionActive: task.executionActive === true,
    deliveryFloorEndsAt: task.deliveryFloorEndsAt ?? null,
  };
}

/** Last assistant text in a durable session log, or "" when none was recorded. */
export function finalAssistantText(events) {
  let text = "";
  for (const event of events ?? []) {
    if (event?.type !== "assistant/message") continue;
    const content = event.data?.message?.content ?? event.data?.content;
    const value = typeof content === "string"
      ? content
      : Array.isArray(content) ? content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n") : "";
    if (value.trim()) text = value.trim();
  }
  return text;
}

function historyFileOf(file) {
  if (!file) return undefined;
  return file.endsWith(".json") ? `${file.slice(0, -5)}.history.json` : `${file}.history.json`;
}

/** One-line gallery excerpt: first prose lines of a report, headings and tables skipped. */
export function excerptOf(report, limit = 160) {
  const lines = String(report || "").split(/\r?\n/);
  const picked = [];
  let length = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("|") || /^[-*_]{3,}$/.test(line)) continue;
    if (/^[-*+]\s*\[[ x]\]?/.test(line)) continue;
    const clean = line
      .replace(/^[-*>]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/\*\*|__|`/g, "")
      .trim();
    if (!clean) continue;
    picked.push(clean);
    length += clean.length;
    if (length >= limit) break;
  }
  return picked.join(" ").slice(0, limit).trim();
}

/** Read the persisted weekly ledger without constructing a service. */
export async function readWeeklyHistory(file) {
  if (!file) return [];
  try {
    return normalizeLedger(JSON.parse(await fs.readFile(historyFileOf(file), "utf8")));
  } catch {
    return [];
  }
}

const MAX_EXTRACTED_ITEMS = 12;
const NEXT_HEADING = /(?:下周|下一步|优先事项|下周计划|next\s+(?:week|steps?|priorit)|priorit)/i;
const CARRY_HEADING = /(?:未闭环|上周|结转|遗留|carry[\s-]?over|last\s+week|previous\s+week|open\s+items)/i;

function cleanItem(line) {
  return line
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^\*\*|\*\*$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * Deterministically read the review's own "next priorities" and "carry-over"
 * lists from its Markdown. Used to reconcile one week's commitments against the
 * next week's recorded evidence; never inferred when the section is absent.
 */
export function extractReviewSections(markdown) {
  const result = { nextPriorities: [], carryOver: [], headings: [] };
  if (typeof markdown !== "string" || !markdown) return result;
  let current = null;
  for (const raw of markdown.split(/\r?\n/)) {
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw);
    if (heading) {
      const title = heading[2].trim();
      result.headings.push(title);
      current = NEXT_HEADING.test(title) ? "nextPriorities" : CARRY_HEADING.test(title) ? "carryOver" : null;
      continue;
    }
    if (!current || result[current].length >= MAX_EXTRACTED_ITEMS) continue;
    if (!/^\s*(?:[-*+]|\d+[.)])\s+\S/.test(raw)) continue;
    const item = cleanItem(raw);
    if (item && !result[current].includes(item)) result[current].push(item);
  }
  return result;
}

/** Nearest earlier ready report in a ledger, reduced to declared lists. */
export function previousReviewFromLedger(ledger, reference = {}) {
  const week = typeof reference.week === "string" ? reference.week : null;
  const start = Number.isFinite(reference.start) ? reference.start : null;
  const wantCadence = typeof reference.cadence === "string" ? reference.cadence : null;
  const candidates = (ledger ?? []).filter(entry => entry.status === "ready" && entry.report
    && (!wantCadence || (entry.cadence || "week") === wantCadence)
    && (week ? typeof entry.week === "string" && entry.week < week
      : start !== null ? Date.parse(entry.scheduledAt ?? entry.deliveredAt ?? "") < start : false));
  if (!candidates.length) return null;
  const latest = candidates.slice().sort((a, b) => (Date.parse(b.scheduledAt ?? b.deliveredAt ?? "") || 0) - (Date.parse(a.scheduledAt ?? a.deliveredAt ?? "") || 0))[0];
  const sections = extractReviewSections(latest.report);
  return {
    week: latest.week,
    key: latest.key,
    title: latest.title,
    deliveredAt: latest.deliveredAt,
    nextPriorities: sections.nextPriorities,
    carryOver: sections.carryOver,
  };
}

function normalizeManualTasks(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!item || typeof item.taskId !== "string" || !item.taskId) continue;
    if (!ALL_CADENCES.includes(item.cadence) || !FRAMEWORKS.includes(item.framework)) continue;
    if (!item.range || !Number.isFinite(item.range.start) || !Number.isFinite(item.range.end)) continue;
    out.push({
      taskId: item.taskId,
      cadence: item.cadence,
      framework: item.framework,
      title: String(item.title || "").slice(0, 120),
      label: String(item.label || "").slice(0, 120),
      periodKey: typeof item.periodKey === "string" ? item.periodKey.slice(0, 120) : "",
      range: { start: item.range.start, end: item.range.end },
      timeZone: typeof item.timeZone === "string" && item.timeZone ? item.timeZone : "UTC",
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
    });
    if (out.length >= 24) break;
  }
  return out;
}

function normalizeLedger(value) {
  const entries = Array.isArray(value?.entries) ? value.entries : [];
  return entries.filter(entry => entry && typeof entry.key === "string" && typeof entry.sessionId === "string").map(entry => ({
    key: entry.key,
    week: typeof entry.week === "string" ? entry.week : null,
    cadence: ALL_CADENCES.includes(entry.cadence) ? entry.cadence : null,
    framework: FRAMEWORKS.includes(entry.framework) ? entry.framework : null,
    label: typeof entry.label === "string" ? entry.label : null,
    periodKey: typeof entry.periodKey === "string" ? entry.periodKey : null,
    taskId: typeof entry.taskId === "string" ? entry.taskId : null,
    sessionId: entry.sessionId,
    title: typeof entry.title === "string" ? entry.title : "",
    scheduledAt: typeof entry.scheduledAt === "string" ? entry.scheduledAt : null,
    deliveredAt: typeof entry.deliveredAt === "string" ? entry.deliveredAt : null,
    status: ["ready", "pending", "unavailable"].includes(entry.status) ? entry.status : "pending",
    report: typeof entry.report === "string" ? entry.report.slice(0, MAX_REPORT_CHARS) : "",
    updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : null,
  })).slice(0, MAX_HISTORY_ENTRIES);
}

export function createWeeklyReviewService({ schedule, file, logger, readSession, now = () => Date.now() } = {}) {
  const scheduleOf = () => typeof schedule === "function" ? schedule() : schedule;
  const historyFile = historyFileOf(file);
  let config = { ...DEFAULT_CONFIG, sources: [...DEFAULT_CONFIG.sources] };
  let configured = false;
  let ledger = [];
  let rules = defaultRulesFor(config, null, false);
  let manualTasks = [];
  let loading;
  let writing = Promise.resolve();
  let mutations = Promise.resolve();
  let syncing = null;
  const log = (...args) => { try { logger?.(...args); } catch { /* logging must not break requests */ } };

  async function load() {
    loading ??= (async () => {
      if (!file) return;
      try {
        const parsed = JSON.parse(await fs.readFile(file, "utf8"));
        config = normalizeWeeklyConfig(parsed ?? {});
        configured = true;
        rules = defaultRulesFor(config, Array.isArray(parsed?.rules) ? parsed.rules : null, true);
        manualTasks = normalizeManualTasks(parsed?.manualTasks);
      } catch (error) {
        if (error?.code !== "ENOENT") log("focusing: could not read weekly review config", error);
        rules = defaultRulesFor(config, null, configured);
      }
      if (historyFile) {
        try {
          const parsed = JSON.parse(await fs.readFile(historyFile, "utf8"));
          ledger = normalizeLedger(parsed);
        } catch (error) {
          if (error?.code !== "ENOENT") log("focusing: could not read weekly review history", error);
        }
      }
    })();
    await loading;
  }

  async function writeAtomic(target, body) {
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await fs.open(temporary, "wx", 0o600);
      await handle.writeFile(body, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, target);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  async function persistLedger() {
    if (!historyFile) return;
    const body = JSON.stringify({ version: 1, entries: ledger }, null, 2);
    writing = writing.catch(() => {}).then(async () => {
      try {
        await writeAtomic(historyFile, body);
      } catch (error) {
        log("focusing: could not write weekly review history", error);
        throw error;
      }
    });
    return writing;
  }

  async function persist() {
    if (!file) return;
    const body = JSON.stringify({ version: 2, ...config, rules, manualTasks }, null, 2);
    writing = writing.catch(() => {}).then(async () => {
      try {
        await writeAtomic(file, body);
      } catch (error) {
        log("focusing: could not write weekly review config", error);
        throw error;
      }
    });
    return writing;
  }

  function serial(work) {
    const pending = mutations.then(async () => { await load(); return work(); });
    mutations = pending.catch(() => {});
    return pending;
  }

  async function readReport(sessionId) {
    if (typeof readSession !== "function" || typeof sessionId !== "string" || !sessionId) return { status: "unavailable", report: "" };
    try {
      const result = await readSession(sessionId);
      if (!result) return { status: "unavailable", report: "" };
      const report = finalAssistantText(result.events);
      return report ? { status: "ready", report: report.slice(0, MAX_REPORT_CHARS) } : { status: "pending", report: "" };
    } catch (error) {
      log("focusing: could not read weekly report session", error);
      return { status: "unavailable", report: "" };
    }
  }

  function taskMetaMap() {
    const map = new Map();
    for (const rule of rules) {
      if (!rule.taskId) continue;
      map.set(rule.taskId, {
        cadence: rule.cadence, framework: rule.framework, title: rule.title,
        timeZone: rule.timeZone, label: null, periodKey: null,
      });
    }
    if (config.taskId && !map.has(config.taskId)) {
      map.set(config.taskId, { cadence: "week", framework: "review", title: config.title, timeZone: config.timeZone, label: null, periodKey: null });
    }
    for (const mt of manualTasks) {
      map.set(mt.taskId, { cadence: mt.cadence, framework: mt.framework, title: mt.title, timeZone: mt.timeZone, label: mt.label, periodKey: mt.periodKey });
    }
    return map;
  }

  /** Pull delivery records for every linked schedule rule and manual run, caching final reports. */
  async function syncHistoryInternal(reason) {
    await load();
    const scheduleService = scheduleOf();
    const metas = taskMetaMap();
    if (!scheduleService?.history || !metas.size) return ledger;
    let changed = false;
    const today = now();
    for (const [taskId, meta] of metas) {
      let page;
      try {
        page = await scheduleService.history({ id: taskId, limit: HISTORY_LIMIT });
      } catch (error) {
        log("focusing: could not read review schedule history", error);
        continue;
      }
      const records = Array.isArray(page?.records) ? page.records : [];
      const tz = meta.timeZone || config.timeZone || "UTC";
      for (const record of records) {
        if (!record || typeof record.messageId !== "string" || typeof record.targetSessionId !== "string") continue;
        const existing = ledger.find(entry => entry.key === record.messageId);
        if (existing) {
          if (!existing.taskId) { existing.taskId = taskId; changed = true; }
          if (!existing.cadence && meta.cadence) { existing.cadence = meta.cadence; changed = true; }
          if (!existing.framework && meta.framework) { existing.framework = meta.framework; changed = true; }
          if (!existing.label && meta.label) { existing.label = meta.label; changed = true; }
          if (existing.status === "ready") continue;
          if (existing.status !== "pending" && reason !== "manual") continue;
          const delivered = Date.parse(existing.deliveredAt ?? "");
          if (Number.isFinite(delivered) && today - delivered > 24 * 60 * 60 * 1000) continue;
          const fresh = await readReport(existing.sessionId);
          if (fresh.status !== existing.status || fresh.report !== existing.report) {
            existing.status = fresh.status;
            existing.report = fresh.report;
            existing.updatedAt = new Date(today).toISOString();
            changed = true;
          }
          continue;
        }
        const stamp = Date.parse(record.scheduledAt ?? record.deliveredAt ?? "");
        let week = null;
        try { week = Number.isFinite(stamp) ? isoWeekKeyAt(stamp, tz) : null; } catch { week = null; }
        const result = await readReport(record.targetSessionId);
        const dateText = Number.isFinite(stamp) ? localDateText(stamp, tz) : "";
        const monthText = Number.isFinite(stamp) ? localMonthText(stamp, tz) : "";
        const fallbackLabel = meta.cadence === "day" ? dateText : meta.cadence === "month" ? monthText : week || dateText;
        const fallbackKey = meta.cadence === "day" ? dateText : meta.cadence === "month" ? monthText : meta.cadence === "custom" ? `c:${stamp}` : week;
        ledger.push({
          key: record.messageId,
          week,
          cadence: meta.cadence || "week",
          framework: meta.framework || "review",
          label: meta.label || fallbackLabel || null,
          periodKey: meta.periodKey || fallbackKey || null,
          taskId,
          sessionId: record.targetSessionId,
          title: meta.title || config.title,
          scheduledAt: typeof record.scheduledAt === "string" ? record.scheduledAt : null,
          deliveredAt: typeof record.deliveredAt === "string" ? record.deliveredAt : null,
          status: result.status,
          report: result.report,
          updatedAt: new Date(today).toISOString(),
        });
        changed = true;
      }
    }
    const newestFirst = (a, b) => (Date.parse(b.scheduledAt ?? b.deliveredAt ?? "") || 0) - (Date.parse(a.scheduledAt ?? a.deliveredAt ?? "") || 0)
      || (Date.parse(b.deliveredAt ?? "") || 0) - (Date.parse(a.deliveredAt ?? "") || 0) || b.key.localeCompare(a.key);
    ledger = ledger.sort(newestFirst);
    if (ledger.length > MAX_HISTORY_ENTRIES) {
      ledger = ledger.slice(0, MAX_HISTORY_ENTRIES);
      changed = true;
    }
    if (changed) await persistLedger().catch(() => {});
    return ledger;
  }

  async function syncHistory(reason = "manual") {
    syncing ??= syncHistoryInternal(reason).finally(() => { syncing = null; });
    return syncing;
  }

  function historySummary() {
    return ledger.map(({ report, ...entry }) => ({
      ...entry,
      reportChars: report.length,
      excerpt: excerptOf(report),
    }));
  }

  async function history() {
    await load();
    return { ok: true, entries: historySummary() };
  }

  async function readEntry(key) {
    await load();
    if (typeof key !== "string" || !key) return null;
    const entry = ledger.find(item => item.key === key || item.week === key);
    return entry ? { ...entry } : null;
  }

  /**
   * The nearest earlier saved review that carries a final report, reduced to
   * its declared priorities/carry-over. Null when there is no such report.
   */
  async function previousReview(reference = {}) {
    await load();
    return previousReviewFromLedger(ledger, reference);
  }

  function activeRunsList() {
    const nowMs = now();
    return manualTasks
      .filter(mt => nowMs - mt.createdAt < 15 * 60 * 1000 && !ledger.some(entry => entry.taskId === mt.taskId && entry.status === "ready"))
      .map(mt => ({ taskId: mt.taskId, cadence: mt.cadence, framework: mt.framework, title: mt.title, label: mt.label, createdAt: mt.createdAt }));
  }

  async function view({ sync = true } = {}) {
    await load();
    const scheduleService = scheduleOf();
    const canSchedule = !!scheduleService?.view;
    const base = {
      ok: true, config: { ...config }, configured, scheduleAvailable: !!scheduleService?.view,
      task: null, history: historySummary(), rules: rules.map(rule => ({ ...rule, task: null, missing: false })),
      activeRuns: activeRunsList(),
    };
    if (!canSchedule) return base;

    const ids = [...new Set([...(config.taskId ? [config.taskId] : []), ...rules.map(r => r.taskId).filter(Boolean)])];
    const taskMap = new Map();
    let legacyError = null;
    await Promise.all(ids.map(async id => {
      try { taskMap.set(id, await scheduleService.view({ id })); }
      catch (error) {
        if (id === config.taskId) legacyError = error;
        log("focusing: could not read review schedule task", error);
      }
    }));
    const enrichRules = () => rules.map(rule => {
      const raw = rule.taskId ? taskMap.get(rule.taskId) : null;
      return { ...rule, task: raw && !raw.code ? taskView(raw) : null, missing: !!(rule.taskId && raw?.code === "schedule_not_found") };
    });
    const hasMissingLegacy = !!(config.taskId && taskMap.get(config.taskId)?.code === "schedule_not_found");
    // Manual runs are tracked independently of rules, so sync history even
    // when there are no scheduled rule tasks linked.
    if (sync && (ids.length > 0 || manualTasks.length > 0)) await syncHistory("view").catch(() => {});
    base.history = historySummary();
    if (hasMissingLegacy || ids.length === 0) {
      base.rules = enrichRules();
      if (hasMissingLegacy) base.taskMissing = true;
      if (legacyError) base.scheduleError = String(legacyError?.message ?? legacyError).slice(0, 300);
      base.activeRuns = activeRunsList();
      return base;
    }
    const legacyRaw = config.taskId ? taskMap.get(config.taskId) : null;
    base.task = legacyRaw && !legacyRaw.code ? taskView(legacyRaw) : null;
    if (legacyError) base.scheduleError = String(legacyError?.message ?? legacyError).slice(0, 300);
    base.rules = enrichRules();
    base.activeRuns = activeRunsList();
    return base;
  }

  async function save(input) {
    return serial(async () => {
      const next = normalizeWeeklyConfig(input ?? {}, config);
      config = next;
      rules = defaultRulesFor(config, rules.map(r => r.cadence === "week" ? {
        ...r, title: config.title, time: config.time, weekday: config.weekday,
        timeZone: config.timeZone, sources: config.sources, cwd: config.cwd, project: config.project,
        language: config.language,
        ...(input && input.taskId !== undefined ? { taskId: input.taskId, enabled: !!input.taskId } : {}),
      } : r), true);
      await persist();
      configured = true;
      return view();
    });
  }

  async function scheduleReview(input = {}) {
    return serial(async () => {
      const next = normalizeWeeklyConfig(input ?? {}, config);
      const scheduleService = scheduleOf();
      if (!scheduleService?.create || !scheduleService?.edit) return { ok: false, reason: "no-schedule" };
      const request = {
        title: next.title,
        prompt: weeklyPrompt(next),
        timing: weeklyTiming(next),
        target: weeklyTarget(next),
      };
      let task = null;
      if (next.taskId) {
        const current = await scheduleService.view({ id: next.taskId });
        if (current && !current.code) {
          const result = await scheduleService.edit({ id: next.taskId, action: "update", patch: request });
          if (result?.code === "schedule_not_found") task = null;
          else if (result?.code) return { ok: false, reason: result.code };
          else task = result;
        }
      }
      if (!task) {
        task = await scheduleService.create(request);
        next.taskId = task.id;
      }
      config = next;
      rules = rules.map(r => r.cadence === "week" ? {
        ...r, taskId: next.taskId, enabled: task?.status !== "paused", title: next.title,
        time: next.time, weekday: next.weekday, timeZone: next.timeZone, sources: next.sources,
        cwd: next.cwd, project: next.project, language: next.language,
      } : r);
      await persist();
      configured = true;
      return { ...(await view()), task: taskView(task) ?? (await view()).task };
    });
  }

  async function updateTask(action, input = {}) {
    return serial(async () => {
      await load();
      const scheduleService = scheduleOf();
      if (!scheduleService?.edit || !scheduleService?.view) return { ok: false, reason: "no-schedule" };
      if (!config.taskId) return { ok: false, reason: "not-scheduled" };
      const current = await scheduleService.view({ id: config.taskId });
      if (current?.code === "schedule_not_found") return { ok: false, reason: "not-scheduled" };
      if (action === "pause" || action === "resume") {
        const result = await scheduleService.edit({ id: config.taskId, action: "update", patch: { active: action === "resume" } });
        if (result?.code) return { ok: false, reason: result.code };
        rules = rules.map(r => r.cadence === "week" ? { ...r, enabled: action === "resume" } : r);
        await persist();
        return { ...(await view()), task: taskView(result) ?? (await view()).task };
      }
      if (action === "run") {
        if (!scheduleService.run) return { ok: false, reason: "no-schedule" };
        const result = await scheduleService.run({ id: config.taskId });
        if (result?.code === "schedule_execution_pending") return { ...(await view()), ok: false, reason: "busy", pending: true };
        if (result?.code) return { ok: false, reason: result.code };
        return { ...(await view()), task: taskView(result) ?? (await view()).task };
      }
      if (action === "delete") {
        const result = await scheduleService.edit({ id: config.taskId, action: "delete" });
        if (result?.deleted || result?.code === "schedule_not_found") {
          config = { ...config, taskId: null };
          rules = rules.map(r => r.cadence === "week" ? { ...r, taskId: null, enabled: false } : r);
          await persist();
        } else if (result?.code) {
          return { ok: false, reason: result.code };
        }
        return view();
      }
      return { ok: false, reason: "unknown-action" };
    });
  }

  function ruleOf(ruleId) {
    return rules.find(rule => rule.cadence === ruleId) || null;
  }

  async function saveRule(body = {}) {
    return serial(async () => {
      await load();
      const ruleId = String(body.ruleId || body.cadence || "");
      if (!RULE_CADENCES.includes(ruleId)) return { ok: false, reason: "unknown-rule" };
      const next = normalizeRule(body.config ?? body, ruleId, config, ruleOf(ruleId));
      rules = rules.map(r => r.cadence === ruleId ? next : r);
      if (ruleId === "week" && next.taskId && next.taskId === config.taskId) {
        config = { ...config, title: next.title, time: next.time, weekday: next.weekday, timeZone: next.timeZone, sources: next.sources, cwd: next.cwd, project: next.project, language: next.language };
      }
      await persist();
      // If already linked to a Schedule task, push updated prompt/timing right away.
      const scheduleService = scheduleOf();
      if (next.taskId && scheduleService?.edit) {
        const patch = { title: next.title, prompt: reviewPrompt({ ...next, mode: "scheduled" }), timing: ruleTiming(next), target: weeklyTarget(next) };
        await scheduleService.edit({ id: next.taskId, action: "update", patch }).catch(() => {});
      }
      return view();
    });
  }

  async function scheduleRule(body = {}) {
    return serial(async () => {
      await load();
      const ruleId = String(body.ruleId || body.cadence || "");
      if (!RULE_CADENCES.includes(ruleId)) return { ok: false, reason: "unknown-rule" };
      const scheduleService = scheduleOf();
      if (!scheduleService?.create || !scheduleService?.edit) return { ok: false, reason: "no-schedule" };
      const input = body.config ?? body;
      const next = normalizeRule(input, ruleId, config, ruleOf(ruleId));
      next.enabled = input?.enabled !== undefined ? input.enabled === true : true;
      const request = {
        title: next.title,
        prompt: reviewPrompt({ ...next, mode: "scheduled" }),
        timing: ruleTiming(next),
        target: weeklyTarget(next),
      };
      let task = null;
      if (next.taskId) {
        const current = await scheduleService.view({ id: next.taskId });
        if (current && !current.code) {
          const result = await scheduleService.edit({ id: next.taskId, action: "update", patch: { ...request, active: next.enabled } });
          if (result?.code === "schedule_not_found") task = null;
          else if (result?.code) return { ok: false, reason: result.code };
          else task = result;
        }
      }
      if (!task) {
        task = await scheduleService.create(request);
        next.taskId = task.id;
        if (!next.enabled) await scheduleService.edit({ id: task.id, action: "update", patch: { active: false } }).catch(() => null);
      }
      next.enabled = task?.status ? task.status === "active" : next.enabled;
      rules = rules.map(r => r.cadence === ruleId ? next : r);
      if (ruleId === "week") {
        config = { ...config, taskId: next.taskId, title: next.title, time: next.time, weekday: next.weekday, timeZone: next.timeZone, sources: next.sources, cwd: next.cwd, project: next.project, language: next.language };
      }
      configured = true;
      await persist();
      const state = await view();
      return { ...state, rule: state.rules.find(r => r.cadence === ruleId) || next };
    });
  }

  async function toggleRule(body = {}) {
    return serial(async () => {
      await load();
      const ruleId = String(body.ruleId || body.cadence || "");
      const current = ruleOf(ruleId);
      if (!current) return { ok: false, reason: "unknown-rule" };
      const wantEnabled = body.enabled === undefined ? !current.enabled : body.enabled === true;
      const scheduleService = scheduleOf();
      if (wantEnabled) {
        // Reuse scheduleRule without nesting serial(): inline create/update here.
        if (!scheduleService?.create || !scheduleService?.edit) return { ok: false, reason: "no-schedule" };
        const request = { title: current.title, prompt: reviewPrompt({ ...current, mode: "scheduled" }), timing: ruleTiming(current), target: weeklyTarget(current) };
        let task = null;
        if (current.taskId) {
          const seen = await scheduleService.view({ id: current.taskId });
          if (seen && !seen.code) {
            const res = await scheduleService.edit({ id: current.taskId, action: "update", patch: { ...request, active: true } });
            if (res?.code && res.code !== "schedule_not_found") return { ok: false, reason: res.code };
            if (!res?.code) task = res;
          }
        }
        if (!task) {
          task = await scheduleService.create(request);
          current.taskId = task.id;
        }
        current.enabled = true;
      } else {
        if (current.taskId && scheduleService?.edit) {
          await scheduleService.edit({ id: current.taskId, action: "update", patch: { active: false } }).catch(() => {});
        }
        current.enabled = false;
      }
      if (ruleId === "week") config = { ...config, taskId: current.taskId };
      await persist();
      return view();
    });
  }

  async function deleteRuleTask(body = {}) {
    return serial(async () => {
      await load();
      const ruleId = String(body.ruleId || body.cadence || "");
      const current = ruleOf(ruleId);
      if (!current) return { ok: false, reason: "unknown-rule" };
      const scheduleService = scheduleOf();
      if (current.taskId && scheduleService?.edit) {
        const result = await scheduleService.edit({ id: current.taskId, action: "delete" });
        if (result?.code && result.code !== "schedule_not_found") return { ok: false, reason: result.code };
      }
      current.taskId = null;
      current.enabled = false;
      if (ruleId === "week") config = { ...config, taskId: null };
      await persist();
      return view();
    });
  }

  async function generateManual(body = {}) {
    const scheduleService = scheduleOf();
    if (!scheduleService?.create) return { ok: false, reason: "no-schedule" };
    await load();
    const cadence = String(body.cadence || "week");
    if (!ALL_CADENCES.includes(cadence)) return { ok: false, reason: "bad-cadence", detail: "cadence must be day, week, month or custom" };
    const fallbackRule = RULE_CADENCES.includes(cadence) ? ruleOf(cadence) : null;
    const framework = FRAMEWORKS.includes(body.framework) ? body.framework : (fallbackRule?.framework || "report");
    const merged = {
      timeZone: body.timeZone || fallbackRule?.timeZone || config.timeZone,
      sources: body.sources || fallbackRule?.sources || config.sources,
      cwd: body.cwd !== undefined ? String(body.cwd) : (fallbackRule?.cwd ?? config.cwd),
      project: body.project !== undefined ? String(body.project) : (fallbackRule?.project ?? config.project),
      language: body.language || fallbackRule?.language || config.language,
    };
    if (!Array.isArray(merged.sources) || !merged.sources.length || merged.sources.some(s => !SOURCES.includes(s))) throw new Error("Invalid sources");
    merged.sources = [...new Set(merged.sources)];
    merged.timeZone = validTimeZone(merged.timeZone);
    const win = computeManualWindow({ ...body, timeZone: merged.timeZone }, now());
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : defaultTitleForRun(cadence, win.label, framework);
    const prompt = reviewPrompt({
      cadence, framework, timeZone: merged.timeZone, sources: merged.sources,
      cwd: merged.cwd, project: merged.project, language: merged.language,
      mode: "manual", range: { start: win.start, end: win.end }, label: win.label,
    });
    const atIso = new Date(now() + 3000).toISOString();
    const task = await scheduleService.create({
      title: `Focusing · ${title}`,
      prompt,
      timing: { kind: "at", at: atIso },
      target: weeklyTarget({ cwd: merged.cwd }),
    });
    if (!task?.id || task.code) return { ok: false, reason: task?.code || "create-failed" };
    manualTasks = [
      { taskId: task.id, cadence, framework, title, label: win.label, periodKey: win.periodKey, range: { start: win.start, end: win.end }, timeZone: merged.timeZone, createdAt: now() },
      ...manualTasks.filter(item => item.taskId !== task.id),
    ].slice(0, 24);
    await persist();
    const state = await view({ sync: false });
    return { ...state, started: { taskId: task.id, title, cadence, framework, label: win.label, range: { start: win.start, end: win.end } } };
  }

  async function runRule(body = {}) {
    const ruleId = String(body.ruleId || body.cadence || "");
    if (!RULE_CADENCES.includes(ruleId)) return { ok: false, reason: "unknown-rule" };
    await load();
    const rule = ruleOf(ruleId);
    return generateManual({
      cadence: ruleId,
      framework: body.framework && FRAMEWORKS.includes(body.framework) ? body.framework : rule.framework,
      timeZone: rule.timeZone, sources: rule.sources, cwd: rule.cwd, project: rule.project, language: rule.language,
      ...(body.date ? { date: body.date } : {}), ...(body.week ? { week: body.week } : {}), ...(body.month ? { month: body.month } : {}),
    });
  }

  return {
    view,
    syncHistory,
    history,
    readEntry,
    previousReview,
    save,
    scheduleReview,
    saveRule,
    scheduleRule,
    toggleRule,
    deleteRuleTask,
    generate: generateManual,
    runRule,
    pause: () => updateTask("pause"),
    resume: () => updateTask("resume"),
    runNow: () => updateTask("run"),
    deleteTask: () => updateTask("delete"),
  };
}

/** Register the weekly-review route on an authenticated Host connection. */
export function registerWeeklyRoutes(child, { file, logger, schedule } = {}) {
  const service = createWeeklyReviewService({
    file, logger,
    schedule: schedule ?? (() => child.get?.("schedule")),
    readSession: sessionId => child.get?.("sessionQuery")?.readSession(sessionId),
  });
  const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  child.effect(() => child.connection.fetch.register({
    path: WEEKLY_ROUTE,
    methods: ["GET", "POST"],
    requestBody: "buffered",
    fetch: async request => {
      try {
        if (request.method === "GET") {
          const entryKey = new URL(request.url).searchParams.get("entry");
          if (entryKey) {
            const entry = await service.readEntry(entryKey);
            if (!entry) return json({ ok: false, reason: "not-found" }, 404);
            return json({ ok: true, entry });
          }
          return json(await service.view());
        }
        let body;
        try { body = await request.json(); } catch { return json({ ok: false, reason: "bad-request" }, 400); }
        const action = body?.action;
        if (action === "save") return json(await service.save(body.config ?? body));
        if (action === "schedule") return json(await service.scheduleReview(body.config ?? body));
        if (action === "pause") return json(await service.pause());
        if (action === "resume") return json(await service.resume());
        if (action === "run") return json(await service.runNow());
        if (action === "delete") return json(await service.deleteTask());
        if (action === "sync") { await service.syncHistory("manual"); return json(await service.view()); }
        if (action === "save-rule") return json(await service.saveRule(body));
        if (action === "schedule-rule") return json(await service.scheduleRule(body));
        if (action === "toggle-rule") return json(await service.toggleRule(body));
        if (action === "delete-rule") return json(await service.deleteRuleTask(body));
        if (action === "run-rule") return json(await service.runRule(body));
        if (action === "generate") return json(await service.generate(body));
        return json({ ok: false, reason: "unknown-action" }, 400);
      } catch (error) {
        logger?.("focusing: weekly review route failed", error);
        return json({ ok: false, reason: "failed", detail: String(error?.message ?? error).slice(0, 300) }, 500);
      }
    },
  }));
  return service;
}
