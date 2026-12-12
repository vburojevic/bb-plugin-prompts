// End-to-end tests for the wiring: rpc handlers, the idle timer, thread
// lifecycle, the native-queue bridge, the CLI, and the agent tools.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import type { PluginCliContext, PluginThreadEventName, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import plugin, { AGENT_SKILLS } from "./server";
import type { Signal } from "./lib/operations";

type Thread = ReturnType<typeof makeThreadResponse>;

interface QueuedMessage {
  id: string;
  content: { type: string; text?: string }[];
  updatedAt: number;
}

interface SetupOptions {
  settings?: Record<string, string>;
  /** Reject `threads.send` with this message instead of recording it. */
  sendError?: string | null;
}

/**
 * The SDK's fake host drives server.ts; the world behind `bb.sdk` (threads,
 * bb's native queue, prompt history, sends) is the small state below.
 */
async function setup(options: SetupOptions = {}) {
  const threads = new Map<string, Thread>();
  const queued = new Map<string, QueuedMessage[]>();
  const sends: { threadId: string; text: string }[] = [];
  const promptHistory = new Map<string, unknown[]>();
  const projects: { id: string; name: string }[] = [];
  const sendError = options.sendError ?? null;
  /** Threads whose sends wait until the test releases them. */
  const sendGates = new Map<string, Promise<void>>();

  function threadOf(threadId: string): Thread {
    const thread = threads.get(threadId);
    if (!thread) throw new Error(`No thread ${threadId}`);
    return thread;
  }
  function queueOf(threadId: string): QueuedMessage[] {
    const list = queued.get(threadId) ?? [];
    queued.set(threadId, list);
    return list;
  }
  const textOf = (parts: readonly { text?: string }[]) =>
    parts.map((part) => part.text ?? "").join("\n");

  const { bb, harness: host } = createFakePluginHost({
    pluginId: "prompts",
    settings: options.settings,
    agentSkillIds: ["prompt-queue"],
    sdk: {
      threads: {
        send: async ({ threadId, input }) => {
          if (sendError !== null) throw new Error(sendError);
          threadOf(threadId);
          await sendGates.get(threadId);
          sends.push({ threadId, text: textOf(input as { text?: string }[]) });
          return { id: "msg" };
        },
        get: async ({ threadId }) => threadOf(threadId),
        list: async ({ limit }) => [...threads.values()].slice(0, limit),
        promptHistory: async ({ threadId }) => promptHistory.get(`thread:${threadId}`) ?? [],
        queuedMessages: {
          list: async ({ threadId }) => {
            threadOf(threadId);
            return queueOf(threadId);
          },
          create: async ({ threadId, input }) => {
            const list = queueOf(threadId);
            list.push({
              id: `qm_${list.length + 1}`,
              content: input as QueuedMessage["content"],
              updatedAt: 1,
            });
            return { id: `qm_${list.length}` };
          },
          delete: async ({ threadId, queuedMessageId }) => {
            const list = queueOf(threadId);
            const index = list.findIndex((message) => message.id === queuedMessageId);
            if (index < 0) throw new Error("no such queued message");
            list.splice(index, 1);
          },
          send: async ({ threadId, queuedMessageId }) => {
            const list = queueOf(threadId);
            const index = list.findIndex((message) => message.id === queuedMessageId);
            if (index < 0) throw new Error("no such queued message");
            const [message] = list.splice(index, 1);
            sends.push({ threadId, text: textOf(message!.content) });
          },
        },
      },
      projects: {
        list: async () => projects,
        promptHistory: async ({ projectId }) => promptHistory.get(`project:${projectId}`) ?? [],
      },
    },
  });

  let signalMark = 0;
  const harness = {
    host,
    /** The plugin's own database, as the factory opened it. */
    db: () => bb.storage.database(),
    /** Hold every send to one thread until the returned release is called. */
    holdSends(threadId: string): () => void {
      let release = () => {};
      sendGates.set(threadId, new Promise<void>((resolve) => (release = resolve)));
      return () => {
        sendGates.delete(threadId);
        release();
      };
    },
    sends,
    queued,
    /** Every realtime signal since the last `clearSignals`, oldest first. */
    get signals(): Signal[] {
      return host.inspection.realtimeSignals.slice(signalMark).map((entry) => entry.payload as Signal);
    },
    clearSignals() {
      signalMark = host.inspection.realtimeSignals.length;
    },
    addThread(thread: Partial<Thread> & { id: string }): Thread {
      const full = makeThreadResponse({ projectId: "prj_1", title: thread.id, status: "idle", ...thread });
      threads.set(full.id, full);
      return full;
    },
    addProject(project: { id: string; name: string }) {
      projects.push(project);
    },
    setPromptHistory(key: string, entries: unknown[]) {
      promptHistory.set(key, entries);
    },
    async callRpc<T = unknown>(method: string, input: unknown): Promise<T> {
      return (await host.behavior.callRpc(method, input)) as T;
    },
    async emit<E extends PluginThreadEventName>(event: E, payload: PluginThreadEventPayloads[E]) {
      const { errors } = await host.behavior.emitThreadEvent(event, payload);
      if (errors.length > 0) throw errors[0];
    },
    runSchedule: (name: string) => host.behavior.runSchedule(name),
    scheduleNames: () => host.inspection.registrations.schedules.map((entry) => entry.name),
    runCli: (argv: string[], ctx: PluginCliContext = {}) => host.behavior.runCli(argv, ctx),
    callTool: (name: string, input: unknown, ctx: { threadId?: string; projectId?: string } = {}) =>
      host.behavior.callAgentTool(name, input, ctx),
    /**
     * bb always names a thread, and the fake host fills one in, so the tools'
     * own no-thread guard is reachable only through the registration itself.
     */
    async callToolWithoutThread(name: string, input: unknown) {
      const tool = host.inspection.registrations.agentTools.find((entry) => entry.name === name);
      if (!tool) throw new Error(`No tool ${name}`);
      const parsed = tool.parse(input);
      if (!parsed.ok) throw new Error(parsed.error);
      return tool.execute(parsed.value, {
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof tool.execute>[1]);
    },
    toolNames: () => host.inspection.registrations.agentTools.map((tool) => tool.name),
    mention(id: string) {
      const provider = host.inspection.registrations.mentionProviders.find((entry) => entry.id === id);
      if (!provider) throw new Error(`No mention provider ${id}`);
      return provider;
    },
    instructionsFor(ctx: { threadId: string; projectId: string }) {
      return host.inspection.registrations.instructionProvider?.(ctx) ?? null;
    },
    /** What bb would offer an agent: the tools and skills configure() selects. */
    async agentSelection() {
      const { tools, skills } = await host.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext(),
      );
      return { tools: tools.map((tool) => tool.name), skills };
    },
    setSettings: (values: Record<string, string>) => host.behavior.setSettings(values),
    dispose: () => host.lifecycle.dispose(),
  };

  harness.addThread({ id: "t1", projectId: "prj_1", title: "Fix the flaky test" });
  harness.addThread({ id: "t2", projectId: "prj_1", title: "Other thread" });
  harness.addProject({ id: "prj_1", name: "Acme Storefront" });
  await plugin(bb);
  // The factory reads settings asynchronously; let that land before asserting
  // on anything that depends on them. Microtasks only: some suites fake timers.
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
  return harness;
}

