// AI quick replies: how one prompt reaches a model.
//
// The fast path is the provider's own CLI, run headless with no tools and no
// saved session: `claude -p` for Claude Code, `codex exec` for Codex, `agy -p`
// for Antigravity. Each is asked for JSON in the reply schema and answers in
// an envelope this module reads back. The binary runs directly, never through
// a shell: a login shell is started once per plugin load to learn the user's
// PATH, and the binaries found on it are reused.
//
// A CLI only works where it is logged in. bb's Account Pooler, for one, routes
// bb threads and not a CLI the plugin starts, so a CLI that fails falls back
// to a hidden bb thread on the same provider, which gets bb's own auth. How
// long the CLI is then skipped depends on why it failed: a missing binary, a
// lapsed sign-in or a spent quota keeps it skipped for a while; a one-off
// glitch only costs that turn.

import type { ModelRequest } from "./ai-service";
import { REPLY_SCHEMA } from "./ai-replies";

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

export interface CliLocation {
  /** Absolute path of the binary. */
  file: string;
  /** The PATH it was found on, for the child's own lookups (node, git). */
  path: string;
}

export interface RunnerDeps {
  /** Run a binary directly with these arguments. No shell is involved. */
  exec(file: string, args: readonly string[], options: ExecOptions): Promise<ExecResult>;
  /** Where a CLI is installed, or null when it is not. */
  locate(binary: string): Promise<CliLocation | null>;
  /** Ask through a hidden bb thread on the request's provider. */
  hidden(request: ModelRequest, signal: AbortSignal): Promise<string>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  removeFile(path: string): Promise<void>;
  /** An empty directory the CLIs run in, so there is nothing to explore. */
  workdir: string;
  tmpdir: string;
  env: Record<string, string | undefined>;
  log: { info(message: string): void; warn(message: string): void };
  now?: () => number;
}

/** A CLI that is missing, signed out or out of quota is skipped this long. */
export const CLI_RETRY_MS = 30 * 60_000;
/** Glitches in a row before a CLI is skipped, and for how long. */
export const TRANSIENT_STRIKES = 3;
export const TRANSIENT_RETRY_MS = 5 * 60_000;

/** A model id or effort level passed as an argument: no leading dash. */
const SAFE_ARG = /^[\w.:/@][\w.:/@-]*$/;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

// ---------------------------------------------------------------------------
// Finding the CLIs.

export interface LocatorDeps {
  /** PATH as the user's login shell sets it, or null when that fails. */
  loginPath(): Promise<string | null>;
  isExecutable(path: string): Promise<boolean>;
  /** The plugin process's own PATH. */
  basePath: string | undefined;
  /** Where the CLIs install themselves, tried last. */
  extraDirs?: readonly string[];
}

/**
 * Finds CLIs on the user's PATH. The login shell runs once, on the first
 * lookup (the server warms it at load), and a binary once found is reused, so
 * a turn pays for a file check at most, never a shell.
 */
export function createCliLocator(deps: LocatorDeps) {
  let path: Promise<string> | null = null;
  const found = new Map<string, string>();

  function searchPath(): Promise<string> {
    path ??= deps
      .loginPath()
      .catch(() => null)
      .then((login) => {
        const dirs: string[] = [];
        for (const source of [login, deps.basePath, (deps.extraDirs ?? []).join(":")])
          for (const dir of (source ?? "").split(":"))
            if (dir.startsWith("/") && !dirs.includes(dir)) dirs.push(dir);
        return dirs.join(":");
      });
    return path;
  }

  async function locate(binary: string): Promise<CliLocation | null> {
    const dirs = await searchPath();
    const known = found.get(binary);
    if (known) return { file: known, path: dirs };
    for (const dir of dirs.split(":")) {
      if (!dir) continue;
      const file = `${dir.replace(/\/+$/, "")}/${binary}`;
      if (await deps.isExecutable(file).catch(() => false)) {
        found.set(binary, file);
        return { file, path: dirs };
      }
    }
    return null;
  }

  return { locate, searchPath };
}

