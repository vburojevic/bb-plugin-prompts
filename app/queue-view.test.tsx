// @vitest-environment jsdom
// QueueView against the real backend: what the user writes is queued on the
// server, an insert consumes the prompt, and each tab shows its own scope.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { QueueView } from "./queue-view";
import { resetQueueStore } from "./shared";
import { createBackend } from "./backend.test-support";

// Every phrase here is invented demo text.
const THREAD = "thr_demo";
const PROJECT = "proj_demo";

async function render(options: { insert?: (text: string) => boolean } = {}) {
  const backend = await createBackend();
  const onInsertText = vi.fn(options.insert ?? (() => true));
  const slot = renderSlot(
    { component: () => <QueueView threadId={THREAD} projectId={PROJECT} onInsertText={onInsertText} /> },
    {},
    { rpc: backend.rpc, sdk: backend.appSdk, context: { projectId: PROJECT, threadId: THREAD } },
  );
  return { ...backend, slot, onInsertText };
}

async function queued(call: (method: string, input?: unknown) => Promise<unknown>) {
  return (await call("listPrompts", { threadId: THREAD, projectId: PROJECT })) as {
    threadPrompts: { text: string; autoSend: boolean }[];
    projectPrompts: { text: string }[];
    globalPrompts: { text: string }[];
    recentlyUsed: { text: string }[];
  };
}

afterEach(() => {
  cleanup();
  resetQueueStore();
});

describe("QueueView", () => {
  it("queues what the user writes on this thread, armed when asked", async () => {
    const { call } = await render();
    const box = await screen.findByPlaceholderText("Write a prompt for later…");
    fireEvent.change(box, { target: { value: "rerun the importer on the sample feed" } });
    fireEvent.click(screen.getByRole("switch", { name: "Auto-send on idle" }));
    fireEvent.click(screen.getByRole("button", { name: "Queue for this thread" }));
    await screen.findByText("rerun the importer on the sample feed");
    const listed = await queued(call);
    expect(listed.threadPrompts).toEqual([
      expect.objectContaining({ text: "rerun the importer on the sample feed", autoSend: true }),
    ]);
    expect((box as HTMLTextAreaElement).value).toBe("");
  });

  it("inserts a prompt into the composer and moves it to Used", async () => {
    const backend = await createBackend();
    await backend.call("addPrompt", {
      text: "summarize the open questions",
      scope: "thread",
      threadId: THREAD,
      projectId: PROJECT,
      autoSend: false,
    });
    const onInsertText = vi.fn(() => true);
    renderSlot(
      { component: () => <QueueView threadId={THREAD} projectId={PROJECT} onInsertText={onInsertText} /> },
      {},
      { rpc: backend.rpc, sdk: backend.appSdk, context: { projectId: PROJECT, threadId: THREAD } },
    );
    const row = await screen.findByText("summarize the open questions");
    fireEvent.click(row.closest("button")!);
    await waitFor(() => expect(onInsertText).toHaveBeenCalledWith("summarize the open questions"));
    await waitFor(async () => {
      const listed = await queued(backend.call);
      expect(listed.threadPrompts).toHaveLength(0);
      expect(listed.recentlyUsed.map((prompt) => prompt.text)).toEqual(["summarize the open questions"]);
    });
    // Nothing was sent: an insert only fills the composer.
    expect(backend.sends).toHaveLength(0);
  });

  it("shows each scope on its own tab", async () => {
    const backend = await createBackend();
    for (const [scope, text] of [
      ["thread", "thread work"],
      ["project", "project work"],
      ["global", "global work"],
    ] as const)
      await backend.call("addPrompt", {
        text,
        scope,
        threadId: scope === "thread" ? THREAD : null,
        projectId: scope === "global" ? null : PROJECT,
        autoSend: false,
      });
    renderSlot(
      { component: () => <QueueView threadId={THREAD} projectId={PROJECT} onInsertText={() => true} /> },
      {},
      { rpc: backend.rpc, sdk: backend.appSdk, context: { projectId: PROJECT, threadId: THREAD } },
    );
    await screen.findByText("thread work");
    expect(screen.queryByText("project work")).toBeNull();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Project/ }));
    await screen.findByText("project work");
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Global/ }));
    await screen.findByText("global work");
    expect(screen.queryByText("thread work")).toBeNull();
  });

  it("filters the list as the user types", async () => {
    const backend = await createBackend();
    for (const text of ["check the price feed", "update the changelog"])
      await backend.call("addPrompt", { text, scope: "thread", threadId: THREAD, projectId: PROJECT, autoSend: false });
    renderSlot(
      { component: () => <QueueView threadId={THREAD} projectId={PROJECT} onInsertText={() => true} /> },
      {},
      { rpc: backend.rpc, sdk: backend.appSdk, context: { projectId: PROJECT, threadId: THREAD } },
    );
    await screen.findByText("check the price feed");
    fireEvent.change(screen.getByPlaceholderText("Filter prompts…"), { target: { value: "changelog" } });
    await waitFor(() => expect(screen.queryByText("check the price feed")).toBeNull());
    expect(screen.getByText("update the changelog")).toBeTruthy();
  });
});