type FakeHarness = Awaited<ReturnType<typeof setup>>;

function idleEvent(harness: FakeHarness, threadId: string) {
  return { thread: harness.addThread({ id: threadId }), lastAssistantText: null };
}

describe("queueing", () => {
  it("queues, lists, and separates the three scopes", async () => {
    const harness = await setup();
    await harness.callRpc("addPrompt", {
      text: "thread one",
      scope: "thread",
      threadId: "t1",
      projectId: null,
      autoSend: false,
    });
    await harness.callRpc("addPrompt", {
      text: "project one",
      scope: "project",
      threadId: null,
      projectId: "prj_1",
      autoSend: false,
    });
    await harness.callRpc("addPrompt", {
      text: "global one",
      scope: "global",
      threadId: null,
      projectId: null,
      autoSend: false,
    });

    const listed = await harness.callRpc<{
      threadPrompts: { text: string; projectId: string | null }[];
      projectPrompts: { text: string }[];
      globalPrompts: { text: string }[];
    }>("listPrompts", { threadId: "t1", projectId: "prj_1" });
    expect(listed.threadPrompts.map((p) => p.text)).toEqual(["thread one"]);
    expect(listed.projectPrompts.map((p) => p.text)).toEqual(["project one"]);
    expect(listed.globalPrompts.map((p) => p.text)).toEqual(["global one"]);
    // A thread prompt learns its project, so it can be promoted later.
    expect(listed.threadPrompts[0]!.projectId).toBe("prj_1");
  });

  it("refuses a scope move with no owner instead of orphaning the prompt", async () => {
    const harness = await setup();
    const { prompt } = await harness.callRpc<{ prompt: { id: string } }>("addPrompt", {
      text: "keep me",
      scope: "global",
      threadId: null,
      projectId: null,
      autoSend: false,
    });
    const moved = await harness.callRpc<{ prompt: unknown; error: string | null }>(
      "movePrompt",
      { id: prompt.id, scope: "thread", threadId: null, projectId: null },
    );
    expect(moved.prompt).toBeNull();
    expect(moved.error).toMatch(/needs a threadId/i);
    // Still exactly where it was — not lost to a list nobody queries.
    const listed = await harness.callRpc<{ globalPrompts: unknown[] }>("listPrompts", {
      threadId: null,
      projectId: null,
    });
    expect(listed.globalPrompts).toHaveLength(1);
  });

  it("moves a prompt to a named thread and back to the project", async () => {
    const harness = await setup();
    const { prompt } = await harness.callRpc<{ prompt: { id: string } }>("addPrompt", {
      text: "move me",
      scope: "global",
      threadId: null,
      projectId: null,
      autoSend: false,
    });
    await harness.callRpc("movePrompt", {
      id: prompt.id,
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
    });
    let listed = await harness.callRpc<{ threadPrompts: unknown[]; projectPrompts: unknown[] }>("listPrompts", {
      threadId: "t1",
      projectId: "prj_1",
    });
    expect(listed.threadPrompts).toHaveLength(1);

    await harness.callRpc("movePrompt", {
      id: prompt.id,
      scope: "project",
      threadId: null,
      projectId: "prj_1",
    });
    listed = await harness.callRpc<{ threadPrompts: unknown[]; projectPrompts: unknown[] }>(
      "listPrompts",
      { threadId: "t1", projectId: "prj_1" },
    );
    expect(listed.threadPrompts).toHaveLength(0);
    expect(listed.projectPrompts).toHaveLength(1);
  });

  it("reports a rejected reorder rather than silently ignoring it", async () => {
    const harness = await setup();
    const { prompt } = await harness.callRpc<{ prompt: { id: string } }>("addPrompt", {
      text: "a",
      scope: "global",
      threadId: null,
      projectId: null,
      autoSend: false,
    });
    const result = await harness.callRpc<{ reordered: boolean }>("reorderPrompts", {
      scope: "global",
      threadId: null,
      projectId: null,
      ids: [prompt.id, "pq_missing"],
    });
    expect(result.reordered).toBe(false);
  });
});

