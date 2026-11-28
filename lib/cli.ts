// `bb prompts …` — the agent- and terminal-facing surface.
//
// Declared with the SDK's `defineCli`, so every command gets real `--help`,
// unknown options are refused with the nearest spelling, and an invocation
// carrying `--json` reports a failure as `{ ok: false, error }` on stdout.

import {
  cliCommand,
  defineCli,
  PluginCliError,
  type PluginCliContext,
  type PluginCliRegistration,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { fillTokens, parseTokens } from "./template";
import { parseWhen } from "./time";
import type { Miner } from "./mining";
import type { Operations, Signal } from "./operations";
import type { Prompt, Scope, Snippet, Store } from "./store";

/** How long `bb prompts suggest` waits on an in-flight scan before reporting. */
const CLI_SCAN_WAIT_MS = 5_000;

export interface CliDeps {
  store: Store;
  operations: Operations;
  miner: Miner;
  /** CLI writes are user actions like any other — open panels must hear them. */
  notify(signal: Signal): void;
  now?: () => number;
}

function formatPrompt(prompt: Prompt): string {
  const flags = [
    prompt.scope,
    prompt.autoSend ? "armed" : null,
    prompt.sendAt !== null ? `at ${new Date(prompt.sendAt).toISOString()}` : null,
    prompt.lastError !== null ? "FAILED" : null,
  ].filter(Boolean);
  return `${prompt.id}  [${flags.join(", ")}] ${prompt.text
    .replace(/\s+/g, " ")
    .slice(0, 100)}`;
}

function formatSnippet(snippet: Snippet): string {
  const tokens = parseTokens(snippet.body).map((token) => `{{${token.name}}}`);
  return [
    snippet.id,
    snippet.title,
    snippet.groupName ? `(${snippet.groupName})` : null,
    snippet.keywords ? `[${snippet.keywords}]` : null,
    tokens.length > 0 ? tokens.join(" ") : null,
    snippet.projectId ? "project-only" : null,
  ]
    .filter(Boolean)
    .join("  ");
}

// ---- Shared option declarations ----

const json = {
  type: "boolean",
  description: "Print the result as JSON; a failure prints { ok: false, error }",
} as const;

const scopeOptions = {
  project: {
    type: "boolean",
    short: "p",
    description: "Use the project queue instead of this thread's",
  },
  global: {
    type: "boolean",
    short: "g",
    description: "Use the global queue instead of this thread's",
  },
} as const;

const scopeConstraint = [{ kind: "at-most-one", options: ["project", "global"] }] as const;

const id = (what: string) =>
  [{ name: "id", description: `The ${what} id, as \`bb prompts list\` prints it`, required: true }] as const;

// ---- Failures ----

function notInThread(hint = "Run it from inside a bb thread."): PluginCliError {
  return new PluginCliError("Not in a thread.", { code: "not_in_thread", hint });
}

function notQueued(promptId: string): PluginCliError {
  return new PluginCliError(`No queued prompt with id ${promptId}.`, {
    code: "not_found",
    hint: "Run `bb prompts list` for the queued ids.",
  });
}

/** Text for a person, or the same outcome as JSON for a script. */
function reply(asJson: boolean, text: string, data: Record<string, unknown>): PluginCliResult {
  return {
    exitCode: 0,
    stdout: asJson ? JSON.stringify(data, null, 2) : text,
  };
}

function scopeOf(options: { project: boolean; global: boolean }): Scope {
  return options.global ? "global" : options.project ? "project" : "thread";
}

/** `--set key=value` pairs for filling a snippet's tokens. */
function parseSets(pairs: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const pair of pairs) {
    const split = pair.indexOf("=");
    if (split <= 0)
      throw new PluginCliError(`--set "${pair}" is not key=value.`, {
        code: "invalid_value",
        hint: "Write --set service=api, one --set per token.",
      });
    values[pair.slice(0, split)] = pair.slice(split + 1);
  }
  return values;
}

