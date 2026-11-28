// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { FillInDialog, PromptEditor, SnippetEditor, type SnippetDraft } from "./dialogs";

beforeAll(() => {
  installTestPluginRuntime();
});
import type { PromptDto, Rpc } from "./shared";

// Every phrase here is invented demo text.

/** A stand-in rpc client: `answers` per method, every call recorded. */
function fakeRpc(answers: Record<string, (input: unknown) => unknown> = {}) {
  const calls: { method: string; input: unknown }[] = [];
  const rpc = {
    call: vi.fn(async (method: string, input: unknown) => {
      calls.push({ method, input });
      const answer = answers[method];
      if (answer === undefined) return {};
      return answer(input);
    }),
  } as unknown as Rpc;
  return { rpc, calls };
}

const DRAFT: SnippetDraft = {
  id: null,
  title: "Review the diff",
  body: "review the diff for {{area}}",
  keywords: "",
  groupName: "",
  projectId: null,
};

afterEach(cleanup);

describe("FillInDialog", () => {
  const request = (confirmLabel?: string) => ({
    text: "deploy {{branch}} to {{env=staging}}",
    title: "Deploy",
    confirmLabel,
    complete: () => {},
  });

  it("names the action on its confirm button", () => {
    const { rpc } = fakeRpc({ fillValues: () => ({ values: {} }) });
    render(<FillInDialog request={request("Queue")} rpc={rpc} onDone={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Queue" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Insert" })).toBeNull();
  });

  it("takes the label as a prop too, and says Insert when nobody names one", () => {
    const { rpc } = fakeRpc({ fillValues: () => ({ values: {} }) });
    const { rerender } = render(
      <FillInDialog request={request()} rpc={rpc} onDone={vi.fn()} onCancel={vi.fn()} confirmLabel="Push" />,
    );
    expect(screen.getByRole("button", { name: "Push" })).toBeTruthy();
    rerender(<FillInDialog request={request()} rpc={rpc} onDone={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Insert" })).toBeTruthy();
  });

  it("hands back the filled text on confirm", async () => {
    const { rpc } = fakeRpc({ fillValues: () => ({ values: {} }) });
    const onDone = vi.fn();
    render(<FillInDialog request={request("Queue")} rpc={rpc} onDone={onDone} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("branch"), { target: { value: "main" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(onDone).toHaveBeenCalledWith("deploy main to staging");
  });
});

describe("SnippetEditor", () => {
  it("saves with Cmd+Enter or Ctrl+Enter from any field", async () => {
    const { rpc, calls } = fakeRpc({ addSnippet: () => ({ snippet: { id: "sn_1" } }) });
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<SnippetEditor draft={DRAFT} rpc={rpc} projectId={null} onSaved={onSaved} onClose={onClose} />);
    fireEvent.keyDown(screen.getByLabelText("Snippet body"), { key: "Enter", metaKey: true });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(calls).toEqual([
      {
        method: "addSnippet",
        input: {
          title: "Review the diff",
          body: "review the diff for {{area}}",
          keywords: "",
          groupName: null,
          projectId: null,
        },
      },
    ]);
    expect(onSaved).toHaveBeenCalledTimes(1);

    cleanup();
    const second = fakeRpc({ addSnippet: () => ({ snippet: { id: "sn_2" } }) });
    const closed = vi.fn();
    render(<SnippetEditor draft={DRAFT} rpc={second.rpc} projectId={null} onSaved={vi.fn()} onClose={closed} />);
    fireEvent.keyDown(screen.getByLabelText("Snippet title"), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
  });

  it("ignores a plain Enter, and the shortcut while the title is empty", async () => {
    const { rpc, calls } = fakeRpc();
    render(
      <SnippetEditor draft={{ ...DRAFT, title: "" }} rpc={rpc} projectId={null} onSaved={vi.fn()} onClose={vi.fn()} />,
    );
    fireEvent.keyDown(screen.getByLabelText("Snippet body"), { key: "Enter" });
    fireEvent.keyDown(screen.getByLabelText("Snippet body"), { key: "Enter", metaKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(0);
  });

  it("labels every field for assistive tech", () => {
    const { rpc } = fakeRpc();
    render(<SnippetEditor draft={DRAFT} rpc={rpc} projectId={null} onSaved={vi.fn()} onClose={vi.fn()} />);
    for (const name of ["Snippet title", "Snippet body", "Keywords", "Group"])
      expect(screen.getByLabelText(name)).toBeTruthy();
  });

  it("stays open with the draft when the save fails", async () => {
    const { rpc } = fakeRpc({
      addSnippet: () => {
        throw new Error("Title is too long");
      },
    });
    const onClose = vi.fn();
    render(<SnippetEditor draft={DRAFT} rpc={rpc} projectId={null} onSaved={vi.fn()} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Snippet title") as HTMLInputElement).value).toBe("Review the diff");
  });
});

describe("PromptEditor", () => {
  it("labels its text field", () => {
    const { rpc } = fakeRpc();
    const prompt = { id: "pq_1", text: "rerun the tests" } as PromptDto;
    render(<PromptEditor prompt={prompt} rpc={rpc} refresh={vi.fn()} onClose={vi.fn()} />);
    expect((screen.getByLabelText("Prompt text") as HTMLTextAreaElement).value).toBe("rerun the tests");
  });
});