describe("auto-send on idle", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function armed(harness: FakeHarness, threadId = "t1") {
    await harness.callRpc("addPrompt", {
      text: "follow-up",
      scope: "thread",
      threadId,
      projectId: "prj_1",
      autoSend: true,
    });
  }

  it("waits out the idle delay, then sends", async () => {
    const harness = await setup({ settings: { autoSendDelaySeconds: "20" } });
    await armed(harness);
    await harness.emit("thread.idle", idleEvent(harness, "t1"));
    expect(harness.sends).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(harness.sends).toEqual([{ threadId: "t1", text: "follow-up" }]);
  });

  /**
   * The regression this whole design exists for: `thread.idle` also fires when
   * the agent stops to ask a question. If the user answers inside the grace
   * window, nothing may fire — not even by a timer that was installed after
   * the cancel arrived.
   */
  it("never fires after the thread goes active again", async () => {
    const harness = await setup({ settings: { autoSendDelaySeconds: "20" } });
    await armed(harness);
    await harness.emit("thread.idle", idleEvent(harness, "t1"));
    // The user answers immediately.
    await harness.emit("thread.active", { thread: harness.addThread({ id: "t1" }) });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(harness.sends).toHaveLength(0);
  });

  it("drains one prompt per idle, in order", async () => {
    const harness = await setup({ settings: { autoSendDelaySeconds: "0" } });
    await harness.callRpc("addPrompt", {
      text: "first",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: true,
    });
    await harness.callRpc("addPrompt", {
      text: "second",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: true,
    });
    await harness.emit("thread.idle", idleEvent(harness, "t1"));
    await vi.advanceTimersByTimeAsync(10);
    expect(harness.sends.map((send) => send.text)).toEqual(["first"]);
    await harness.emit("thread.idle", idleEvent(harness, "t1"));
    await vi.advanceTimersByTimeAsync(10);
    expect(harness.sends.map((send) => send.text)).toEqual(["first", "second"]);
  });

  it("holds everything while the thread is paused", async () => {
    const harness = await setup({ settings: { autoSendDelaySeconds: "0" } });
    await armed(harness);
    await harness.callRpc("setPaused", { threadId: "t1", paused: true });
    await harness.emit("thread.idle", idleEvent(harness, "t1"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(harness.sends).toHaveLength(0);
  });

  it("re-queues a failed send with the error attached", async () => {
    const harness = await setup({
      settings: { autoSendDelaySeconds: "0" },
      sendError: "provider exploded",
    });
    await armed(harness);
    await harness.emit("thread.idle", idleEvent(harness, "t1"));
    await vi.advanceTimersByTimeAsync(10);
    const listed = await harness.callRpc<{
      threadPrompts: { lastError: string | null; status: string }[];
    }>("listPrompts", { threadId: "t1", projectId: "prj_1" });
    expect(listed.threadPrompts[0]!.status).toBe("queued");
    expect(listed.threadPrompts[0]!.lastError).toBe("provider exploded");
    expect(
      harness.signals.some((signal) => signal.kind === "send-failed"),
    ).toBe(true);
  });

  it("stays quiet for threads it holds nothing for", async () => {
    const harness = await setup();
    harness.clearSignals();
    await harness.emit("thread.idle", idleEvent(harness, "t2"));
    await harness.emit("thread.active", { thread: harness.addThread({ id: "t2" }) });
    // A publish per lifecycle transition is what made every open panel refetch
    // continuously while any agent was working.
    expect(harness.signals).toHaveLength(0);
  });

  it("picks up a changed idle delay without a reload", async () => {
    const harness = await setup({ settings: { autoSendDelaySeconds: "600" } });
    await harness.setSettings({ autoSendDelaySeconds: "1" });
    await armed(harness);
    await harness.emit("thread.idle", idleEvent(harness, "t1"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(harness.sends).toHaveLength(1);
  });

  it("clears pending timers on dispose", async () => {
    const harness = await setup({ settings: { autoSendDelaySeconds: "5" } });
    await armed(harness);
    await harness.emit("thread.idle", idleEvent(harness, "t1"));
    await harness.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sends).toHaveLength(0);
  });
});

describe("thread lifecycle", () => {
  it("keeps an archived thread's prompts on its project", async () => {
    const harness = await setup();
    await harness.callRpc("addPrompt", {
      text: "still worth asking",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: true,
    });
    await harness.emit("thread.archived", {
      thread: harness.addThread({ id: "t1", title: "Fix the flaky test" }),
    });
    await Promise.resolve();
    const listed = await harness.callRpc<{
      threadPrompts: unknown[];
      projectPrompts: { text: string; originThreadTitle: string | null; autoSend: boolean }[];
    }>("listPrompts", { threadId: "t1", projectId: "prj_1" });
    expect(listed.threadPrompts).toHaveLength(0);
    expect(listed.projectPrompts.map((p) => p.text)).toEqual(["still worth asking"]);
    expect(listed.projectPrompts[0]!.originThreadTitle).toBe("Fix the flaky test");
    // Nothing to idle on any more, so the arming is dropped with the move.
    expect(listed.projectPrompts[0]!.autoSend).toBe(false);
  });

  it("keeps a deleted thread's prompts too — the writing was the user's", async () => {
    const harness = await setup();
    await harness.callRpc("addPrompt", {
      text: "survivor",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
    });
    await harness.emit("thread.deleted", { thread: harness.addThread({ id: "t1" }) });
    await Promise.resolve();
    const listed = await harness.callRpc<{ projectPrompts: { text: string }[] }>(
      "listPrompts",
      { threadId: null, projectId: "prj_1" },
    );
    expect(listed.projectPrompts.map((p) => p.text)).toEqual(["survivor"]);
  });

  it("deletes instead when the user asked for that", async () => {
    const harness = await setup({ settings: { threadEnd: "delete" } });
    await harness.callRpc("addPrompt", {
      text: "disposable",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
    });
    await harness.emit("thread.deleted", { thread: harness.addThread({ id: "t1" }) });
    await Promise.resolve();
    const listed = await harness.callRpc<{
      threadPrompts: unknown[];
      projectPrompts: unknown[];
    }>("listPrompts", { threadId: "t1", projectId: "prj_1" });
    expect(listed.threadPrompts).toHaveLength(0);
    expect(listed.projectPrompts).toHaveLength(0);
  });

  /**
   * A failed thread never goes idle, so an armed queue would wait behind a
   * banner promising it will send "when the agent finishes".
   */
  it("pauses a thread whose run failed, keeping the prompts", async () => {
    const harness = await setup();
    await harness.callRpc("addPrompt", {
      text: "next",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: true,
    });
    await harness.emit("thread.failed", {
      thread: harness.addThread({ id: "t1" }),
      error: "provider died",
    });
    const listed = await harness.callRpc<{ paused: boolean; threadPrompts: unknown[] }>(
      "listPrompts",
      { threadId: "t1", projectId: "prj_1" },
    );
    expect(listed.paused).toBe(true);
    expect(listed.threadPrompts).toHaveLength(1);
  });
});

describe("scheduled sends", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("does not register a 1-minute cron and stays idle when nothing is scheduled", async () => {
    const harness = await setup();
    expect(harness.scheduleNames()).not.toContain("scheduled-send");
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(harness.sends).toHaveLength(0);
    await harness.dispose();
  });

  it("fires due prompts on demand when their scheduled time arrives", async () => {
    const harness = await setup();
    await harness.callRpc("addPrompt", {
      text: "at nine",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
      sendAt: Date.now() - 1_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.sends).toEqual([{ threadId: "t1", text: "at nine" }]);
    await harness.dispose();
  });

  it("leaves prompts whose time has not come, then fires across long delays", async () => {
    const harness = await setup();
    await harness.callRpc("addPrompt", {
      text: "later",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
      sendAt: Date.now() + 3 * 3_600_000,
    });
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(harness.sends).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(harness.sends).toEqual([{ threadId: "t1", text: "later" }]);
    await harness.dispose();
  });

  it("re-arms on earlier insert/update and cancels on delete or dispose", async () => {
    const harness = await setup();
    const { prompt: later } = await harness.callRpc<{ prompt: { id: string } }>("addPrompt", {
      text: "later",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
      sendAt: Date.now() + 60_000,
    });
    // Move it earlier via updatePrompt.
    await harness.callRpc("updatePrompt", { id: later.id, sendAt: Date.now() + 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.sends).toEqual([{ threadId: "t1", text: "later" }]);

    // Deleted scheduled prompt never fires.
    const { prompt: deleted } = await harness.callRpc<{ prompt: { id: string } }>("addPrompt", {
      text: "cancel me",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
      sendAt: Date.now() + 5_000,
    });
    await harness.callRpc("deletePrompt", { id: deleted.id });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.sends).toHaveLength(1);

    // Disposed plugin clears its pending scheduled timer.
    await harness.callRpc("addPrompt", {
      text: "after dispose",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
      sendAt: Date.now() + 5_000,
    });
    await harness.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.sends).toHaveLength(1);
  });

  it("shortens a max-capped timer after a forward clock jump when a queue write re-arms it", async () => {
    const start = Date.parse("2026-11-28T10:00:00Z");
    vi.setSystemTime(start);
    const harness = await setup();
    await harness.callRpc("addPrompt", {
      text: "after sleep",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
      sendAt: start + 120 * 60_000,
    });
    // Simulate 115 minutes of laptop sleep: wall clock jumps forward while the 1h timer has not fired.
    vi.setSystemTime(start + 115 * 60_000);
    // An unrelated queue write calls armScheduledTimer(), which must shorten the timer to 5 minutes.
    await harness.callRpc("addPrompt", {
      text: "unrelated note",
      scope: "global",
      threadId: null,
      projectId: null,
      autoSend: false,
    });
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 59_000);
    expect(harness.sends).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(harness.sends).toEqual([{ threadId: "t1", text: "after sleep" }]);
    await harness.dispose();
  });
});

