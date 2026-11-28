---
name: prompt-queue
description: Queue follow-up prompts for later instead of acting on them now, and reuse saved snippets. Use when the user says "later", "after this", "next up", "queue this", "remind me to ask", or wants a reusable prompt saved.
---

# Prompt queue & snippets

Agents queue through bb's own message queue. The Prompts plugin's queue and
snippets are the user's alone: the plugin offers agents none of its
`prompts_*` tools, and agents do not run `bb prompts`.

## When to use

- The user mentions work to do *after* the current task ("later", "after this",
  "when you're done", "next up"): queue it in bb's queue instead of starting it
  now. bb delivers it when this thread's turn ends:

  ```sh
  bb thread queue create "$BB_THREAD_ID" 'Run the full test suite'
  ```

  For multi-line text use `--message-file -` with a quoted heredoc.
- The user names a time ("in an hour", "tomorrow morning"): queue it, then set
  its time with `--send-at` (an ISO 8601 timestamp or a duration such as `1h`).
  Do this only when the user asked for the time:

  ```sh
  bb thread queue update "$BB_THREAD_ID" <message-id> --send-at 1h
  ```

  `create --json` prints the new row's `id`.
- `bb thread queue list "$BB_THREAD_ID"` shows what already waits; `delete`
  removes a row the user takes back.
- Work that outlives this thread, a reusable snippet, or a prompt to keep for
  the project: tell the user where it goes in Prompts (below). Do not save it
  yourself.

The user can stash any row of bb's queue into the Prompts queue, and push it
back, from the queue popover's **In bb's queue** section.

## What the user has

- **Queue**: one-shot prompts scoped to a **thread**, a **project**, or
  **globally**. A thread prompt can be armed to send when the thread goes
  idle, or booked for a time. When a thread is archived or deleted, what it
  still has queued moves to its project.
- **Snippets**: reusable titled prompts; `{{token}}` is a fill-in and
  `{{token=default}}` carries a default. A **group** of snippets can be queued
  together as a checklist. The Prompts panel also proposes snippets from
  prompts the user keeps retyping in bb's prompt history.
- **Quick replies**: one-tap chips above each thread's composer. After a turn
  in a thread the user has open, the thread's own provider reads the end of
  the conversation with its fastest model and suggests what to send next,
  mixed with the user's usual follow-ups and snippets. Agents never trigger
  them.

The user reaches all of this from the composer's queue pill, the Prompts panel
in the left sidebar, and `bb prompts` (`bb plugin run prompts <command>` when
bb's own Prompt Library plugin also claims `bb prompts`). Point the user there
when they ask; `bb prompts --help` lists the commands for them.

## Settings

The user edits these in the plugin's settings:

- `quickReplies`: the quick-reply row on or off.
- `quickRepliesAi`: `on` (default) asks the thread's provider for
  suggestions after each finished turn; `off` shows the user's usual chips
  only.
- `quickRepliesModels`: one `provider = model` line per provider (for example
  `claude-code = claude-haiku-5-5`). Empty uses each provider's fastest model:
  Haiku 5.5 on Claude Code, gpt-6-luna on Codex.
- `quickReplyTap`: `send` or `fill`. With a draft in the composer a chip
  always joins the draft.
- `quickRepliesAfterStop`, `quickRepliesAfterDone`, `quickRepliesAnyTime`:
  the user's own chips, one per line, `Label | text to send` or just the text.
- `autoSendDelaySeconds`, `threadEnd`, `mineHistory`: the idle delay before an
  armed prompt sends, what happens to a thread's leftovers, and whether
  snippets are suggested from history.

## Notes

- If your session instructions mention prompts queued for this thread or
  project, finish the current task cleanly rather than starting open-ended new
  work. The user sends those prompts from the Prompts queue.
- When a thread ends, what it still has in the Prompts queue moves to its
  project, unless the user set `threadEnd` to `delete`. Say so rather than
  warning the user that their queue is about to disappear.
