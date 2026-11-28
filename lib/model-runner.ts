// AI quick replies: how one prompt reaches a model.
//
// The fast path is the provider's own CLI, run headless with no tools and no
// saved session: `claude -p` for Claude Code, `codex exec` for Codex. It only
// works where that CLI is logged in. bb's Account Pooler, for one, routes bb
// threads and not a CLI the plugin starts, so a CLI that fails falls back to
// a hidden bb thread on the same provider, which gets bb's own auth. A CLI
// that failed stays skipped for a while instead of failing every turn.

import type { ModelRequest } from "./ai-service";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface ExecOptions {
  input: string;
  cwd: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
}

export interface RunnerDeps {
  /** Run a command line through a login shell, so the CLI is on PATH. */
  exec(commandLine: string, options: ExecOptions): Promise<ExecResult>;
  /** Ask through a hidden bb thread on the request's provider. */
  hidden(request: ModelRequest, signal: AbortSignal): Promise<string>;
  readFile(path: string): Promise<string>;
  removeFile(path: string): Promise<void>;
  tmpdir: string;
  env: Record<string, string | undefined>;
  log: { debug?(message: string): void; info(message: string): void; warn(message: string): void };
  now?: () => number;
}

/** A CLI that failed is skipped this long before it is tried again. */
export const CLI_RETRY_MS = 30 * 60_000;
/** Quota / weekly-cap failures back off steeply (2 h -> 6 h -> 12 h) instead
 *  of hammering a capped personal CLI every 30 minutes. */
export const CLI_QUOTA_BACKOFF_MS = [
  2 * 60 * 60_000,
  6 * 60 * 60_000,
  12 * 60 * 60_000,
] as const;
/** Upper cap on a parsed reset delay so a re-login or plan change still recovers. */
export const CLI_QUOTA_MAX_MS = 24 * 60 * 60_000;

const RESET_BUFFER_MS = 60_000;

const QUOTA_ERROR =
  /(?:you['’]ve hit your (?:(?:week(?:ly)?|daily|usage|session|5-hour)\s+)?limit|rate[\s-]?limit|usage[\s-]?limit|(?:rate|usage|quota|weekly|daily|session|5-hour)\s+limit reached|quota\b|too many requests|credit balance|out of (?:extra )?usage)/i;

const MONTHS: Readonly<Record<string, number>> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const TZ_ABBREVIATIONS: Readonly<Record<string, string>> = {
  UTC: "UTC",
  GMT: "UTC",
  PT: "America/Los_Angeles",
  PST: "Etc/GMT+8",
  PDT: "Etc/GMT+7",
  MT: "America/Denver",
  MST: "Etc/GMT+7",
  MDT: "Etc/GMT+6",
  CT: "America/Chicago",
  CST: "Etc/GMT+6",
  CDT: "Etc/GMT+5",
  ET: "America/New_York",
  EST: "Etc/GMT+5",
  EDT: "Etc/GMT+4",
  CET: "Etc/GMT-1",
  CEST: "Etc/GMT-2",
  BST: "Etc/GMT-1",
  WET: "UTC",
  WEST: "Etc/GMT-1",
};

function normalizeTimeZone(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return TZ_ABBREVIATIONS[trimmed.toUpperCase()] ?? trimmed;
}

function isValidCalendarDate(year: number, monthIndex: number, day: number): boolean {
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, monthIndex, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === monthIndex &&
    check.getUTCDate() === day
  );
}

function parseRelativeMs(message: string): number | null {
  const start = /(?:resets?|try again|retry)\s+in\s+/i.exec(message);
  if (!start) return null;
  let rest = message.slice(start.index + start[0].length);
  let totalMs = 0;
  let matched = false;
  const partRe = /^(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|min|m)\b/i;
  const sepRe = /^(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s+)/i;
  for (let i = 0; i < 3; i += 1) {
    const part = partRe.exec(rest);
    if (!part) break;
    const value = Number(part[1]);
    const unit = part[2]!.toLowerCase();
    if (unit.startsWith("d")) totalMs += value * 24 * 60 * 60_000;
    else if (unit.startsWith("h")) totalMs += value * 60 * 60_000;
    else totalMs += value * 60_000;
    matched = true;
    rest = rest.slice(part[0].length);
    const sep = sepRe.exec(rest);
    if (!sep) break;
    rest = rest.slice(sep[0].length);
  }
  return matched && totalMs > 0 ? totalMs : null;
}

/** Whether a CLI failure looks like a quota, rate-limit, or weekly-cap refusal. */
export function isQuotaError(message: string): boolean {
  return QUOTA_ERROR.test(message);
}

function zonedDateParts(ms: number, timeZone: string): { year: number; month: number; day: number } | null {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
        .formatToParts(new Date(ms))
        .map((part) => [part.type, part.value]),
    );
    return {
      year: Number(parts.year),
      month: Number(parts.month) - 1,
      day: Number(parts.day),
    };
  } catch {
    return null;
  }
}