describe("queueing for a time", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("queues a prompt that sends later, without sending it now", async () => {
    const harness = await setup();
    const sendAt = Date.now() + 3_600_000;
    const { prompt } = await harness.callRpc<{
      prompt: { sendAt: number | null; status: string };
    }>("addPrompt", {
      text: "after lunch",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
      sendAt,
    });
    expect(prompt.sendAt).toBe(sendAt);
    expect(prompt.status).toBe("queued");
    expect(harness.sends).toHaveLength(0);
    // Not due yet.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sends).toHaveLength(0);
    await harness.dispose();
  });

  it("queues a snippet into another thread at a chosen time", async () => {
    const harness = await setup();
    const sendAt = Date.now() - 1;
    await harness.callRpc("addPrompt", {
      text: "run the release checklist",
      scope: "thread",
      threadId: "t2",
      projectId: null,
      autoSend: false,
      sendAt,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.sends).toEqual([
      { threadId: "t2", text: "run the release checklist" },
    ]);
    await harness.dispose();
  });

  it("refuses to schedule a queue with no thread to send to", async () => {
    const harness = await setup();
    for (const scope of ["project", "global"] as const) {
      const result = await harness.callRpc<{
        prompt: unknown;
        error: string | null;
      }>("addPrompt", {
        text: "no thread here",
        scope,
        threadId: null,
        projectId: scope === "project" ? "prj_1" : null,
        autoSend: false,
        sendAt: Date.now() + 60_000,
      });
      expect(result.prompt).toBeNull();
      expect(result.error).toMatch(/thread-scoped/i);
    }
  });
});

describe("bb's native queue", () => {
  it("pushes a stashed prompt into bb's queue", async () => {
    const harness = await setup();
    const { prompt } = await harness.callRpc<{ prompt: { id: string } }>("addPrompt", {
      text: "push me",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
    });
    const result = await harness.callRpc<{ pushed: boolean }>("pushToNativeQueue", {
      id: prompt.id,
      threadId: "t1",
    });
    expect(result.pushed).toBe(true);
    expect(harness.queued.get("t1")).toHaveLength(1);
    const listed = await harness.callRpc<{ threadPrompts: unknown[] }>("listPrompts", {
      threadId: "t1",
      projectId: "prj_1",
    });
    expect(listed.threadPrompts).toHaveLength(0);
  });

  it("stashes everything bb has queued, in one call", async () => {
    const harness = await setup();
    harness.queued.set("t1", [
      { id: "qm_1", content: [{ type: "text", text: "one" }], updatedAt: 1 },
      { id: "qm_2", content: [{ type: "text", text: "two" }], updatedAt: 2 },
      { id: "qm_3", content: [{ type: "image" }], updatedAt: 3 },
    ]);
    const result = await harness.callRpc<{ stashed: number; skipped: number }>(
      "stashAllNative",
      { threadId: "t1" },
    );
    expect(result).toMatchObject({ stashed: 2, skipped: 1 });
    expect(harness.queued.get("t1")).toHaveLength(1);
    const listed = await harness.callRpc<{ threadPrompts: { text: string }[] }>(
      "listPrompts",
      { threadId: "t1", projectId: "prj_1" },
    );
    expect(listed.threadPrompts.map((p) => p.text)).toEqual(["one", "two"]);
  });

  it("reports a native-queue read failure instead of showing an empty list", async () => {
    const harness = await setup();
    const result = await harness.callRpc<{ error: string | null }>("listNativeQueue", {
      threadId: "missing",
    });
    expect(result.error).toBeTruthy();
  });
});

