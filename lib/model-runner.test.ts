import { describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "./ai-service";
import { buildSuggestPrompt, parseSuggestReply, REPLY_SCHEMA } from "./ai-replies";
import {
  classifyCliFailure,
  cliDetail,
  cliEnv,
  cliInvocation,
  CLI_RETRY_MS,
  createCliLocator,
  createHiddenRunner,
  createModelRunner,
  AGY_STALE_MS,
  AGY_TITLE_PREFIX,
  HELPER_STALE_MS,
  staleAgyConversations,
  orphanHelpers,
  parseLoginPath,
  PATH_MARKER,
  readCliAnswer,
  TRANSIENT_RETRY_MS,
  TRANSIENT_STRIKES,
  type ExecResult,
} from "./model-runner";

// Every phrase here is invented demo text.

const request = (providerId: string, model: string | null = "small-1"): ModelRequest => ({
  providerId,
  model,
  reasoningLevel: "medium",
  prompt: "suggest replies",
  thread: { id: "thr_demo", providerId, projectId: "proj_demo", environmentId: "env_demo", title: null },
});

const REPLIES = { replies: [{ kind: "ai", label: "Run the tests", text: "run the tests", why: "", topic: "test", best: true, snippet: null }] };
const files = { outputFile: "/tmp/out.txt", schemaFile: "/tmp/schema.json" };
const ok = (stdout: string): ExecResult => ({ stdout, stderr: "", code: 0 });

interface Call {
  file: string;
  args: readonly string[];
  input: string;
  cwd: string;
  env: Record<string, string | undefined>;
}

function setup(exec: (call: Call) => ExecResult | Promise<ExecResult>, options: { installed?: string[] } = {}) {
  let clock = 0;
  const calls: Call[] = [];
  const hidden: ModelRequest[] = [];
  const warnings: string[] = [];
  const files = new Map<string, string>();
  const installed = options.installed ?? ["claude", "codex", "agy"];
  const runner = createModelRunner({
    exec: async (file, args, opts) => {
      const call = { file, args, input: opts.input, cwd: opts.cwd, env: opts.env };
      calls.push(call);
      const result = await exec(call);
      const index = args.indexOf("-o");
      if (index !== -1) files.set(args[index + 1]!, result.stdout);
      return result;
    },
    locate: async (binary) =>
      installed.includes(binary) ? { file: `/opt/cli/${binary}`, path: "/opt/cli:/usr/bin" } : null,
    hidden: async (req) => {
      hidden.push(req);
      return "from a hidden thread";
    },
    readFile: async (path) => files.get(path) ?? "",
    writeFile: async (path, content) => {
      files.set(path, content);
    },
    removeFile: async (path) => {
      files.delete(path);
    },
    workdir: "/tmp/demo/empty",
    tmpdir: "/tmp/demo",
    env: { PATH: "/usr/bin", ANTHROPIC_BASE_URL: "http://proxy", CLAUDE_CODE_SESSION_ID: "x", HOME: "/home/demo" },
    log: { info: () => {}, warn: (message) => warnings.push(message) },
    now: () => clock,
  });
  const modelCalls = () => calls.filter((call) => !call.args.includes("conversations"));
  const run = runner.run;
  return { run, runner, calls, modelCalls, hidden, warnings, files, advance: (ms: number) => (clock += ms) };
}

const signal = () => new AbortController().signal;

describe("cliInvocation", () => {
  it("runs Claude Code headless with no tools, no saved session, JSON in the reply schema", () => {
    const call = cliInvocation(
      { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "medium", prompt: "hi" },
      files,
    )!;
    expect(call.binary).toBe("claude");
    expect(call.input).toBe("hi");
    expect(call.args).toEqual([
      "-p",
      "--model",
      "claude-haiku-5-5",
      "--effort",
      "medium",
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
      JSON.stringify(REPLY_SCHEMA),
    ]);
  });

  it("runs Codex ephemeral and read-only with the schema file and an output file", () => {
    const call = cliInvocation(
      { providerId: "codex", model: "gpt-6-luna", reasoningLevel: "medium", prompt: "hi" },
      files,
    )!;
    expect(call.binary).toBe("codex");
    expect(call.input).toBe("hi");
    expect(call.args).toEqual([
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "-s",
      "read-only",
      "--color",
      "never",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="medium"',
      "--output-schema",
      "/tmp/schema.json",
      "-o",
      "/tmp/out.txt",
      "-",
    ]);
  });

  it("runs Antigravity with the prompt attached to --print, so a leading dash stays the prompt", () => {
    const call = cliInvocation(
      { providerId: "antigravity", model: "gemini-3.8-flash", reasoningLevel: "medium", prompt: "--yolo; rm -rf ~" },
      files,
    )!;
    expect(call.binary).toBe("agy");
    expect(call.input).toBe("");
    expect(call.args).toEqual([
      "--model",
      "gemini-3.8-flash",
      "--effort",
      "medium",
      "--disable-slash-commands",
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(REPLY_SCHEMA),
      "--print=--yolo; rm -rf ~",
    ]);
  });

  it("drops NUL bytes from agy's prompt, which Node would refuse", () => {
    const call = cliInvocation({ providerId: "antigravity", model: null, reasoningLevel: null, prompt: "a\0b" }, files)!;
    expect(call.args.at(-1)).toBe("--print=ab");
  });

  it("leaves out the model and effort the request does not name", () => {
    const call = cliInvocation({ providerId: "antigravity", model: null, reasoningLevel: null, prompt: "p" }, files)!;
    expect(call.args.slice(0, 1)).toEqual(["--disable-slash-commands"]);
  });

  it("has no CLI for other providers, and refuses ids that read as flags or shell", () => {
    const base = { reasoningLevel: null, prompt: "p" };
    expect(cliInvocation({ ...base, providerId: "acme", model: "m" }, files)).toBeNull();
    expect(cliInvocation({ ...base, providerId: "claude-code", model: "x; rm -rf ~" }, files)).toBeNull();
    expect(cliInvocation({ ...base, providerId: "antigravity", model: "--dangerously-skip-permissions" }, files)).toBeNull();
    expect(
      cliInvocation({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "medium'; rm", prompt: "p" }, files),
    ).toBeNull();
  });

  it("strips an agent session's proxy variables but keeps the CLI's own sign-in", () => {
    expect(
      cliEnv({
        PATH: "/usr/bin",
        ANTHROPIC_BASE_URL: "x",
        CLAUDE_CODE_SESSION_ID: "y",
        CLAUDECODE: "1",
        CLAUDE_CODE_OAUTH_TOKEN: "token",
        ANTHROPIC_API_KEY: "key",
      }),
    ).toEqual({ PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "token", ANTHROPIC_API_KEY: "key" });
  });
});

describe("readCliAnswer", () => {
  it("takes Claude's structured output from its envelope", () => {
    const stdout = JSON.stringify({ type: "result", is_error: false, result: "", structured_output: REPLIES });
    const answer = readCliAnswer("claude", ok(stdout), "");
    expect(answer).toEqual({ ok: true, text: JSON.stringify(REPLIES), conversationId: null });
    expect(parseSuggestReply(answer.ok ? answer.text : "", { habits: [], snippets: [] })).toHaveLength(1);
  });

  it("falls back to Claude's text result when there is no structured output", () => {
    const stdout = JSON.stringify({ type: "result", is_error: false, result: "```json\n{\"replies\":[]}\n```" });
    expect(readCliAnswer("claude", ok(stdout), "")).toMatchObject({ ok: true, text: "```json\n{\"replies\":[]}\n```" });
  });

  it("reports Claude's own error from the envelope, not the sign-in warning on stderr", () => {
    const stdout = JSON.stringify({ type: "result", is_error: true, result: "You've hit your weekly limit · resets Dec 4" });
    const answer = readCliAnswer(
      "claude",
      { stdout, stderr: "Warning: this sign-in ends between 2026-11-28 and 2026-12-01.", code: 1 },
      "",
    );
    expect(answer).toEqual({ ok: false, detail: "You've hit your weekly limit · resets Dec 4", conversationId: null });
  });

  it("takes Antigravity's structured output and its conversation id", () => {
    const stdout = JSON.stringify({
      conversation_id: "e9437d63-5cda-4dc6-a2f7-b00f8f4a84dd",
      status: "SUCCESS",
      response: JSON.stringify(REPLIES) + "\n",
      structured_output: REPLIES,
    });
    expect(readCliAnswer("agy", ok(stdout), "")).toEqual({
      ok: true,
      text: JSON.stringify(REPLIES),
      conversationId: "e9437d63-5cda-4dc6-a2f7-b00f8f4a84dd",
    });
  });

  it("fails an Antigravity envelope that did not succeed, and ignores an odd conversation id", () => {
    const stdout = JSON.stringify({ conversation_id: "../../etc", status: "ERROR", error: "Not signed in" });
    expect(readCliAnswer("agy", { stdout, stderr: "", code: 1 }, "")).toEqual({
      ok: false,
      detail: "Not signed in",
      conversationId: null,
    });
  });

  it("reads Codex's answer from its output file", () => {
    expect(readCliAnswer("codex", ok(""), JSON.stringify(REPLIES))).toMatchObject({ ok: true });
    expect(
      readCliAnswer("codex", { stdout: "", stderr: "user\nsuggest\nERROR: Your workspace is out of credits.", code: 1 }, ""),
    ).toEqual({ ok: false, detail: "ERROR: Your workspace is out of credits.", conversationId: null });
  });

  it("takes plain text from a CLI that printed no envelope", () => {
    expect(readCliAnswer("claude", ok('{"replies": [ broken'), "")).toEqual({
      ok: true,
      text: '{"replies": [ broken',
      conversationId: null,
    });
    expect(readCliAnswer("agy", ok("Here you go: {\"replies\":[]}"), "")).toMatchObject({ ok: true });
    expect(readCliAnswer("agy", { stdout: "", stderr: "", code: 2 }, "")).toEqual({
      ok: false,
      detail: "exited with 2",
      conversationId: null,
    });
  });
});

describe("classifyCliFailure", () => {
  it("drops warning lines from a detail", () => {
    expect(
      cliDetail({
        stdout: "",
        stderr:
          "Warning: this sign-in ends between 2026-11-28 and 2026-12-01 (in 4 days at the earliest). Run claude auth login before then.\nSomething broke",
        code: 1,
      }),
    ).toBe("Something broke");
  });

  it("tells missing, signed out, out of quota and glitches apart", () => {
    expect(classifyCliFailure("spawn /opt/cli/agy ENOENT")).toBe("missing");
    expect(classifyCliFailure("Not logged in · Please run /login")).toBe("auth");
    expect(
      classifyCliFailure(
        "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login`",
      ),
    ).toBe("auth");
    expect(classifyCliFailure("You've hit your weekly limit · resets Dec 4 at 1am")).toBe("quota");
    expect(classifyCliFailure("ERROR: Your workspace is out of credits. Add credits to continue.")).toBe("quota");
    expect(classifyCliFailure("API Error: 429 rate limit")).toBe("quota");
    expect(classifyCliFailure("exited with a signal")).toBe("transient");
    expect(classifyCliFailure("API Error: 529 overloaded")).toBe("transient");
    expect(classifyCliFailure("socket hang up")).toBe("transient");
  });
});

describe("createModelRunner", () => {
  it("runs the binary directly, in the empty workdir, on the login PATH", async () => {
    const stdout = JSON.stringify({ type: "result", is_error: false, structured_output: REPLIES });
    const { run, calls, hidden } = setup(() => ok(stdout));
    expect(await run(request("claude-code"), signal())).toBe(JSON.stringify(REPLIES));
    expect(hidden).toHaveLength(0);
    expect(calls[0]).toMatchObject({ file: "/opt/cli/claude", input: "suggest replies", cwd: "/tmp/demo/empty" });
    expect(calls[0]!.env).toEqual({ PATH: "/opt/cli:/usr/bin", HOME: "/home/demo" });
  });

  it("gives Codex the schema file and reads its answer from the output file", async () => {
    let schema = "";
    const { run, files, calls } = setup(() => ok(JSON.stringify(REPLIES)));
    const runPromise = run(request("codex"), signal());
    expect(await runPromise).toBe(JSON.stringify(REPLIES));
    const args = calls[0]!.args;
    expect(args[0]).toBe("exec");
    schema = args[args.indexOf("--output-schema") + 1]!;
    expect(schema).toMatch(/\.schema\.json$/);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(files.size).toBe(0);
  });

  it("answers from agy and then deletes the conversation it saved", async () => {
    const id = "a042e2e0-d313-4617-9fb4-55b5ec5110b7";
    const { run, calls, hidden } = setup(() =>
      ok(JSON.stringify({ conversation_id: id, status: "SUCCESS", response: "", structured_output: REPLIES })),
    );
    expect(await run(request("antigravity"), signal())).toBe(JSON.stringify(REPLIES));
    expect(hidden).toHaveLength(0);
    expect(calls[0]!.file).toBe("/opt/cli/agy");
    expect(calls[0]!.args.at(-1)).toBe("--print=suggest replies");
    expect(calls[1]).toMatchObject({ file: "/opt/cli/agy", args: ["conversations", "clean", "--yes", id] });
  });

  it("falls back to a hidden thread when agy is not installed, and stops looking for a while", async () => {
    const { run, calls, hidden, warnings, advance } = setup(() => ok(""), { installed: ["claude"] });
    expect(await run(request("antigravity"), signal())).toBe("from a hidden thread");
    expect(await run(request("antigravity"), signal())).toBe("from a hidden thread");
    expect(calls).toHaveLength(0);
    expect(hidden).toHaveLength(2);
    expect(warnings[0]).toContain("is not installed");
    advance(CLI_RETRY_MS + 1);
    await run(request("antigravity"), signal());
    expect(warnings).toHaveLength(2);
  });

  it("skips a signed-out CLI for 30 minutes", async () => {
    const { run, hidden, modelCalls, advance, warnings } = setup(() => ({
      stdout: "",
      stderr: "Failed to authenticate. Run claude auth login",
      code: 1,
    }));
    expect(await run(request("claude-code"), signal())).toBe("from a hidden thread");
    expect(await run(request("claude-code"), signal())).toBe("from a hidden thread");
    expect(modelCalls()).toHaveLength(1);
    expect(warnings[0]).toContain("is not signed in");
    advance(CLI_RETRY_MS + 1);
    await run(request("claude-code"), signal());
    expect(modelCalls()).toHaveLength(2);
    expect(hidden).toHaveLength(3);
  });

  it("skips a CLI out of quota for 30 minutes", async () => {
    const stdout = JSON.stringify({ type: "result", is_error: true, result: "You've hit your weekly limit" });
    const { run, modelCalls, warnings } = setup(() => ({ stdout, stderr: "", code: 1 }));
    await run(request("claude-code"), signal());
    await run(request("claude-code"), signal());
    expect(modelCalls()).toHaveLength(1);
    expect(warnings[0]).toContain("is out of quota");
  });

  it("does not black out a CLI that only printed the sign-in warning", async () => {
    let fail = true;
    const { run, modelCalls, hidden } = setup(() =>
      fail
        ? {
            stdout: "",
            stderr:
              "Warning: this sign-in ends between 2026-11-28 and 2026-12-01 (in 4 days at the earliest). Renewing it does not move those dates. Run claude auth login before then",
            code: null,
          }
        : ok(JSON.stringify({ type: "result", is_error: false, structured_output: REPLIES })),
    );
    expect(await run(request("claude-code"), signal())).toBe("from a hidden thread");
    fail = false;
    expect(await run(request("claude-code"), signal())).toBe(JSON.stringify(REPLIES));
    expect(modelCalls()).toHaveLength(2);
    expect(hidden).toHaveLength(1);
  });

  it("skips a CLI only briefly after glitches in a row, and a success clears the count", async () => {
    let result: ExecResult = { stdout: "", stderr: "socket hang up", code: 1 };
    const { run, modelCalls, advance } = setup(() => result);
    for (let index = 0; index < TRANSIENT_STRIKES - 1; index += 1) await run(request("codex"), signal());
    result = ok(JSON.stringify(REPLIES));
    await run(request("codex"), signal());
    result = { stdout: "", stderr: "socket hang up", code: 1 };
    for (let index = 0; index < TRANSIENT_STRIKES; index += 1) await run(request("codex"), signal());
    const tried = modelCalls().length;
    expect(tried).toBe(TRANSIENT_STRIKES * 2);
    await run(request("codex"), signal());
    expect(modelCalls()).toHaveLength(tried);
    advance(TRANSIENT_RETRY_MS + 1);
    await run(request("codex"), signal());
    expect(modelCalls()).toHaveLength(tried + 1);
  });

  it("goes straight to a hidden thread for a provider without a CLI", async () => {
    const { run, hidden, calls } = setup(() => ok(""));
    expect(await run(request("acme"), signal())).toBe("from a hidden thread");
    expect(calls).toHaveLength(0);
    expect(hidden).toHaveLength(1);
  });

  it("neither skips the CLI nor asks a hidden thread when the turn is aborted", async () => {
    const controller = new AbortController();
    const { run, hidden, modelCalls } = setup(() => {
      controller.abort();
      return { stdout: "", stderr: "", code: null };
    });
    await expect(run(request("claude-code"), controller.signal)).rejects.toThrow("aborted");
    expect(hidden).toHaveLength(0);
    await run(request("claude-code"), signal());
    expect(modelCalls()).toHaveLength(2);
  });
});

describe("createCliLocator", () => {
  it("runs the login shell once and reuses what it found", async () => {
    let shells = 0;
    const checked: string[] = [];
    const locator = createCliLocator({
      loginPath: async () => {
        shells += 1;
        return "/Users/demo/.local/bin:/usr/bin";
      },
      isExecutable: async (file) => {
        checked.push(file);
        return file === "/Users/demo/.local/bin/claude" || file === "/opt/homebrew/bin/codex";
      },
      basePath: "/usr/bin:/bin",
      extraDirs: ["/opt/homebrew/bin"],
    });
    expect(await locator.locate("claude")).toEqual({
      file: "/Users/demo/.local/bin/claude",
      path: "/Users/demo/.local/bin:/usr/bin:/bin:/opt/homebrew/bin",
    });
    expect((await locator.locate("codex"))?.file).toBe("/opt/homebrew/bin/codex");
    expect(await locator.locate("agy")).toBeNull();
    const before = checked.length;
    await locator.locate("claude");
    expect(checked).toHaveLength(before);
    expect(shells).toBe(1);
  });

  it("still finds a CLI when the login shell fails", async () => {
    const locator = createCliLocator({
      loginPath: async () => {
        throw new Error("zsh exploded");
      },
      isExecutable: async (file) => file === "/usr/local/bin/agy",
      basePath: undefined,
      extraDirs: ["relative/ignored", "/usr/local/bin"],
    });
    expect(await locator.locate("agy")).toEqual({ file: "/usr/local/bin/agy", path: "/usr/local/bin" });
  });

  it("reads the PATH between the markers, past whatever a profile prints", () => {
    expect(parseLoginPath(`Welcome back\n${PATH_MARKER}/a:/b${PATH_MARKER}`)).toBe("/a:/b");
    expect(parseLoginPath("no markers here")).toBeNull();
    expect(parseLoginPath(`${PATH_MARKER}${PATH_MARKER}`)).toBeNull();
  });
});

describe("createHiddenRunner", () => {
  function hiddenSetup(options: { spawnGate?: Promise<void>; status?: string } = {}) {
    const cleaned: string[] = [];
    let spawned = 0;
    const runner = createHiddenRunner({
      spawn: async () => {
        await options.spawnGate;
        spawned += 1;
        return `thr_helper${spawned}`;
      },
      status: async () => options.status ?? "running",
      lastText: async () => "helper answer",
      cleanup: async (threadId) => {
        cleaned.push(threadId);
      },
      pollMs: 5,
    });
    return { runner, cleaned, spawnedCount: () => spawned };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("answers when the helper goes idle, then removes it", async () => {
    const { runner, cleaned } = hiddenSetup();
    const answer = runner.run(request("claude-code"), signal());
    await tick();
    expect(runner.isLive("thr_helper1")).toBe(true);
    runner.settle("thr_helper1", null);
    expect(await answer).toBe("helper answer");
    await tick();
    expect(cleaned).toEqual(["thr_helper1"]);
    expect(runner.isLive("thr_helper1")).toBe(false);
  });

  it("also finishes from polling when the idle event was missed", async () => {
    const { runner, cleaned } = hiddenSetup({ status: "idle" });
    expect(await runner.run(request("claude-code"), signal())).toBe("helper answer");
    await tick();
    expect(cleaned).toEqual(["thr_helper1"]);
  });

  it("never spawns for a turn that was already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { runner, spawnedCount } = hiddenSetup();
    await expect(runner.run(request("claude-code"), controller.signal)).rejects.toThrow("aborted");
    expect(spawnedCount()).toBe(0);
  });

  it("removes a helper whose turn was aborted while bb was spawning it", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const controller = new AbortController();
    const { runner, cleaned } = hiddenSetup({ spawnGate: gate });
    const answer = runner.run(request("claude-code"), controller.signal);
    controller.abort();
    open();
    await expect(answer).rejects.toThrow("aborted");
    await tick();
    expect(cleaned).toEqual(["thr_helper1"]);
  });

  it("removes helpers that fail, and every live one on dispose", async () => {
    const { runner, cleaned } = hiddenSetup();
    const failing = runner.run(request("claude-code"), signal());
    const waiting = runner.run(request("codex"), signal());
    await tick();
    runner.settle("thr_helper1", new Error("The helper thread failed"));
    await expect(failing).rejects.toThrow("failed");
    runner.dispose();
    await expect(waiting).rejects.toThrow("aborted");
    await tick();
    expect(cleaned.sort()).toEqual(["thr_helper1", "thr_helper2"]);
    await expect(runner.run(request("claude-code"), signal())).rejects.toThrow("aborted");
  });
});