/** The `bb prompts` registration, ready for `bb.cli.register`. */
export function createCli(deps: CliDeps): PluginCliRegistration {
  const { store, operations, miner, notify } = deps;
  const now = deps.now ?? Date.now;

  const ids = (ctx: PluginCliContext) => ({
    threadId: ctx.threadId ?? null,
    projectId: ctx.projectId ?? null,
  });
  const queueChanged = (ctx: PluginCliContext) =>
    notify({ topic: "queue", kind: "changed", ...ids(ctx) });
  const snippetsChanged = (ctx: PluginCliContext) =>
    notify({ topic: "snippets", kind: "changed", threadId: null, projectId: ids(ctx).projectId });

  function requireThread(ctx: PluginCliContext, hint?: string): string {
    const { threadId } = ids(ctx);
    if (threadId === null) throw notInThread(hint);
    return threadId;
  }

  const list = cliCommand({
    summary: "List queued prompts (thread + project + global)",
    options: { json },
    run({ options }, ctx) {
      const { threadId, projectId } = ids(ctx);
      const thread = threadId ? store.listQueued({ scope: "thread", threadId }) : [];
      const project = projectId ? store.listQueued({ scope: "project", projectId }) : [];
      const global = store.listQueued({ scope: "global" });
      const paused = threadId ? store.isPaused(threadId) : false;
      if (options.json)
        return { exitCode: 0, stdout: JSON.stringify({ thread, project, global, paused }, null, 2) };
      const lines: string[] = [];
      if (threadId)
        lines.push(
          `Thread queue (${thread.length}${paused ? ", paused" : ""}):`,
          ...thread.map(formatPrompt),
        );
      if (projectId) lines.push(`Project queue (${project.length}):`, ...project.map(formatPrompt));
      lines.push(`Global queue (${global.length}):`, ...global.map(formatPrompt));
      return { exitCode: 0, stdout: lines.join("\n") };
    },
  });

  const armCommand = (armed: boolean) =>
    cliCommand({
      summary: armed
        ? "Arm a thread prompt to auto-send when the thread goes idle"
        : "Disarm a prompt so it waits to be sent by hand",
      positionals: id("prompt"),
      options: { json },
      run({ positionals, options }, ctx) {
        const prompt = store.getPrompt(positionals.id);
        if (!prompt || prompt.status !== "queued") throw notQueued(positionals.id);
        if (prompt.scope !== "thread")
          throw new PluginCliError("Only thread-scoped prompts can be armed.", {
            code: "wrong_scope",
            hint: "Move it to a thread first, or send it with `bb prompts send <id>`.",
          });
        store.updatePromptFields(prompt.id, { autoSend: armed });
        queueChanged(ctx);
        return reply(options.json, `${armed ? "Armed" : "Disarmed"} ${prompt.id}.`, {
          id: prompt.id,
          armed,
        });
      },
    });

  const pauseCommand = (paused: boolean) =>
    cliCommand({
      summary: paused ? "Pause auto-send for this thread" : "Resume auto-send for this thread",
      options: { json },
      run({ options }, ctx) {
        const threadId = requireThread(ctx);
        store.setPaused(threadId, paused);
        queueChanged(ctx);
        return reply(options.json, paused ? "Auto-send paused." : "Auto-send resumed.", {
          threadId,
          paused,
        });
      },
    });

  return defineCli({
    name: "prompts",
    summary: "Prompt queue + snippets: stash prompts, auto-send on idle, reusable templates",
    description:
      "With no command, lists the queues. Put text that starts with a dash, or holds -h or " +
      "--help, after `--`: bb prompts add -- -v is the verbose flag.",
    root: list,
    commands: {
      list,

      add: cliCommand({
        summary: "Queue a prompt (-p project, -g global, --arm auto-send, --at +5m/ISO schedule)",
        positionals: [
          {
            name: "text",
            description: "The prompt; put text that starts with a dash or holds -h/--help after --",
            required: true,
            variadic: true,
          },
        ],
        options: {
          ...scopeOptions,
          arm: {
            type: "boolean",
            description: "Auto-send it when the thread goes idle (thread queue only)",
          },
          at: {
            type: "string",
            placeholder: "when",
            description: "Send at a time: +30s, +5m, +2h, +1d or ISO-8601 (thread queue only)",
          },
          json,
        },
        constraints: scopeConstraint,
        async run({ positionals, options }, ctx) {
          const { threadId, projectId } = ids(ctx);
          const text = positionals.text.join(" ").trim();
          if (!text)
            throw new PluginCliError("The prompt is empty.", {
              code: "missing_required",
              hint: "bb prompts add <text…>",
            });
          const scope = scopeOf(options);
          if (scope === "thread" && threadId === null)
            throw notInThread("Use -p for the project queue or -g for the global one.");
          if (scope === "project" && projectId === null)
            throw new PluginCliError("No project in context.", {
              code: "no_project",
              hint: "Use -g to queue globally.",
            });
          let sendAt: number | null = null;
          if (options.at !== undefined) {
            if (scope !== "thread")
              throw new PluginCliError("--at needs a thread-scoped prompt.", {
                code: "wrong_scope",
                hint: "Drop -p/-g to schedule it on this thread.",
              });
            sendAt = parseWhen(options.at, now());
            if (sendAt === null)
              throw new PluginCliError(`Can't parse --at "${options.at}".`, {
                code: "invalid_value",
                hint: "Use +30s, +5m, +2h, +1d or ISO-8601.",
              });
          }
          const { prompt, error } = await operations.addPrompt({
            text,
            scope,
            threadId: scope === "thread" ? threadId : null,
            projectId: scope === "project" ? projectId : null,
            autoSend: options.arm && scope === "thread",
            sendAt,
          });
          if (!prompt)
            throw new PluginCliError(error ?? "Could not queue that prompt.", { code: "add_failed" });
          return reply(
            options.json,
            `Queued ${prompt.id} (${prompt.scope})${prompt.autoSend ? " (armed)" : ""}${
              sendAt !== null ? ` (sends ${new Date(sendAt).toISOString()})` : ""
            }.`,
            { prompt },
          );
        },
      }),

      send: cliCommand({
        summary: "Send a queued prompt to the current thread now",
        positionals: id("prompt"),
        options: { json },
        async run({ positionals, options }, ctx) {
          const threadId = requireThread(ctx);
          const result = await operations.sendById(positionals.id, threadId, "cli");
          if (!result.sent)
            throw new PluginCliError(`Send failed: ${result.error}`, { code: "send_failed" });
          return reply(options.json, `Sent ${positionals.id}.`, { id: positionals.id, threadId });
        },
      }),

      push: cliCommand({
        summary: "Move a queued prompt into bb's native queue (auto-delivers next turn)",
        positionals: id("prompt"),
        options: { json },
        async run({ positionals, options }, ctx) {
          const threadId = requireThread(ctx);
          const result = await operations.pushToNative(positionals.id, threadId);
          if (!result.pushed)
            throw new PluginCliError(`Push failed: ${result.error}`, { code: "push_failed" });
          return reply(options.json, `Pushed ${positionals.id} to bb's queue.`, {
            id: positionals.id,
            threadId,
          });
        },
      }),

      stash: cliCommand({
        summary: "Pull ALL of bb's queued messages for this thread into the stash (stops auto-delivery)",
        options: { json },
        async run({ options }, ctx) {
          const threadId = requireThread(ctx);
          const result = await operations.stashAllNative(threadId);
          if (result.error)
            throw new PluginCliError(`Stash failed: ${result.error}`, { code: "stash_failed" });
          return reply(
            options.json,
            `Stashed ${result.stashed} message(s) — they will not auto-send.` +
              (result.skipped > 0 ? ` ${result.skipped} left in place.` : ""),
            { stashed: result.stashed, skipped: result.skipped },
          );
        },
      }),

      arm: armCommand(true),
      disarm: armCommand(false),

      run: cliCommand({
        summary: "Arm every queued prompt in this thread (drain in order)",
        options: { json },
        run({ options }, ctx) {
          const threadId = requireThread(ctx);
          const armed = store.setArmedForThread(threadId, true);
          queueChanged(ctx);
          return reply(
            options.json,
            `Armed ${armed} prompt(s) — they drain in order as the thread goes idle.`,
            { armed },
          );
        },
      }),

      pause: pauseCommand(true),
      resume: pauseCommand(false),

      promote: cliCommand({
        summary: "Keep a thread prompt for the project so it survives the thread (all of them by default)",
        positionals: [
          { name: "id", description: "One prompt to keep; omit it to keep the whole thread queue" },
        ],
        options: { json },
        async run({ positionals, options }, ctx) {
          const threadId = requireThread(ctx);
          const target = ids(ctx).projectId ?? (await operations.resolveProjectId(threadId));
          const where = target ? "project" : "global";
          if (positionals.id !== undefined) {
            const prompt = store.getPrompt(positionals.id);
            if (!prompt || prompt.status !== "queued") throw notQueued(positionals.id);
            const moved = store.movePrompt(
              prompt.id,
              target === null ? { scope: "global" } : { scope: "project", projectId: target },
            );
            if (!moved)
              throw new PluginCliError(`Could not promote ${prompt.id}.`, { code: "promote_failed" });
            queueChanged(ctx);
            return reply(
              options.json,
              `${prompt.id} now lives on the ${where} queue — it survives this thread.`,
              { promoted: 1, scope: where },
            );
          }
          const promoted = store.promoteThreadPrompts(threadId, { projectId: target });
          if (promoted.length > 0) queueChanged(ctx);
          return reply(
            options.json,
            promoted.length === 0
              ? "Nothing queued for this thread."
              : `Kept ${promoted.length} prompt(s) on the ${where} queue.`,
            { promoted: promoted.length, scope: where },
          );
        },
      }),

      rm: cliCommand({
        summary: "Delete a queued prompt",
        positionals: id("prompt"),
        options: { json },
        run({ positionals, options }, ctx) {
          if (!store.getPrompt(positionals.id))
            throw new PluginCliError(`No prompt with id ${positionals.id}.`, {
              code: "not_found",
              hint: "Run `bb prompts list` for the queued ids.",
            });
          store.deletePrompt(positionals.id);
          queueChanged(ctx);
          return reply(options.json, `Deleted ${positionals.id}.`, { id: positionals.id, deleted: true });
        },
      }),

      snips: cliCommand({
        summary: "List/search snippets",
        positionals: [
          { name: "query", description: "Words to match in title, keywords, body or group", variadic: true },
        ],
        options: { json },
        run({ positionals, options }, ctx) {
          const { snippets, total } = store.listSnippets(positionals.query.join(" "), {
            projectId: ids(ctx).projectId,
          });
          if (options.json) return { exitCode: 0, stdout: JSON.stringify({ snippets, total }, null, 2) };
          if (snippets.length === 0) return { exitCode: 0, stdout: "No snippets." };
          const more = total > snippets.length ? `\n… ${total - snippets.length} more.` : "";
          return { exitCode: 0, stdout: `${snippets.map(formatSnippet).join("\n")}${more}` };
        },
      }),

      "snip-add": cliCommand({
        summary: "Save a snippet (reusable prompt; {{tokens}} become fill-ins, {{token=default}} pre-fills)",
        positionals: [{ name: "body", description: "The snippet text", required: true, variadic: true }],
        options: {
          title: { type: "string", required: true, description: "The snippet's title" },
          keywords: { type: "string", description: "Extra words it is found by" },
          group: { type: "string", description: "Group name; `bb prompts group <name>` queues a group in order" },
          project: {
            type: "boolean",
            short: "p",
            description: "Only offer it in this project",
          },
          json,
        },
        run({ positionals, options }, ctx) {
          const body = positionals.body.join(" ").trim();
          if (!body)
            throw new PluginCliError("The snippet body is empty.", {
              code: "missing_required",
              hint: "bb prompts snip-add --title <t> <body…>",
            });
          const snippet = store.addSnippet({
            title: options.title,
            body,
            keywords: options.keywords ?? "",
            groupName: options.group ?? null,
            projectId: options.project ? ids(ctx).projectId : null,
          });
          snippetsChanged(ctx);
          return reply(options.json, `Saved snippet ${snippet.id}.`, { snippet });
        },
      }),

      "snip-show": cliCommand({
        summary: "Print a snippet's body, optionally filling its tokens",
        positionals: id("snippet"),
        options: {
          set: {
            type: "string",
            repeatable: true,
            placeholder: "key=value",
            description: "Fill one {{token}}; repeat for each token",
          },
          json,
        },
        run({ positionals, options }) {
          const values = parseSets(options.set);
          const snippet = store.getSnippet(positionals.id);
          if (!snippet)
            throw new PluginCliError(`No snippet with id ${positionals.id}.`, {
              code: "not_found",
              hint: "Run `bb prompts snips` for snippet ids.",
            });
          store.touchSnippet(snippet.id);
          const body = fillTokens(snippet.body, values);
          const unfilled = parseTokens(body).map((token) => token.name);
          return reply(
            options.json,
            unfilled.length > 0
              ? `${body}\n\n(unfilled: ${unfilled.map((name) => `--set ${name}=…`).join(" ")})`
              : body,
            { id: snippet.id, body, unfilled },
          );
        },
      }),

      "snip-rm": cliCommand({
        summary: "Delete a snippet",
        positionals: id("snippet"),
        options: { json },
        run({ positionals, options }, ctx) {
          if (!store.deleteSnippet(positionals.id))
            throw new PluginCliError(`No snippet with id ${positionals.id}.`, {
              code: "not_found",
              hint: "Run `bb prompts snips` for snippet ids.",
            });
          snippetsChanged(ctx);
          return reply(options.json, `Deleted ${positionals.id}.`, { id: positionals.id, deleted: true });
        },
      }),

      group: cliCommand({
        summary: "Queue every snippet in a group, in writing order — a checklist in one command",
        positionals: [{ name: "name", description: "The group name", required: true, variadic: true }],
        options: { ...scopeOptions, json },
        constraints: scopeConstraint,
        async run({ positionals, options }, ctx) {
          const { threadId, projectId } = ids(ctx);
          const name = positionals.name.join(" ").trim();
          const scope = scopeOf(options);
          if (scope === "thread" && threadId === null) throw notInThread("Use -p or -g.");
          if (scope === "project" && projectId === null)
            throw new PluginCliError("No project in context.", { code: "no_project", hint: "Use -g." });
          const result = await operations.queueSnippetGroup(
            {
              scope,
              threadId: scope === "thread" ? threadId : null,
              projectId: scope === "project" ? projectId : null,
            },
            name,
          );
          if (result.error) throw new PluginCliError(result.error, { code: "group_failed" });
          return reply(options.json, `Queued ${result.queued} prompt(s) from "${name}".`, {
            queued: result.queued,
            group: name,
          });
        },
      }),

      suggest: cliCommand({
        summary: "Snippets worth saving, mined from prompts you keep retyping",
        options: {
          refresh: { type: "boolean", description: "Rescan prompt history, cached threads included" },
          json,
        },
        async run({ options }) {
          let result = await miner.read(options.refresh);
          if (!result.enabled)
            return {
              exitCode: 0,
              stdout:
                "History mining is off — enable it with `bb plugin config prompts set mineHistory on`.",
            };
          // A mine is hundreds of history round-trips, so the CLI only ever waits
          // on it when there is nothing at all to print — and then only briefly,
          // rather than holding the shared event loop for the scan.
          if (result.computing && result.computedAt === 0) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              miner.inFlight() ?? Promise.resolve(),
              new Promise((resolve) => {
                timer = setTimeout(resolve, CLI_SCAN_WAIT_MS);
              }),
            ]);
            clearTimeout(timer);
            result = await miner.read(false);
          }
          if (options.json) return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
          const { suggestions } = result;
          if (suggestions.length === 0)
            return {
              exitCode: 0,
              stdout: result.computing
                ? "Scanning prompt history… re-run `bb prompts suggest` in a moment."
                : `No suggestions from ${result.considered} prompts — everything you repeat is already a snippet.`,
            };
          const lines = suggestions.map((suggestion) => {
            const tokens = suggestion.tokens.map((token) => `{{${token}}}`).join(" ");
            return [
              `${String(suggestion.count).padStart(3)}×  ${suggestion.title}${tokens ? `  ${tokens}` : ""}`,
              `      ${suggestion.body.replace(/\s+/g, " ").slice(0, 160)}`,
            ].join("\n");
          });
          return {
            exitCode: 0,
            stdout: [
              `${suggestions.length} suggestion(s) from ${result.considered} of ${result.analyzed} prompts:`,
              ...lines,
              "",
              ...(result.computing ? ["A rescan is running — re-run for the updated list.", ""] : []),
              "Save one with: bb prompts snip-add --title <t> <body…>",
            ].join("\n"),
          };
        },
      }),
    },
  });
}