describe("snippets", () => {
  it("queues a whole group in writing order", async () => {
    const harness = await setup();
    for (const title of ["First", "Second"]) {
      await harness.callRpc("addSnippet", {
        title,
        body: `${title} step`,
        groupName: "Ship",
      });
    }
    const result = await harness.callRpc<{ queued: number }>("queueSnippetGroup", {
      groupName: "Ship",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
    });
    expect(result.queued).toBe(2);
    const listed = await harness.callRpc<{ threadPrompts: { text: string }[] }>(
      "listPrompts",
      { threadId: "t1", projectId: "prj_1" },
    );
    expect(listed.threadPrompts.map((p) => p.text)).toEqual([
      "First step",
      "Second step",
    ]);
  });

  it("remembers fill-in values between uses", async () => {
    const harness = await setup();
    await harness.callRpc("rememberFillValues", { values: { branch: "main" } });
    const result = await harness.callRpc<{ values: Record<string, string> }>(
      "fillValues",
      { tokens: ["branch", "other"] },
    );
    expect(result.values).toEqual({ branch: "main" });
  });
});

describe("the agent's view", () => {
  it("tells the agent what is waiting, and nothing when nothing is", async () => {
    const harness = await setup();
    expect(harness.instructionsFor({ threadId: "t1", projectId: "prj_1" })).toBeNull();
    await harness.callRpc("addPrompt", {
      text: "after this",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
    });
    await harness.callRpc("addPrompt", {
      text: "project level",
      scope: "project",
      threadId: null,
      projectId: "prj_1",
      autoSend: false,
    });
    const text = harness.instructionsFor({ threadId: "t1", projectId: "prj_1" });
    expect(text).toContain("1 follow-up prompt");
    expect(text).toContain("queued for this project");
    expect(text).not.toMatch(/prompts_/);
  });

  it("still registers its five tools, which configure() then offers to no agent", async () => {
    const harness = await setup();
    expect(harness.toolNames().sort()).toEqual([
      "prompts_list",
      "prompts_queue",
      "prompts_snippet_get",
      "prompts_snippet_save",
      "prompts_snippets",
    ]);
  });

  // The queue and snippets are the person's own: agents are offered none of the tools, the manifest's skills stay
  // (configure() must name them exactly, or bb drops them), and the queued-prompt note names no tool.
  it("offers agents none of its tools, keeps its skills and points at no tool", async () => {
    const harness = await setup();
    const manifestSkills = readdirSync(new URL("./skills", import.meta.url))
      .map((dir) => readFileSync(new URL(`./skills/${dir}/SKILL.md`, import.meta.url), "utf8").match(/^name:\s*(.+)$/m)?.[1].trim())
      .filter((name): name is string => Boolean(name))
      .sort();
    expect(await harness.agentSelection()).toEqual({ tools: [], skills: manifestSkills });
    expect([...AGENT_SKILLS].sort()).toEqual(manifestSkills);
  });

  it("queues from a tool call without sending anything", async () => {
    const harness = await setup();
    const result = await harness.callTool(
      "prompts_queue",
      { text: "run the migration afterwards" },
      { threadId: "t1", projectId: "prj_1" },
    );
    expect(String(result)).toContain("Queued");
    expect(harness.sends).toHaveLength(0);
    const listed = await harness.callRpc<{ threadPrompts: { text: string }[] }>(
      "listPrompts",
      { threadId: "t1", projectId: "prj_1" },
    );
    expect(listed.threadPrompts.map((p) => p.text)).toEqual([
      "run the migration afterwards",
    ]);
  });

  it("refuses a thread-scoped tool call with no thread", async () => {
    const harness = await setup();
    const result = (await harness.callToolWithoutThread("prompts_queue", {
      text: "nowhere to put this",
    })) as { isError?: boolean };
    expect(result.isError).toBe(true);
  });

  it("fills a snippet's tokens for the agent", async () => {
    const harness = await setup();
    await harness.callRpc("addSnippet", {
      title: "Deploy",
      body: "Deploy {{service}} to {{env=staging}}",
    });
    const { snippets } = await harness.callRpc<{ snippets: { id: string }[] }>(
      "listSnippets",
      { query: "Deploy", projectId: null },
    );
    const filled = await harness.callTool("prompts_snippet_get", {
      id: snippets[0]!.id,
      fill: { service: "api" },
    });
    expect(String(filled)).toContain("Deploy api to staging");
  });

  it("resolves an @snippet mention to the snippet's body", async () => {
    const harness = await setup();
    await harness.callRpc("addSnippet", { title: "Review", body: "Review the diff" });
    const provider = harness.mention("snippet");
    const found = (await provider.search({ query: "rev", projectId: "prj_1", threadId: "t1", trigger: "@", experimental_signal: new AbortController().signal })) as {
      id: string;
      title: string;
    }[];
    expect(found[0]!.title).toBe("Review");
    const resolved = provider.resolve(found[0]!.id) as { context: string };
    expect(resolved.context).toContain("Review the diff");
    expect(() => provider.resolve("snip_missing")).toThrow();
  });
});

