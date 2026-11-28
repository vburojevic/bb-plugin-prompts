You think of the next three steps while the agent is still on the first one.
Prompts gives them a place to wait, next to the composer, and lets them go
when the agent is ready.

## What you get

- **Queue**: one-shot prompts you write now and use later. Inject one into
  the composer, send it to any thread, arm it to send when the agent goes
  idle, or book it for a time. A queue belongs to a thread, a project, or
  everywhere, and a thread's leftovers move to its project when the thread
  ends.
- **Snippets**: reusable, titled prompts with `{{fill-in}}` tokens. Inserting
  one never uses it up. Prompts also reads bb's own prompt history and offers
  to turn the prompts you keep retyping into snippets.
- **Quick replies**: after each turn, a row of chips above the composer
  suggests what to send next, one tap or one key away.

## How it works

Every composer gets a pill that counts what is waiting. The Prompts panel
shows every queue in one place, and the queue popover moves messages in and
out of bb's own message queue. From a terminal, `bb prompts` lists, adds,
sends and schedules prompts.

Quick replies come from the thread's own provider: it reads the end of the
conversation with its fastest model and mixes its picks with your usual
follow-ups and snippets. It runs once per finished turn, and only in a thread
you have open.

## Privacy and cost

Your queue, snippets and history stay on your machine in one SQLite file, with
no telemetry. AI quick replies send the end of the conversation to the
provider the thread already uses and count against that provider's usage. Set
`quickRepliesAi` to `off` to keep everything local, or pick other models with
`quickRepliesModels`.

## Requirements

bb 0.49 or later. Source and docs are on [GitHub](https://github.com/vburojevic/bb-plugin-prompts).