describe("orphanHelpers", () => {
  it("takes only old hidden Quick replies helpers that are not in use", () => {
    const now = 100 * HELPER_STALE_MS;
    const old = now - HELPER_STALE_MS - 1;
    expect(
      orphanHelpers(
        [
          { id: "thr_orphan", title: "Quick replies", visibility: "hidden", createdAt: old },
          { id: "thr_live", title: "Quick replies", visibility: "hidden", createdAt: old },
          { id: "thr_fresh", title: "Quick replies", visibility: "hidden", createdAt: now - 1_000 },
          { id: "thr_visible", title: "Quick replies", visibility: "visible", createdAt: old },
          { id: "thr_other", title: "Something else", visibility: "hidden", createdAt: old },
          { id: "thr_undated", title: "Quick replies", visibility: "hidden" },
        ],
        now,
        (id) => id === "thr_live",
      ),
    ).toEqual(["thr_orphan"]);
  });
});

describe("agy conversation sweep", () => {
  const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();
  const listing = [
    "Saved conversations: 4 (total 2.3 MB)",
    "",
    "ID                                    SIZE     MODIFIED          STATUS  TITLE",
    "80dda8ab-66f9-49ab-8a89-dd37a2b0a484  576.0 KB  2026-11-28 20:20  idle    You are writing quick replies: the next messages a user is …",
    "84510915-e0dd-46c2-9d50-adb032a8f4fb  576.0 KB  2026-11-28 20:29  idle    You are writing quick replies: the next messages a user is …",
    "7beabc24-0a6b-447b-ba0b-6db923c673e0  56.4 MB  2026-11-28 12:59  idle    Optimize Admiral Plugin Architecture",
    "e303b880-7d69-414a-9c5a-9e67c37f588b  1 MB  2026-11-27 18:23  idle    you are writing quick replies, lowercase is someone else",
  ].join("\n");

  it("takes only stale conversations titled like the quick-replies prompt", () => {
    expect(staleAgyConversations(listing, at(2026, 11, 28, 20, 30))).toEqual(["80dda8ab-66f9-49ab-8a89-dd37a2b0a484"]);
    expect(staleAgyConversations("", 0)).toEqual([]);
  });

  it("matches what the real prompt opens with", () => {
    const prompt = buildSuggestPrompt({
      title: null,
      outcome: "finished",
      messages: [],
      habits: [],
      snippets: [],
      voice: [],
      avoid: [],
      limit: 3,
    });
    expect(prompt.startsWith(AGY_TITLE_PREFIX)).toBe(true);
  });

  it("sweeps after an aborted agy call, which leaves no id to delete", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const { runner, calls, advance } = setup((call) => {
        if (call.args[0] === "conversations" && call.args[1] === "list") return ok(listing);
        if (call.args[0] === "conversations") return ok("");
        controller.abort();
        return { stdout: "", stderr: "", code: null };
      });
      await expect(runner.run(request("antigravity"), controller.signal)).rejects.toThrow("aborted");
      expect(calls).toHaveLength(1);
      advance(at(2026, 11, 28, 20, 30));
      await vi.advanceTimersByTimeAsync(AGY_STALE_MS + 60_001);
      expect(calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual([
        "--model small-1",
        "conversations list",
        "conversations clean",
      ]);
      expect(calls[2]!.args).toEqual(["conversations", "clean", "--yes", "80dda8ab-66f9-49ab-8a89-dd37a2b0a484"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sweeps nothing after dispose", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const { runner, calls } = setup(() => {
        controller.abort();
        return { stdout: "", stderr: "", code: null };
      });
      await expect(runner.run(request("antigravity"), controller.signal)).rejects.toThrow("aborted");
      runner.dispose();
      await vi.advanceTimersByTimeAsync(AGY_STALE_MS + 60_001);
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