describe("the cli", () => {
  it("queues, lists, and deletes", async () => {
    const harness = await setup();
    const added = await harness.runCli(["add", "commit", "and", "push"], {
      threadId: "t1",
      projectId: "prj_1",
    });
    expect(added.exitCode).toBe(0);
    const id = /Queued (pq_[a-z0-9]+)/.exec(added.stdout ?? "")?.[1];
    expect(id).toBeTruthy();

    const listed = await harness.runCli(["list"], { threadId: "t1", projectId: "prj_1" });
    expect(listed.stdout).toContain("commit and push");

    const json = await harness.runCli(["list", "--json"], { threadId: "t1" });
    expect(JSON.parse(json.stdout ?? "{}").thread).toHaveLength(1);

    const removed = await harness.runCli(["rm", id!], { threadId: "t1" });
    expect(removed.exitCode).toBe(0);
  });

  it("keeps text after a `--` separator, dashes and all", async () => {
    const harness = await setup();
    const added = await harness.runCli(["add", "--", "-g", "is", "part", "of", "the", "text"], {
      threadId: "t1",
    });
    const listed = await harness.runCli(["list", "--json"], { threadId: "t1" });
    expect(added.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout ?? "{}").thread[0].text).toBe(
      "-g is part of the text",
    );
  });

  it("routes -p and -g to the project and global queues", async () => {
    const harness = await setup();
    await harness.runCli(["add", "-p", "project scoped"], {
      threadId: "t1",
      projectId: "prj_1",
    });
    await harness.runCli(["add", "-g", "global scoped"], { threadId: "t1" });
    const listed = JSON.parse(
      (await harness.runCli(["list", "--json"], { threadId: "t1", projectId: "prj_1" }))
        .stdout ?? "{}",
    );
    expect(listed.project).toHaveLength(1);
    expect(listed.global).toHaveLength(1);
  });

  it("promotes a thread queue to the project", async () => {
    const harness = await setup();
    await harness.runCli(["add", "keep me"], { threadId: "t1", projectId: "prj_1" });
    const promoted = await harness.runCli(["promote"], {
      threadId: "t1",
      projectId: "prj_1",
    });
    expect(promoted.stdout).toContain("Kept 1 prompt(s)");
    const listed = JSON.parse(
      (await harness.runCli(["list", "--json"], { threadId: "t1", projectId: "prj_1" }))
        .stdout ?? "{}",
    );
    expect(listed.thread).toHaveLength(0);
    expect(listed.project).toHaveLength(1);
  });

  it("fills a snippet's tokens from --set", async () => {
    const harness = await setup();
    const saved = await harness.runCli(
      ["snip-add", "--title", "Deploy", "Deploy {{service}} to {{env=staging}}"],
      {},
    );
    const id = /snippet (snip_[a-z0-9]+)/.exec(saved.stdout ?? "")?.[1];
    const shown = await harness.runCli(["snip-show", id!, "--set", "service=api"], {});
    expect(shown.stdout).toBe("Deploy api to staging");
  });

  it("names every command when it does not recognise one", async () => {
    const harness = await setup();
    const result = await harness.runCli(["nope"], {});
    expect(result.exitCode).toBe(1);
    for (const command of ["push", "stash", "promote", "group", "suggest"])
      expect(result.stderr).toContain(command);
  });

  it("refuses a thread command outside a thread", async () => {
    const harness = await setup();
    expect((await harness.runCli(["stash"], {})).exitCode).toBe(1);
    expect((await harness.runCli(["run"], {})).exitCode).toBe(1);
    expect((await harness.runCli(["add", "text"], {})).stderr).toContain("-p");
  });
});

describe("suggestions", () => {
  it("answers from cache and mines in the background", async () => {
    const harness = await setup();
    harness.setPromptHistory("thread:t1", [
      { createdAt: 1, input: [{ type: "text", text: "audit the plugin and polish it up" }] },
      { createdAt: 2, input: [{ type: "text", text: "audit the plugin and polish it up" }] },
    ]);
    const first = await harness.callRpc<{ suggestions: unknown[]; computing: boolean }>(
      "suggestSnippets",
      { refresh: true },
    );
    // The read never waits on the mine.
    expect(first.suggestions).toHaveLength(0);
    expect(first.computing).toBe(true);
    // Let the background pass finish and announce itself.
    await vi.waitFor(async () => {
      const next = await harness.callRpc<{ suggestions: { body: string }[] }>(
        "suggestSnippets",
        { refresh: false },
      );
      expect(next.suggestions).toHaveLength(1);
      expect(next.suggestions[0]!.body).toContain("audit the plugin");
    });
    expect(
      harness.signals.some((signal) => signal.topic === "suggestions"),
    ).toBe(true);
  });

  it("does not touch prompt history when mining is switched off", async () => {
    const harness = await setup({ settings: { mineHistory: "off" } });
    harness.setPromptHistory("thread:t1", [
      { createdAt: 1, input: [{ type: "text", text: "audit the plugin and polish it up" }] },
    ]);
    const result = await harness.callRpc<{ enabled: boolean; computing: boolean }>(
      "suggestSnippets",
      { refresh: true },
    );
    expect(result.enabled).toBe(false);
    expect(result.computing).toBe(false);
  });
});

describe("the manager overview", () => {
  it("groups by project and thread, and says what it did not expand", async () => {
    const harness = await setup();
    await harness.callRpc("addPrompt", {
      text: "thread work",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
      autoSend: false,
    });
    await harness.callRpc("addPrompt", {
      text: "project work",
      scope: "project",
      threadId: null,
      projectId: "prj_1",
      autoSend: false,
    });
    const overview = await harness.callRpc<{
      projects: { projectId: string; name: string; prompts: unknown[] }[];
      threads: { threadId: string; title: string; prompts: unknown[] }[];
      hiddenThreads: number;
      hiddenProjects: number;
    }>("overview", null);
    expect(overview.projects[0]).toMatchObject({ projectId: "prj_1", name: "Acme Storefront" });
    expect(overview.projects[0]!.prompts).toHaveLength(1);
    expect(overview.threads[0]).toMatchObject({
      threadId: "t1",
      title: "Fix the flaky test",
    });
    expect(overview.hiddenThreads).toBe(0);
    expect(overview.hiddenProjects).toBe(0);
  });
});