/** The PATH a login shell prints between these markers, or null. */
export const PATH_MARKER = "__BB_QUICK_REPLIES_PATH__";
export function parseLoginPath(stdout: string): string | null {
  const start = stdout.indexOf(PATH_MARKER);
  if (start === -1) return null;
  const end = stdout.indexOf(PATH_MARKER, start + PATH_MARKER.length);
  if (end === -1) return null;
  const value = stdout.slice(start + PATH_MARKER.length, end).trim();
  return value || null;
}

// ---------------------------------------------------------------------------
// The command for each CLI, and reading its answer back.

export interface CliInvocation {
  binary: "claude" | "codex" | "agy";
  args: string[];
  /** Written to stdin. */
  input: string;
}

export interface CliFiles {
  /** Where Codex writes its last message. */
  outputFile: string;
  /** Where Codex reads the reply schema from. */
  schemaFile: string;
}

const SCHEMA_TEXT = JSON.stringify(REPLY_SCHEMA);

/** The headless CLI call for a provider, or null when it has none. */
export function cliInvocation(
  request: Pick<ModelRequest, "providerId" | "model" | "reasoningLevel" | "prompt">,
  files: CliFiles,
): CliInvocation | null {
  const { providerId, model, reasoningLevel, prompt } = request;
  if (model !== null && !SAFE_ARG.test(model)) return null;
  if (reasoningLevel !== null && !SAFE_ARG.test(reasoningLevel)) return null;
  if (providerId === "claude-code")
    return {
      binary: "claude",
      args: [
        "-p",
        ...(model ? ["--model", model] : []),
        ...(reasoningLevel ? ["--effort", reasoningLevel] : []),
        "--no-session-persistence",
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--disable-slash-commands",
        "--output-format",
        "json",
        "--json-schema",
        SCHEMA_TEXT,
      ],
      input: prompt,
    };
  if (providerId === "codex")
    return {
      binary: "codex",
      args: [
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "--color",
        "never",
        ...(model ? ["-m", model] : []),
        ...(reasoningLevel ? ["-c", `model_reasoning_effort="${reasoningLevel}"`] : []),
        "--output-schema",
        files.schemaFile,
        "-o",
        files.outputFile,
        "-",
      ],
      input: prompt,
    };
  if (providerId === "antigravity")
    return {
      binary: "agy",
      // agy reads its prompt from the -p value only. Attached with `=`, a
      // prompt that starts with a dash stays the prompt; without a shell it is
      // one argument, whatever it holds.
      args: [
        ...(model ? ["--model", model] : []),
        ...(reasoningLevel ? ["--effort", reasoningLevel] : []),
        "--disable-slash-commands",
        "--output-format",
        "json",
        "--json-schema",
        SCHEMA_TEXT,
        // Node refuses an argument with a NUL byte; the model loses nothing.
        `--print=${prompt.replaceAll("\0", "")}`,
      ],
      input: "",
    };
  return null;
}

export type CliAnswer =
  | { ok: true; text: string; conversationId: string | null }
  | { ok: false; detail: string; conversationId: string | null };

function asObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The structured answer when there is one, else the text answer. */
function answerText(structured: unknown, text: unknown): string {
  if (typeof structured === "object" && structured !== null) return JSON.stringify(structured);
  return typeof text === "string" ? text : "";
}

/**
 * What a CLI answered. Claude and Antigravity print a JSON envelope with the
 * schema-checked answer in `structured_output`; Codex writes its last message
 * to a file. Output that is not an envelope is taken as plain text, which the
 * reply parser can still read.
 */
