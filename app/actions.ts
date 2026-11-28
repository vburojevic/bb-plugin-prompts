// The shared behaviour behind a prompt row's menu, so the popover and the
// manager cannot disagree about what "delete" or "keep for this project" does.
import { toast } from "sonner";
import {
  SCOPE_LABEL,
  type PromptDto,
  type Rpc,
  type Scope,
  type SnippetDto,
} from "./shared";

/**
 * The message a failed rpc shows. The server's own message when it sent one
 * (a validation error says what to fix); the action's plain fallback when the
 * request never got an answer.
 */
export function failureMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

/**
 * Run a mutation and turn a rejection into an error toast. Every click in this
 * plugin is fire-and-forget (`void run(...)`), so a rejection nobody catches
 * used to vanish as an unhandled promise rejection while the button looked as
 * if it had worked. Resolves to undefined on failure.
 */
export async function run<T>(
  work: () => Promise<T>,
  fallback: string,
): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    toast.error(failureMessage(error, fallback));
    return undefined;
  }
}

export interface PromptActionDeps {
  rpc: Rpc;
  refresh: () => void;
  /** The surface's own scope, for scope moves and target filtering. */
  threadId: string | null;
  projectId: string | null;
  onEdit: (prompt: PromptDto) => void;
  onSchedule: (prompt: PromptDto) => void;
  onSaveAsSnippet: (prompt: PromptDto) => void;
}

export function createPromptActions(deps: PromptActionDeps) {
  const { rpc, refresh, threadId, projectId } = deps;

  async function remove(prompt: PromptDto): Promise<void> {
    const result = await run(
      () => rpc.call("deletePrompt", { id: prompt.id }),
      "Could not delete the prompt",
    );
    if (!result?.deleted) return;
    refresh();
    toast("Prompt deleted", {
      action: {
        label: "Undo",
        onClick: () =>
          void run(
            () =>
              rpc.call("addPrompt", {
                text: prompt.text,
                scope: prompt.scope,
                threadId: prompt.threadId,
                projectId: prompt.projectId,
                autoSend: prompt.autoSend,
              }),
            "Could not bring the prompt back",
          ).then(refresh),
      },
    });
  }

  async function toggleArm(prompt: PromptDto): Promise<void> {
    await run(
      () =>
        rpc.call("updatePrompt", {
          id: prompt.id,
          autoSend: !prompt.autoSend,
        }),
      prompt.autoSend ? "Could not disarm the prompt" : "Could not arm the prompt",
    );
    refresh();
  }

  /**
   * Scope moves name their destination explicitly. Inferring it from the row
   * is what once produced thread-scoped prompts with no thread — invisible
   * everywhere, still in the database.
   */
  async function changeScope(prompt: PromptDto, scope: Scope): Promise<void> {
    const target = {
      scope,
      threadId: scope === "thread" ? threadId : null,
      projectId:
        scope === "project" ? (projectId ?? prompt.projectId) : prompt.projectId,
    };
    if (scope === "thread" && target.threadId === null) {
      toast.error("Open a thread to move a prompt into it");
      return;
    }
    if (scope === "project" && target.projectId === null) {
      toast.error("No project here to keep this prompt for");
      return;
    }
    const result = await run(
      () => rpc.call("movePrompt", { id: prompt.id, ...target }),
      "Could not move the prompt",
    );
    refresh();
    if (result === undefined) return;
    if (result.error) toast.error(result.error);
    else
      toast.success(
        scope === "project"
          ? "Kept for this project — it survives the thread"
          : `Moved to ${SCOPE_LABEL[scope]}`,
      );
  }

  async function sendToThread(
    prompt: PromptDto,
    targetThreadId: string,
  ): Promise<void> {
    const result = await run(
      () =>
        rpc.call("sendPromptToThread", {
          id: prompt.id,
          threadId: targetThreadId,
        }),
      "Send failed",
    );
    refresh();
    if (result === undefined) return;
    if (result.sent) toast.success("Prompt sent");
    else toast.error(result.error ?? "Send failed");
  }

  /** Rejects on failure: the sub menu says so instead of "No other threads". */
  async function loadTargets(): Promise<{
    threads: { id: string; title: string }[];
    total: number;
  }> {
    const { threads, total } = await rpc.call("listTargets", {
      excludeThreadId: threadId,
    });
    return { threads, total };
  }

  async function restore(prompt: PromptDto): Promise<void> {
    const result = await run(
      () => rpc.call("restorePrompt", { id: prompt.id }),
      "Could not restore the prompt",
    );
    refresh();
    if (result !== undefined) toast.success("Restored to queue");
  }

  return {
    remove,
    toggleArm,
    changeScope,
    sendToThread,
    loadTargets,
    restore,
    onEdit: deps.onEdit,
    onSchedule: deps.onSchedule,
    onSaveAsSnippet: deps.onSaveAsSnippet,
  };
}

/**
 * Reordering rejects cleanly when the list moved under the user (another
 * surface added a prompt, an armed one drained). The old code dropped that on
 * the floor and left the rows where the drag put them.
 */
export function createReorder(rpc: Rpc, refresh: () => void) {
  return async function reorder(
    ref: { scope: Scope; threadId: string | null; projectId: string | null },
    ids: string[],
  ): Promise<void> {
    const result = await run(
      () => rpc.call("reorderPrompts", { ...ref, ids }),
      "Could not reorder the queue",
    );
    refresh();
    if (result !== undefined && !result.reordered)
      toast("The queue changed while you were reordering — refreshed");
  };
}

/**
 * Delete a snippet and offer Undo, the same on every surface. Undo saves it
 * again with everything it had except its id and use count.
 */
export async function deleteSnippetWithUndo(
  rpc: Rpc,
  snippet: SnippetDto,
  refresh: () => void,
): Promise<void> {
  const result = await run(
    () => rpc.call("deleteSnippet", { id: snippet.id }),
    "Could not delete the snippet",
  );
  if (result === undefined) return;
  refresh();
  toast(`“${snippet.title}” deleted`, {
    action: {
      label: "Undo",
      onClick: () =>
        void run(
          () =>
            rpc.call("addSnippet", {
              title: snippet.title,
              body: snippet.body,
              description: snippet.description,
              keywords: snippet.keywords,
              groupName: snippet.groupName,
              projectId: snippet.projectId,
            }),
          "Could not bring the snippet back",
        ).then(refresh),
    },
  });
}