describe("the cli, declared", () => {
  const every = [
    "list", "add", "send", "push", "stash", "arm", "disarm", "run", "pause", "resume",
    "promote", "rm", "snips", "snip-add", "snip-show", "snip-rm", "group", "suggest",
  ];

  it("declares every command, each with its own --help", async () => {
    const harness = await setup();
    const cli = harness.host.inspection.registrations.cli!;
    expect(cli.commands.map((command) => command.name).sort()).toEqual([...every].sort());
    for (const command of every) {
      const help = await harness.runCli([command, "--help"], { threadId: "t1" });
      expect(help.exitCode, command).toBe(0);
      expect(help.stdout, command).toContain(`bb prompts ${command}`);
    }
    const add = await harness.runCli(["add", "--help"]);
    for (const flag of ["--project", "-p", "--global", "-g", "--arm", "--at", "--json"])
      expect(add.stdout).toContain(flag);
    // Help never runs the command.
    expect(harness.sends).toHaveLength(0);
  });

  it("lists the queues with no command at all", async () => {
    const harness = await setup();
    await harness.runCli(["add", "-g", "everywhere"], { threadId: "t1" });
    const bare = await harness.runCli([], { threadId: "t1" });
    expect(bare.exitCode).toBe(0);
    expect(bare.stdout).toContain("Global queue (1):");
    expect(JSON.parse((await harness.runCli(["--json"], {})).stdout).global).toHaveLength(1);
  });

  it("refuses an unknown option with the nearest spelling", async () => {
    const harness = await setup();
    const result = await harness.runCli(["add", "--glob", "text"], { threadId: "t1" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("unknown option '--glob'");
    expect(result.stderr).toContain("Did you mean --global?");
    const listed = JSON.parse((await harness.runCli(["list", "--json"], { threadId: "t1" })).stdout);
    expect(listed.thread).toHaveLength(0);
  });

  it("reports failures as a JSON envelope under --json", async () => {
    const harness = await setup();
    const unknown = await harness.runCli(["rm", "pq_missing", "--json"], {});
    expect(unknown.exitCode).toBe(1);
    expect(JSON.parse(unknown.stdout)).toEqual({
      ok: false,
      error: {
        code: "not_found",
        message: "No prompt with id pq_missing.",
        hint: "Run `bb prompts list` for the queued ids.",
      },
    });
    const outside = JSON.parse((await harness.runCli(["add", "text", "--json"], {})).stdout);
    expect(outside.error.code).toBe("not_in_thread");
    expect(outside.error.hint).toContain("-p");
    const both = JSON.parse((await harness.runCli(["add", "-p", "-g", "x", "--json"], { threadId: "t1" })).stdout);
    expect(both.error.code).toBe("unexpected_argument");
    const missing = JSON.parse((await harness.runCli(["snip-add", "body", "--json"], {})).stdout);
    expect(missing.error.code).toBe("missing_required");
    expect(missing.error.message).toContain("--title");
  });

  it("keeps the long and short scope spellings", async () => {
    const harness = await setup();
    const ctx = { threadId: "t1", projectId: "prj_1" };
    await harness.runCli(["add", "--project", "long project"], ctx);
    await harness.runCli(["add", "--global", "long global"], ctx);
    await harness.runCli(["add", "-p", "short project"], ctx);
    await harness.runCli(["add", "-g", "short global"], ctx);
    const listed = JSON.parse((await harness.runCli(["list", "--json"], ctx)).stdout);
    expect(listed.project.map((prompt: { text: string }) => prompt.text)).toEqual(["long project", "short project"]);
    expect(listed.global.map((prompt: { text: string }) => prompt.text)).toEqual(["long global", "short global"]);
  });

  it("arms, schedules, pauses and resumes from the command line", async () => {
    const harness = await setup();
    const ctx = { threadId: "t1", projectId: "prj_1" };
    const added = JSON.parse((await harness.runCli(["add", "--arm", "--at", "+5m", "--json", "later"], ctx)).stdout);
    expect(added.prompt).toMatchObject({ autoSend: true, text: "later" });
    expect(added.prompt.sendAt).toBeGreaterThan(Date.now());
    const id = added.prompt.id as string;
    expect((await harness.runCli(["disarm", id], ctx)).stdout).toBe(`Disarmed ${id}.`);
    expect((await harness.runCli(["arm", id], ctx)).stdout).toBe(`Armed ${id}.`);
    expect((await harness.runCli(["pause"], ctx)).stdout).toBe("Auto-send paused.");
    expect(JSON.parse((await harness.runCli(["list", "--json"], ctx)).stdout).paused).toBe(true);
    expect((await harness.runCli(["resume"], ctx)).stdout).toBe("Auto-send resumed.");
    const bad = await harness.runCli(["add", "--at", "someday", "x"], ctx);
    expect(bad.stderr).toContain('Can\'t parse --at "someday"');
  });

  it("saves, finds, queues and deletes snippets", async () => {
    const harness = await setup();
    const ctx = { threadId: "t1", projectId: "prj_1" };
    await harness.runCli(["snip-add", "--title", "Lint", "--group", "ship", "run", "the", "linter"], ctx);
    const saved = JSON.parse(
      (await harness.runCli(["snip-add", "--title", "Push", "--group", "ship", "-p", "--json", "commit and push"], ctx)).stdout,
    );
    expect(saved.snippet).toMatchObject({ title: "Push", groupName: "ship", projectId: "prj_1" });
    expect((await harness.runCli(["snips", "linter"], ctx)).stdout).toContain("Lint");
    expect((await harness.runCli(["group", "ship"], ctx)).stdout).toBe('Queued 2 prompt(s) from "ship".');
    const listed = JSON.parse((await harness.runCli(["list", "--json"], ctx)).stdout);
    expect(listed.thread.map((prompt: { text: string }) => prompt.text)).toEqual(["run the linter", "commit and push"]);
    expect((await harness.runCli(["snip-rm", saved.snippet.id], ctx)).exitCode).toBe(0);
    expect((await harness.runCli(["snip-show", saved.snippet.id], ctx)).exitCode).toBe(1);
    const badSet = await harness.runCli(["snip-show", "snip_x", "--set", "novalue"], ctx);
    expect(badSet.stderr).toContain("is not key=value");
  });

  it("answers suggest even with mining off", async () => {
    const harness = await setup({ settings: { mineHistory: "off" } });
    const result = await harness.runCli(["suggest", "--refresh"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("History mining is off");
  });
});

describe("settings validation", () => {
  it("holds the idle delay to 0-3600 seconds", async () => {
    const harness = await setup();
    for (const bad of ["abc", "-1", "3601", "5 minutes", "1e3"])
      await expect(harness.setSettings({ autoSendDelaySeconds: bad }), bad).rejects.toThrow(/0 to 3600/);
    for (const good of ["0", "3600", " 20 ", "2.5", ""])
      await expect(harness.setSettings({ autoSendDelaySeconds: good }), good).resolves.toBeUndefined();
    // A long run of spaces is refused at once, not after seconds of backtracking.
    const started = performance.now();
    await expect(harness.setSettings({ autoSendDelaySeconds: `${" ".repeat(50_000)}x` })).rejects.toThrow(/0 to 3600/);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("still loads an idle delay stored before validation existed", async () => {
    vi.useFakeTimers();
    try {
      const harness = await setup({ settings: { autoSendDelaySeconds: "soon" } });
      await harness.callRpc("addPrompt", {
        text: "legacy",
        scope: "thread",
        threadId: "t1",
        projectId: "prj_1",
        autoSend: true,
      });
      await harness.emit("thread.idle", idleEvent(harness, "t1"));
      await vi.advanceTimersByTimeAsync(19_000);
      expect(harness.sends).toHaveLength(0);
      // Unparseable, so the 20 second default applies.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(harness.sends).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks model overrides line by line", async () => {
    const harness = await setup();
    await expect(
      harness.setSettings({ quickRepliesModels: "claude-code = claude-haiku-5-5\n# a comment\n\ncodex = gpt-6-luna" }),
    ).resolves.toBeUndefined();
    await expect(harness.setSettings({ quickRepliesModels: "claude-code = claude-haiku-5-5\nhaiku please" })).rejects.toThrow(
      /Line 2: write provider = model/,
    );
    await expect(harness.setSettings({ quickRepliesModels: "claude code = haiku" })).rejects.toThrow(/Line 1/);
  });

  it("checks quick reply lists line by line", async () => {
    const harness = await setup();
    await expect(harness.setSettings({ quickRepliesAnyTime: "Status | status\njust the text" })).resolves.toBeUndefined();
    await expect(harness.setSettings({ quickRepliesAfterStop: "Retry |" })).rejects.toThrow(/Line 1: add the text/);
    await expect(harness.setSettings({ quickRepliesAfterDone: `${"x".repeat(81)} | go` })).rejects.toThrow(/80 characters/);
    const many = Array.from({ length: 21 }, (_, index) => `reply ${index}`).join("\n");
    await expect(harness.setSettings({ quickRepliesAnyTime: many })).rejects.toThrow(/20 lines/);
  });
});

describe("atomic and concurrent work", () => {
  it("queues a snippet group whole or not at all", async () => {
    const harness = await setup();
    await harness.callRpc("addSnippet", { title: "One", body: "first step", groupName: "ship" });
    await harness.callRpc("addSnippet", { title: "Two", body: "second step", groupName: "ship" });
    harness.db().exec(`CREATE TRIGGER refuse_second BEFORE INSERT ON prompts WHEN NEW.text = 'second step'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const result = await harness.callRpc<{ queued: number; error: string | null }>("queueSnippetGroup", {
      groupName: "ship",
      scope: "thread",
      threadId: "t1",
      projectId: "prj_1",
    });
    expect(result).toEqual({ queued: 0, error: "disk full" });
    const listed = await harness.callRpc<{ threadPrompts: unknown[] }>("listPrompts", { threadId: "t1", projectId: "prj_1" });
    expect(listed.threadPrompts).toHaveLength(0);
    const { snippets } = await harness.callRpc<{ snippets: { useCount: number }[] }>("listSnippets", { query: "", projectId: null });
    expect(snippets.every((snippet) => snippet.useCount === 0)).toBe(true);
  });

  it("sends scheduled prompts for other threads while one thread is slow", async () => {
    vi.useFakeTimers();
    try {
      const harness = await setup();
      const due = Date.now() - 1_000;
      for (const [threadId, text] of [["t1", "slow one"], ["t1", "slow two"], ["t2", "quick"]] as const)
        await harness.callRpc("addPrompt", { text, scope: "thread", threadId, projectId: "prj_1", autoSend: false, sendAt: due });
      const release = harness.holdSends("t1");
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.sends.map((send) => send.text)).toEqual(["quick"]);
      release();
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
      // One thread's prompts still go out in their own order.
      expect(harness.sends.map((send) => send.text)).toEqual(["quick", "slow one", "slow two"]);
      await harness.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("archived thread history", () => {
  afterEach(() => vi.useRealTimers());

  it("reads an archived thread once and a live one every scan, until a refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    const harness = await setup();
    harness.addThread({ id: "t3", archivedAt: Date.now() - 60_000 });
    for (const key of ["thread:t1", "thread:t3"])
      harness.setPromptHistory(key, [
        { createdAt: 1, input: [{ type: "text", text: "audit the plugin and polish it up" }] },
      ]);
    const reads = (threadId: string) =>
      harness.host.inspection.sdk
        .callsTo("threads.promptHistory")
        .filter(([args]) => (args as { threadId: string }).threadId === threadId).length;
    const mine = async (refresh: boolean) => {
      await harness.callRpc("suggestSnippets", { refresh });
      await vi.waitFor(async () => {
        const read = await harness.callRpc<{ computing: boolean }>("suggestSnippets", { refresh: false });
        expect(read.computing).toBe(false);
      });
    };

    await mine(false);
    expect([reads("t1"), reads("t3")]).toEqual([1, 1]);
    // Past the six-hour freshness window, a read starts a new scan.
    vi.setSystemTime(Date.now() + 7 * 3_600_000);
    await mine(false);
    expect([reads("t1"), reads("t3")]).toEqual([2, 1]);
    // An explicit refresh reads everything again.
    await mine(true);
    expect([reads("t1"), reads("t3")]).toEqual([3, 2]);
    expect(harness.host.inspection.logEntries.some((entry) => entry.message.includes("1 archived from cache"))).toBe(true);
  });
});
