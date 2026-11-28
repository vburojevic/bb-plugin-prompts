// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { PromptRow, SnippetRow, UsedPromptRow, type PromptRowActions, type SnippetRowActions } from "./rows";

beforeAll(() => {
  installTestPluginRuntime();
});
import { queueTargets } from "./queue-target";
import type { PromptDto, SnippetDto } from "./shared";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";

// Every phrase here is invented demo text.
const PROMPT: PromptDto = {
  id: "pq_demo",
  text: "rerun the import tests after the parser fix",
  scope: "thread",
  threadId: "thr_here",
  projectId: "proj_demo",
  autoSend: false,
  sendAt: null,
  position: 0,
  lastError: null,
  originThreadTitle: null,
  createdAt: 0,
  updatedAt: 0,
  usedAt: null,
  usedVia: null,
} as unknown as PromptDto;

const SNIPPET: SnippetDto = {
  id: "sn_demo",
  title: "Review the diff",
  body: "review the diff for missing tests",
  description: "",
  keywords: "",
  groupName: null,
  projectId: null,
  useCount: 0,
} as unknown as SnippetDto;

const THREADS = {
  threads: [
    { id: "thr_a", title: "Parser cleanup" },
    { id: "thr_b", title: "Release notes" },
  ],
  total: 2,
};

function promptActions(overrides: Partial<PromptRowActions> = {}): PromptRowActions {
  return {
    onInject: vi.fn(),
    onSendNow: vi.fn(),
    onPush: vi.fn(),
    onEdit: vi.fn(),
    onSchedule: vi.fn(),
    onSaveAsSnippet: vi.fn(),
    onToggleArm: vi.fn(),
    onMove: vi.fn(),
    onChangeScope: vi.fn(),
    onSendToThread: vi.fn(),
    onDelete: vi.fn(),
    loadTargets: vi.fn(async () => THREADS),
    ...overrides,
  };
}

function snippetActions(overrides: Partial<SnippetRowActions> = {}): SnippetRowActions {
  return {
    onInsert: vi.fn(),
    onQueue: vi.fn(),
    targets: queueTargets("thr_here", "proj_demo"),
    onQueueLater: vi.fn(),
    loadTargets: vi.fn(async () => THREADS),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
}

/** Render at phone width (<= 767px): menus open as a bottom drawer. */
function phone(children: ReactNode) {
  return render(
    <CompactViewportOverrideProvider isCompactViewport>{children}</CompactViewportOverrideProvider>,
  );
}

function desktop(children: ReactNode) {
  return render(
    <CompactViewportOverrideProvider isCompactViewport={false}>{children}</CompactViewportOverrideProvider>,
  );
}

const AVAILABLE = { threadId: "thr_here", projectId: "proj_demo" };

afterEach(cleanup);

describe("row menus on a phone", () => {
  it("opens a prompt row's menu without crashing and drills into Send to thread", async () => {
    const actions = promptActions();
    phone(
      <PromptRow prompt={PROMPT} index={0} count={1} actions={actions} available={AVAILABLE} alwaysShowActions />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Prompt actions" }));
    const send = await screen.findByRole("menuitem", { name: "Send to thread" });
    expect(send.getAttribute("aria-expanded")).toBe("false");
    // Nothing is read until the sub menu opens.
    expect(actions.loadTargets).not.toHaveBeenCalled();

    fireEvent.click(send);
    expect(send.getAttribute("aria-expanded")).toBe("true");
    expect(actions.loadTargets).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Release notes" }));
    expect(actions.onSendToThread).toHaveBeenCalledWith(PROMPT, "thr_b");
  });

  it("opens a snippet row's menu and drills into Add to queue", async () => {
    const actions = snippetActions();
    phone(<SnippetRow snippet={SNIPPET} actions={actions} alwaysShowActions />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Review the diff" }));

    fireEvent.click(await screen.findByRole("menuitem", { name: "Add to queue" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Global queue" }));
    expect(actions.onQueue).toHaveBeenCalledWith(SNIPPET, expect.objectContaining({ scope: "global" }));
  });

  it("queues a snippet in another thread from the phone menu", async () => {
    const actions = snippetActions();
    phone(<SnippetRow snippet={SNIPPET} actions={actions} alwaysShowActions />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Review the diff" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Queue in another thread" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Parser cleanup" }));
    expect(actions.onQueue).toHaveBeenLastCalledWith(
      SNIPPET,
      expect.objectContaining({ scope: "thread", threadId: "thr_a" }),
    );
  });

  it("reads the threads again on every open, and says so when the read fails", async () => {
    let fail = true;
    const loadTargets = vi.fn(async () => {
      if (fail) throw new Error("offline");
      return THREADS;
    });
    phone(
      <PromptRow
        prompt={PROMPT}
        index={0}
        count={1}
        actions={promptActions({ loadTargets })}
        available={AVAILABLE}
        alwaysShowActions
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Prompt actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Send to thread" }));
    const retry = await screen.findByRole("menuitem", { name: "Could not load threads. Try again" });
    expect(screen.queryByText("Loading…")).toBeNull();

    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByRole("menuitem", { name: "Parser cleanup" })).toBeTruthy();
    expect(loadTargets).toHaveBeenCalledTimes(2);

    // Close and reopen the sub menu: a fresh read, the last list kept meanwhile.
    const send = screen.getByRole("menuitem", { name: "Send to thread" });
    fireEvent.click(send);
    fireEvent.click(send);
    expect(loadTargets).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("menuitem", { name: "Parser cleanup" })).toBeTruthy();
  });
});

describe("row menus on a desktop", () => {
  it("loads the threads when the sub menu opens from the keyboard", async () => {
    const actions = promptActions();
    desktop(
      <PromptRow prompt={PROMPT} index={0} count={1} actions={actions} available={AVAILABLE} alwaysShowActions />,
    );
    const trigger = screen.getByRole("button", { name: "Prompt actions" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const sub = await screen.findByRole("menuitem", { name: "Send to thread" });
    expect(actions.loadTargets).not.toHaveBeenCalled();
    await act(async () => sub.focus());
    fireEvent.keyDown(sub, { key: "ArrowRight" });
    await waitFor(() => expect(actions.loadTargets).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("menuitem", { name: "Release notes" })).toBeTruthy();
  });
});

describe("touch-visible row actions", () => {
  it("keeps Restore in view on a coarse pointer or a phone-width screen", () => {
    render(<UsedPromptRow prompt={PROMPT} onRestore={vi.fn()} />);
    const restore = screen.getByRole("button", { name: "Restore" });
    expect(restore.className).toContain("pointer-coarse:opacity-100");
    expect(restore.className).toContain("max-md:opacity-100");
  });

  it("shows a snippet row's actions when asked to, with no hover", () => {
    render(<SnippetRow snippet={SNIPPET} actions={snippetActions()} alwaysShowActions variant="roomy" />);
    const actions = screen.getByRole("button", { name: "Actions for Review the diff" }).parentElement!;
    expect(actions.className).toContain("opacity-100");
    expect(actions.className).not.toMatch(/(^|\s)opacity-0(\s|$)/);
  });
});