function zonedTimeToUtcMs(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  try {
    const guess = Date.UTC(year, monthIndex, day, hour, minute, 0, 0);
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const offsetAt = (ms: number) => {
      const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
      const asUtc = Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        Number(parts.hour) % 24,
        Number(parts.minute),
        Number(parts.second),
      );
      return asUtc - ms;
    };
    const first = guess - offsetAt(guess);
    return guess - offsetAt(first);
  } catch {
    return null;
  }
}

function parseClockHour(hourRaw: string, meridiem?: string): number | null {
  const parsed = Number(hourRaw);
  if (!Number.isInteger(parsed)) return null;
  if (!meridiem) return parsed >= 0 && parsed <= 23 ? parsed : null;
  if (parsed < 1 || parsed > 12) return null;
  const lower = meridiem.toLowerCase();
  if (lower === "am") return parsed === 12 ? 0 : parsed;
  return parsed === 12 ? 12 : parsed + 12;
}

/**
 * Extract a future reset delay in ms from a quota error message when one is
 * stated (ISO timestamp, relative duration, or "resets [Mon DD] [at] H[:MM]am/pm (TZ)").
 * Returns null when nothing reliable can be parsed.
 */
export function parseResetDelayMs(message: string, nowMs: number): number | null {
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(
    message,
  );
  if (isoMatch) {
    const target = Date.parse(isoMatch[1]!);
    if (Number.isFinite(target) && target > nowMs) return target - nowMs + RESET_BUFFER_MS;
  }

  const relativeMs = parseRelativeMs(message);
  if (relativeMs !== null) return relativeMs + RESET_BUFFER_MS;

  const dateMatch =
    /resets?\s+(?:on\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b(?:,?\s+(\d{4})\b)?(?:(?:,?\s+at\s+|\s*,?\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|(?:,?\s+at\s+|\s*,?\s+)(\d{1,2}):(\d{2})\b)?(?:\s*\(([^)]+)\))?/i.exec(
      message,
    );
  if (dateMatch) {
    const month = MONTHS[dateMatch[1]!.toLowerCase()];
    const day = Number(dateMatch[2]);
    const explicitYear = dateMatch[3] ? Number(dateMatch[3]) : null;
    const hour = dateMatch[4]
      ? parseClockHour(dateMatch[4], dateMatch[6])
      : dateMatch[7]
        ? parseClockHour(dateMatch[7])
        : 0;
    const minute = dateMatch[5] ? Number(dateMatch[5]) : dateMatch[8] ? Number(dateMatch[8]) : 0;
    const tz = normalizeTimeZone(dateMatch[9]);
    if (month !== undefined && hour !== null && minute >= 0 && minute <= 59) {
      const current = zonedDateParts(nowMs, tz);
      if (current) {
        const year = explicitYear ?? current.year;
        if (!isValidCalendarDate(year, month, day)) return null;
        let target = zonedTimeToUtcMs(year, month, day, hour, minute, tz);
        if (explicitYear === null && target !== null && target <= nowMs) {
          if (!isValidCalendarDate(year + 1, month, day)) return null;
          target = zonedTimeToUtcMs(year + 1, month, day, hour, minute, tz);
        }
        if (target !== null && target > nowMs) return target - nowMs + RESET_BUFFER_MS;
      }
    }
  }

  const timeMatch =
    /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i.exec(message);
  if (timeMatch) {
    const hour = parseClockHour(timeMatch[1]!, timeMatch[3]);
    const minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
    const tz = normalizeTimeZone(timeMatch[4]);
    if (hour !== null && minute >= 0 && minute <= 59) {
      const current = zonedDateParts(nowMs, tz);
      if (current) {
        let target = zonedTimeToUtcMs(current.year, current.month, current.day, hour, minute, tz);
        if (target !== null && target <= nowMs) {
          target = zonedTimeToUtcMs(current.year, current.month, current.day + 1, hour, minute, tz);
        }
        if (target !== null && target > nowMs) return target - nowMs + RESET_BUFFER_MS;
      }
    }
  }

  return null;
}

function formatCooldown(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

const SAFE_ARG = /^[\w.:/@-]+$/;

/**
 * The environment for a CLI the plugin starts: the user's own, minus the
 * variables an agent session sets to point a child `claude` at the session's
 * proxy, where it reports "Not logged in". A token or key the user set to
 * sign the CLI in stays.
 */
export function cliEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === "CLAUDE_CODE_OAUTH_TOKEN" || key === "ANTHROPIC_API_KEY") {
      out[key] = value;
      continue;
    }
    if (/^(ANTHROPIC_|CLAUDE_CODE_|_CLAUDE_CODE_|CLAUDECODE$|CLAUDE_AGENT_SDK)/.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/** The headless CLI command line for a provider, or null when it has none. */
export function cliCommand(
  providerId: string,
  model: string | null,
  reasoningLevel: string | null,
  outputFile: string,
): string | null {
  if (model !== null && !SAFE_ARG.test(model)) return null;
  if (reasoningLevel !== null && !SAFE_ARG.test(reasoningLevel)) return null;
  if (providerId === "claude-code")
    return [
      "claude -p",
      model ? `--model ${model}` : "",
      reasoningLevel ? `--effort ${reasoningLevel}` : "",
      "--no-session-persistence --tools '' --strict-mcp-config --setting-sources ''",
      "--disable-slash-commands --output-format text",
    ]
      .filter(Boolean)
      .join(" ");
  if (providerId === "codex") {
    if (!SAFE_ARG.test(outputFile)) return null;
    const effort = reasoningLevel ? ` -c 'model_reasoning_effort="${reasoningLevel}"'` : "";
    return (
      `codex exec --ephemeral --skip-git-repo-check -s read-only --color never` +
      (model ? ` -m ${model}` : "") +
      effort +
      ` -o ${outputFile} -`
    );
  }
  return null;
}

interface ProviderState {
  skipUntil: number;
  quotaFailures: number;
  warned: boolean;
}

export function createModelRunner(deps: RunnerDeps) {
  const now = deps.now ?? Date.now;
  const states = new Map<string, ProviderState>();
  let counter = 0;

  async function viaCli(request: ModelRequest, signal: AbortSignal): Promise<string | null> {
    const existing = states.get(request.providerId);
    if (existing && existing.skipUntil > now()) return null;
    counter += 1;
    const outputFile = `${deps.tmpdir}/bb-quick-replies-${process.pid}-${counter}.txt`;
    const command = cliCommand(request.providerId, request.model, request.reasoningLevel, outputFile);
    if (command === null) return null;
    try {
      const result = await deps.exec(command, {
        input: request.prompt,
        cwd: deps.tmpdir,
        env: cliEnv(deps.env),
        signal,
      });
      if (signal.aborted) throw new Error("aborted");
      const text =
        request.providerId === "codex"
          ? await deps.readFile(outputFile).catch(() => "")
          : result.stdout;
      if (result.code === 0 && text.trim()) {
        states.delete(request.providerId);
        return text;
      }
      const combined = `${result.stdout} ${result.stderr}`.replace(/\s+/g, " ").trim();
      throw new Error(combined || `exited with ${result.code}`);
    } catch (error) {
      if (signal.aborted) throw error;
      const nowMs = now();
      const fullReason = error instanceof Error ? error.message : String(error);
      const loggedReason = fullReason.slice(0, 200);
      const prev = states.get(request.providerId);
      const quota = isQuotaError(fullReason);
      const quotaFailures = quota ? (prev?.quotaFailures ?? 0) + 1 : 0;
      let waitMs: number = CLI_RETRY_MS;
      if (quota) {
        const parsedMs = parseResetDelayMs(fullReason, nowMs);
        const stepMs =
          CLI_QUOTA_BACKOFF_MS[Math.min(quotaFailures, CLI_QUOTA_BACKOFF_MS.length) - 1]!;
        waitMs =
          parsedMs !== null
            ? Math.min(CLI_QUOTA_MAX_MS, Math.max(CLI_RETRY_MS, parsedMs))
            : stepMs;
      }
      const alreadyWarned = prev?.warned === true;
      states.set(request.providerId, {
        skipUntil: nowMs + waitMs,
        quotaFailures,
        warned: true,
      });
      const message =
        `quick replies: the ${request.providerId} CLI did not answer, using a hidden bb thread ` +
        `for the next ${formatCooldown(waitMs)} (${loggedReason})`;
      if (alreadyWarned) deps.log.debug?.(message);
      else deps.log.warn(message);
      return null;
    } finally {
      if (request.providerId === "codex") void deps.removeFile(outputFile).catch(() => {});
    }
  }

  return async function run(request: ModelRequest, signal: AbortSignal): Promise<string> {
    const fromCli = await viaCli(request, signal);
    if (fromCli !== null) return fromCli;
    return deps.hidden(request, signal);
  };
}