export function readCliAnswer(
  binary: CliInvocation["binary"],
  result: ExecResult,
  outputFileText: string,
): CliAnswer {
  if (binary === "codex") {
    if (result.code === 0 && outputFileText.trim())
      return { ok: true, text: outputFileText, conversationId: null };
    return { ok: false, detail: cliDetail(result), conversationId: null };
  }
  const envelope = asObject(result.stdout);
  if (envelope === null) {
    if (result.code === 0 && result.stdout.trim())
      return { ok: true, text: result.stdout, conversationId: null };
    return { ok: false, detail: cliDetail(result), conversationId: null };
  }
  if (binary === "claude") {
    const text = answerText(envelope.structured_output, envelope.result);
    if (envelope.is_error === true || result.code !== 0 || !text.trim())
      return {
        ok: false,
        detail: oneLine(typeof envelope.result === "string" ? envelope.result : "") || cliDetail(result),
        conversationId: null,
      };
    return { ok: true, text, conversationId: null };
  }
  const conversationId =
    typeof envelope.conversation_id === "string" && CONVERSATION_ID.test(envelope.conversation_id)
      ? envelope.conversation_id
      : null;
  const text = answerText(envelope.structured_output, envelope.response);
  if (envelope.status !== "SUCCESS" || result.code !== 0 || !text.trim()) {
    const said = [envelope.error, envelope.response, envelope.status].find(
      (value) => typeof value === "string" && value.trim(),
    ) as string | undefined;
    return { ok: false, detail: oneLine(said ?? "") || cliDetail(result), conversationId };
  }
  return { ok: true, text, conversationId };
}

// ---------------------------------------------------------------------------
// Why a CLI failed.

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * A CLI's own words about a failure, minus the lines that never are one: the
 * Claude CLI prints "Warning: this sign-in ends between …" on every call for
 * days before a sign-in lapses, and it used to fill the whole logged detail.
 */
export function cliDetail(result: ExecResult): string {
  const lines = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^warning\b/i.test(line) && !/^reading prompt from stdin/i.test(line));
  // Codex echoes the prompt to stderr before its own lines: its ERROR lines,
  // else the last few, say what happened without quoting the conversation.
  const errors = lines.filter((line) => /^error\b/i.test(line));
  const detail = oneLine((errors.length > 0 ? errors : lines.slice(-3)).join(" "));
  return detail || `exited with ${result.code ?? "a signal"}`;
}

export type CliFailure = "missing" | "auth" | "quota" | "transient";

const MISSING = /\bENOENT\b|command not found|not installed|no such file/i;
const AUTH =
  /not logged in|not signed in|failed to authenticate|authentication (failed|required|error)|\/login\b|auth login|log in again|sign in again|sign-in (has )?(ended|expired)|login (has )?expired|reached its time limit|unauthori[sz]ed|\b401\b|invalid (api )?key|credentials/i;
const QUOTA =
  /usage limit|weekly limit|daily limit|rate limit|hit your .{0,20}limit|limit reached|quota|out of credits|credit balance|insufficient credit|billing|\b429\b/i;

/** Why a CLI failed, from what it said. Unknown means a glitch. */
export function classifyCliFailure(detail: string): CliFailure {
  if (MISSING.test(detail)) return "missing";
  if (QUOTA.test(detail)) return "quota";
  if (AUTH.test(detail)) return "auth";
  return "transient";
}

const REASON: Record<CliFailure, string> = {
  missing: "is not installed",
  auth: "is not signed in",
  quota: "is out of quota",
  transient: "failed",
};

// ---------------------------------------------------------------------------
// agy's saved conversations.

/** agy titles a conversation with the start of its prompt; ours all open so. */
export const AGY_TITLE_PREFIX = "You are writing quick replies";
/**
 * A quick-reply conversation this old is never in use: an agy call is killed
 * at 110s. `agy conversations list` shows minutes, hence the extra minute.
 */
export const AGY_STALE_MS = 4 * 60_000;

const LIST_ROW =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+[\d.]+\s*[KMGT]?i?B\s+(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})\s+\S+\s+(.*)$/i;

/**
 * Quick-reply conversations `agy conversations list` shows that no call is
 * using: left by a call that was aborted or timed out, which prints no
 * envelope and so no id to delete.
 */
