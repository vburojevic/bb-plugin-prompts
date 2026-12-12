// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { ArmedBanner, QueueButton } from "./composer";
import { QueueView } from "./queue-view";
import { EMPTY_QUEUE, resetQueueStore } from "./shared";

// Every phrase here is invented demo text.
const THREAD = "thr_demo";
const PROJECT = "proj_demo";

type Listener = { event: string; callback: (event: unknown) => void };

/** A composer slot with a stand-in sdk whose subscriptions a test can fire. */
function renderComposer(component: () => React.ReactNode, options: { tabVisible?: boolean } = {}) {
  const listeners: Listener[] = [];
  const slot = renderSlot(
    { component },
    {},
    {
      composer: { scope: { kind: "thread", threadId: THREAD, projectId: PROJECT, environmentId: null }, text: "", isRunning: false },
      context: { projectId: PROJECT } as never,
      tabVisible: options.tabVisible,
      rpc: {
        listPrompts: () => EMPTY_QUEUE,
        listNativeQueue: () => ({ items: [] }),
        listSnippets: () => ({ snippets: [], total: 0 }),
      } as never,
      sdk: {
        subscribe: (request: Listener) => {
          listeners.push(request);
          return () => {
            const index = listeners.indexOf(request);
            if (index >= 0) listeners.splice(index, 1);
          };
        },
      } as never,
    },
  );
  const reconnect = () =>
    act(async () => {
      for (const listener of [...listeners])
        if (listener.event === "realtime:connection")
          listener.callback({ state: "connected", reconnected: true });
    });
  return { slot, reconnect };
}

const calls = (slot: ReturnType<typeof renderSlot>, method: string) =>
  (slot.inspection.rpcCalls as { method: string }[]).filter((call) => call.method === method);

afterEach(() => {
  cleanup();
  resetQueueStore();
});

describe("one queue read per composer", () => {
  it("shares one listPrompts between the pill and the armed banner", async () => {
    const { slot } = renderComposer(() => (
      <>
        <QueueButton />
        <ArmedBanner />
      </>
    ));
    await waitFor(() => expect(calls(slot, "listPrompts")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls(slot, "listPrompts")).toHaveLength(1);
  });

  it("refetches once for one queue signal, however many surfaces show it", async () => {
    const { slot } = renderComposer(() => (
      <>
        <QueueButton />
        <ArmedBanner />
      </>
    ));
    await waitFor(() => expect(calls(slot, "listPrompts")).toHaveLength(1));
    await slot.emitRealtime("prompts", {
      topic: "queue",
      kind: "changed",
      threadId: THREAD,
      projectId: PROJECT,
    });
    await waitFor(() => expect(calls(slot, "listPrompts")).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(calls(slot, "listPrompts")).toHaveLength(2);
  });

  it("reads the queue again, once, when the realtime socket reconnects", async () => {
    const { slot, reconnect } = renderComposer(() => (
      <>
        <QueueButton />
        <ArmedBanner />
      </>
    ));
    await waitFor(() => expect(calls(slot, "listPrompts")).toHaveLength(1));
    await reconnect();
    await waitFor(() => expect(calls(slot, "listPrompts")).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls(slot, "listPrompts")).toHaveLength(2);
  });
});

describe("a queue view that is not on screen", () => {
  it("reads nothing while inactive", async () => {
    const { slot } = renderComposer(() => (
      <QueueView threadId={THREAD} projectId={PROJECT} onInsertText={null} active={false} />
    ));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls(slot, "listPrompts")).toHaveLength(0);
    expect(calls(slot, "listNativeQueue")).toHaveLength(0);
  });

  it("reads when active", async () => {
    const { slot } = renderComposer(() => (
      <QueueView threadId={THREAD} projectId={PROJECT} onInsertText={null} active />
    ));
    await waitFor(() => expect(calls(slot, "listPrompts")).toHaveLength(1));
    await waitFor(() => expect(calls(slot, "listNativeQueue")).toHaveLength(1));
  });
});