export function staleAgyConversations(listing: string, nowMs: number): string[] {
  const out: string[] = [];
  for (const line of listing.split(/\r?\n/)) {
    const row = LIST_ROW.exec(line.trim());
    if (!row || !row[7]!.startsWith(AGY_TITLE_PREFIX)) continue;
    const [, id, year, month, day, hour, minute] = row;
    const modified = new Date(+year!, +month! - 1, +day!, +hour!, +minute!).getTime();
    if (nowMs - modified > AGY_STALE_MS) out.push(id!);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The runner.

export function createModelRunner(deps: RunnerDeps) {
  const now = deps.now ?? Date.now;
  const skipUntil = new Map<string, number>();
  const strikes = new Map<string, number>();
  let counter = 0;
  let agySweep: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function agyExec(location: CliLocation, args: string[]): Promise<ExecResult> {
    return deps.exec(location.file, args, {
      input: "",
      cwd: deps.workdir,
      env: { ...cliEnv(deps.env), PATH: location.path },
      signal: AbortSignal.timeout(30_000),
    });
  }

  /** Delete the quick-reply conversations agy kept from calls that never finished. */
  async function sweepAgy(): Promise<number> {
    const location = await deps.locate("agy");
    if (location === null || disposed) return 0;
    const listed = await agyExec(location, ["conversations", "list", "--limit", "0", "--sort", "age"]);
    const ids = staleAgyConversations(listed.stdout, now());
    if (ids.length > 0 && !disposed) await agyExec(location, ["conversations", "clean", "--yes", ...ids]);
    return ids.length;
  }

  function sweepAgyLater(): void {
    if (agySweep !== null || disposed) return;
    agySweep = setTimeout(() => {
      agySweep = null;
      void sweepAgy().catch(() => {});
    }, AGY_STALE_MS + 60_000);
    agySweep.unref?.();
  }

  function skip(providerId: string, kind: CliFailure, detail: string): void {
    let ms = CLI_RETRY_MS;
    if (kind === "transient") {
      const count = (strikes.get(providerId) ?? 0) + 1;
      strikes.set(providerId, count);
      if (count < TRANSIENT_STRIKES) {
        deps.log.warn(
          `quick replies: the ${providerId} CLI failed, using a hidden bb thread for this turn (${detail})`,
        );
        return;
      }
      ms = TRANSIENT_RETRY_MS;
    }
    strikes.delete(providerId);
    skipUntil.set(providerId, now() + ms);
    deps.log.warn(
      `quick replies: the ${providerId} CLI ${REASON[kind]}, using a hidden bb thread ` +
        `for the next ${ms / 60_000} minutes (${detail})`,
    );
  }

  async function viaCli(request: ModelRequest, signal: AbortSignal): Promise<string | null> {
    if ((skipUntil.get(request.providerId) ?? 0) > now()) return null;
    counter += 1;
    const base = `${deps.tmpdir}/bb-quick-replies-${process.pid}-${counter}`;
    const files: CliFiles = { outputFile: `${base}.txt`, schemaFile: `${base}.schema.json` };
    const invocation = cliInvocation(request, files);
    if (invocation === null) return null;
    let conversationId: string | null = null;
    let location: CliLocation | null = null;
    try {
      location = await deps.locate(invocation.binary);
      if (location === null) {
        skip(request.providerId, "missing", `${invocation.binary} is not on PATH`);
        return null;
      }
      if (invocation.binary === "codex") await deps.writeFile(files.schemaFile, SCHEMA_TEXT);
      if (signal.aborted) throw new Error("aborted");
      const result = await deps.exec(location.file, invocation.args, {
        input: invocation.input,
        cwd: deps.workdir,
        env: { ...cliEnv(deps.env), PATH: location.path },
        signal,
      });
      if (signal.aborted) throw new Error("aborted");
      const fileText =
        invocation.binary === "codex" ? await deps.readFile(files.outputFile).catch(() => "") : "";
      const answer = readCliAnswer(invocation.binary, result, fileText);
      conversationId = answer.conversationId;
      if (answer.ok) {
        strikes.delete(request.providerId);
        return answer.text;
      }
      skip(request.providerId, classifyCliFailure(answer.detail), answer.detail);
      return null;
    } catch (error) {
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      skip(request.providerId, classifyCliFailure(detail), detail);
      return null;
    } finally {
      if (invocation.binary === "codex") {
        void deps.removeFile(files.outputFile).catch(() => {});
        void deps.removeFile(files.schemaFile).catch(() => {});
      }
      // agy keeps every conversation; ours are not worth keeping. A call that
      // ended without an id (aborted, killed) is swept once it is stale.
      if (invocation.binary === "agy" && location !== null) {
        if (conversationId !== null)
          void agyExec(location, ["conversations", "clean", "--yes", conversationId]).catch(() => {});
        else sweepAgyLater();
      }
    }
  }

  async function run(request: ModelRequest, signal: AbortSignal): Promise<string> {
    const fromCli = await viaCli(request, signal);
    if (fromCli !== null) return fromCli;
    if (signal.aborted) throw new Error("aborted");
    return deps.hidden(request, signal);
  }

  function dispose(): void {
    disposed = true;
    if (agySweep !== null) clearTimeout(agySweep);
    agySweep = null;
  }

  return { run, sweepAgy, dispose };
}

// ---------------------------------------------------------------------------
// The hidden bb thread fallback.

export interface HiddenDeps {
  /** Spawn the helper thread; resolves to its id. */
  spawn(request: ModelRequest): Promise<string>;
  /** The helper's status: "idle" and "error" end the wait. */
  status(threadId: string): Promise<string | null>;
  /** The helper's last agent message. */
  lastText(threadId: string): Promise<string>;
  /** Stop and delete the helper and the workspace bb made for it. */
  cleanup(threadId: string): Promise<void>;
  pollMs?: number;
}

/** A hidden helper this old is left over from an earlier load, never in use. */
export const HELPER_STALE_MS = 10 * 60_000;
export const HELPER_TITLE = "Quick replies";

/**
 * Asks through a hidden bb thread and always removes it again: on an answer,
 * a failure, an abort (before or after the spawn returns) and on dispose. The
 * helpers it holds are listed so a sweep never takes one in use.
 */
export function createHiddenRunner(deps: HiddenDeps) {
  const pollMs = deps.pollMs ?? 1_500;
  const live = new Set<string>();
  const waiters = new Map<string, (error: Error | null) => void>();
  let disposed = false;

  const releasing = new Set<string>();
  function release(threadId: string): void {
    if (releasing.has(threadId)) return;
    releasing.add(threadId);
    void deps
      .cleanup(threadId)
      .catch(() => {})
      .finally(() => {
        live.delete(threadId);
        releasing.delete(threadId);
      });
  }

  function wait(threadId: string, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | null) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        if (waiters.get(threadId) === finish) waiters.delete(threadId);
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new Error("aborted"));
      signal.addEventListener("abort", onAbort);
      waiters.set(threadId, finish);
      // Polling backs the events up: a helper can finish before its waiter
      // is registered.
      const poll = setInterval(() => {
        void deps
          .status(threadId)
          .then((status) => {
            if (status === "idle") finish(null);
            else if (status === "error") finish(new Error("The helper thread failed"));
          })
          .catch(() => {});
      }, pollMs);
    });
  }

  async function run(request: ModelRequest, signal: AbortSignal): Promise<string> {
    if (signal.aborted || disposed) throw new Error("aborted");
    const threadId = await deps.spawn(request);
    live.add(threadId);
    try {
      // The turn may have moved on while bb was spawning.
      if (signal.aborted || disposed) throw new Error("aborted");
      await wait(threadId, signal);
      return await deps.lastText(threadId);
    } finally {
      release(threadId);
    }
  }

  /** A thread went idle (null) or failed; ends its waiter if it is a helper. */
  function settle(threadId: string, error: Error | null): void {
    waiters.get(threadId)?.(error);
  }

  /** The plugin is unloading: stop waiting and remove every helper. */
  function dispose(): void {
    disposed = true;
    for (const finish of [...waiters.values()]) finish(new Error("aborted"));
    for (const threadId of [...live]) release(threadId);
  }

  return { run, settle, dispose, isLive: (threadId: string) => live.has(threadId) };
}

export interface HelperRow {
  id: string;
  title?: string | null;
  visibility?: string | null;
  createdAt?: number | null;
}

/**
 * Helpers an earlier load left behind (a crash, a reload mid-turn): hidden,
 * titled like ours, not in use and older than any turn could run.
 */
export function orphanHelpers(
  rows: readonly HelperRow[],
  nowMs: number,
  isLive: (threadId: string) => boolean,
): string[] {
  return rows
    .filter(
      (row) =>
        row.visibility === "hidden" &&
        row.title === HELPER_TITLE &&
        !isLive(row.id) &&
        typeof row.createdAt === "number" &&
        nowMs - row.createdAt > HELPER_STALE_MS,
    )
    .map((row) => row.id);
}
