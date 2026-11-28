<h1 align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="assets/icon-dark.svg"><img src="assets/icon-light.svg" width="44" height="44" alt=""></picture><br>
  Prompts
</h1>

<p align="center"><b>Stash prompts while the agent works. Keep the ones you retype.</b><br>
A prompt queue and a snippet library for <a href="https://getbb.app">bb</a>, sharing one SQLite database and one composer row.</p>

<p align="center">
<a href="https://github.com/vburojevic/bb-plugin-prompts/releases/latest"><img src="https://img.shields.io/github/v/release/vburojevic/bb-plugin-prompts?style=flat-square&color=57606a&label=release" alt="Latest release"></a>
<a href="https://getbb.app"><img src="https://img.shields.io/badge/bb-%E2%89%A5%200.49-57606a?style=flat-square" alt="Requires bb 0.49 or later"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-57606a?style=flat-square" alt="MIT license"></a>
<a href="https://github.com/get-bb/marketplace"><img src="https://img.shields.io/badge/BB%20Community-marketplace-57606a?style=flat-square" alt="Listed in the BB Community marketplace"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.png">
  <img src="assets/hero.png" width="100%" alt="A bb thread with the Prompts queue open above the composer: three prompts for this thread, one set to auto-send and one booked for a time, with the project and global queues one tab away.">
</picture>

You think of the next three steps while the agent is still on the first one.
Interrupting derails the turn, a scratch file gets lost, and "I'll remember"
does not survive lunch. So write them down where the agent can reach them, and
let them go when it is ready.

- **Queue**: one-shot prompts you write now and use later. Inject one into the
  composer, send it to any thread, arm it to fire when the agent goes idle, or
  book it for a time.
- **Snippets**: reusable, titled prompts with `{{fill-in}}` tokens. Inserting
  one never consumes it. The plugin also reads bb's own prompt history and
  offers to turn the things you keep retyping into snippets.
- **Quick replies**: the next message worth sending, one tap above the
  composer. After a turn, the thread's own provider reads the conversation with
  its fastest model and suggests what to send next, mixed with your usual
  prompts and snippets when they fit. Each chip's icon says what it asks for.

## Install

```sh
# from the BB Community marketplace
bb plugin install prompts

# or straight from source
bb plugin install git:https://github.com/vburojevic/bb-plugin-prompts.git
```

> [!IMPORTANT]
> Requires bb 0.49 or later. On bb 0.40 to 0.48, install v0.2.4, the last
> release for those versions:
> `bb plugin install git:https://github.com/vburojevic/bb-plugin-prompts.git@v0.2.4`

> [!NOTE]
> Your queue, snippets and history stay on your machine, in one SQLite file
> under the plugin's own data folder, with no telemetry. The one network call
> is AI quick replies: after a turn in a thread you have open, the end of that
> conversation goes to the provider the thread already uses. Set
> `quickRepliesAi` to `off` and nothing leaves your machine.

## The queue

Every composer gets a pill. Its badge counts everything reachable from where
you stand (this thread, this project, and global), and its color tells you
whether anything is about to happen without you opening it.

Prompts wait for you by default. Two ways to make one leave on its own:

- **Auto-send on idle**: arm it, and it goes when the agent next finishes.
- **Send later**: pick a time (15m, 1h, 3h, tomorrow 9am, or an exact time).
  A scheduled prompt sends even if the agent is busy; the message queues on
  the thread.

Both are visible on the row, so a queue never does something you cannot see
it about to do. The composer's <kbd>+</kbd> menu adds **Queue current draft**,
which saves the draft for later and clears the composer.

## A closer look

<table>
<tr>
<td width="50%" valign="top">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/snippets-dark.png">
  <img src="assets/screenshots/snippets.png" width="100%" alt="The snippet library: titled, grouped, searchable prompts with fill-in tokens visible in the titles.">
</picture>

### Snippets

Titled, grouped, searchable, and never consumed by use. Reach one from the
snippet pill, from the <kbd>+</kbd> menu as **Save draft as snippet**, or by
typing <kbd>@</kbd> or <kbd>~</kbd> in the composer. A mention resolves its
body fresh at send time, so editing the snippet changes what the next send
says.

</td>
<td width="50%" valign="top">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/fill-ins-dark.png">
  <img src="assets/screenshots/fill-ins.png" width="100%" alt="The fill-in dialog for a snippet: one field per token, and a preview of the exact prompt the agent will receive.">
</picture>

### Fill-ins

`{{branch}}` asks for a value. `{{env=staging}}` asks with `staging` already
filled in. The dialog remembers the last value you gave each token name, so
the second time you use a snippet with `{{branch}}` it is already there. It
shows you the finished prompt before it goes anywhere.

</td>
</tr>
<tr>
<td width="50%" valign="top">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/manager-dark.png">
  <img src="assets/screenshots/manager.png" width="100%" alt="The Prompts nav panel: project queues, per-thread queues with run and pause controls, the global queue, and recently used prompts.">
</picture>

### Every queue in one place

The **Prompts** nav panel is every queue at once: each project's queue, each
thread's queue with its own **Run queue** and **Pause**, the global queue, the
snippet library with its mined suggestions, and the prompts you recently sent
or injected, still there and ready to restore.

</td>
<td width="50%" valign="top">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/panel-dark.png">
  <img src="assets/screenshots/panel.png" width="100%" alt="The Prompts tab in a thread's side panel: the thread, project and global queues, snippets and recently used prompts.">
</picture>

### Beside the thread

Open **Prompts** from the thread's side panel (<kbd>⌘</kbd> <kbd>J</kbd>, then
the new tab menu) to keep the same queue and snippets open next to the
conversation while you work.

### Suggested snippets

`bb prompts suggest` (and the Suggestions row in the panel) mines bb's prompt
history, clusters the prompts you keep retyping, and offers them as snippets
with the varying parts already turned into tokens.

</td>
</tr>
</table>

> [!TIP]
> Tell an agent "later" and it stashes the follow-up with `prompts_queue`
> instead of starting it or forgetting it.

## Scopes: where a prompt lives

| Scope       | Belongs to  | Can arm or schedule | Reachable from     |
| ----------- | ----------- | ------------------- | ------------------ |
| **thread**  | one thread  | yes                 | that thread        |
| **project** | one project | no                  | every thread in it |
| **global**  | nothing     | no                  | everywhere         |

Only a thread has an idle event, so only thread-scoped prompts can auto-send
or be scheduled.

Adding a snippet to the queue puts it in **the most specific queue you are
standing in**: this thread if you are in one, otherwise this project,
otherwise global. The row menu's **Add to queue** submenu names all three, and
**Queue in another thread** reaches any other thread without leaving the
panel.

**A thread ending is not the end of its prompts.** When a thread is archived
or deleted, everything still queued for it moves to its project's queue,
tagged with the thread it came from, so the next session in that project
still has your writing. Set `threadEnd` to `delete` if you would rather they
went with the thread.

## Auto-send, carefully

Arming a prompt means "send this when the agent finishes". `thread.idle` also
fires when the agent stops to ask *you* something, so an armed prompt waits
out `autoSendDelaySeconds` first, and anything that puts the thread back to
work cancels it. A failed thread never goes idle at all, so the plugin pauses
that thread's queue and says so rather than leaving prompts waiting forever.

```mermaid
flowchart LR
  idle["Agent finishes<br>(thread.idle)"] --> wait["Wait autoSendDelaySeconds"]
  wait -->|"thread goes active again"| keep["Canceled: prompt stays queued"]
  wait -->|"still idle"| send["Send the next armed prompt"]
  failed["Thread fails"] --> pause["Queue paused, prompts kept"]
```

Claims are atomic: a duplicate idle event, the cron sweep, and the UI can race
freely and a prompt still sends exactly once. A failed send re-queues the
prompt with the error attached.

## Quick replies

The row above a thread's composer offers the messages you are most likely to
send next. When a turn finishes in the thread you have open, the thread's own
provider reads the end of the conversation with its fastest model and suggests
up to five: answers when the agent asked you something, steps specific to the
thread, and your own habits and snippets when they fit.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/quick-replies-ai-dark.png">
  <img src="assets/screenshots/quick-replies-ai.png" width="100%" alt="The agent described a change it had not made. Above the composer, identical outline chips, each with an icon for what it asks: Make the dates.ts change with the shortcut Option 1, then Update the null-expecting callers, Run the tests after the edit and List the callers. Hovering the first chip opens a small card with the full message, why it fits, and Dismiss, Edit and Send.">
</picture>

**It waits for the good ones.** While the agent works, the row stays out of
the way. When the turn ends, a quiet *Suggesting replies* line holds its place
while the model reads, and then the picks land together, one after another.
Nothing older shows first. If the model cannot answer, your usual chips show
instead, with a retry.

**Icons say what a chip asks.** Continue plays, Status shows activity, tests
get a test tube, an error gets a warning sign, a release gets a rocket. The
model names each of its picks' topics; your own chips get theirs from their
words.

**Just the chips.** Nothing extra sits above the composer. Hover a chip, or
reach it with the keyboard, and a small card opens from it with the full
message it sends, why it is there, and **Dismiss**, **Edit** and **Send**. On
a phone, press and hold a chip for the same as a sheet. A chip's label is
short; what it sends is the full message, written the way you write.

**The best next step leads.** It is first, with its shortcut.
**Option+1** to **5** (Alt on Windows and Linux) sends a chip from the
composer; arrow keys move along the row, **E** edits the focused chip and
**Delete** dismisses it. Point at the row and an arrow at its end asks again; on a touch screen, **Suggest others** is in the chip's card, and no shortcut keys show. Taps and
dismissals are remembered per project: what you use rises, and what you
dismiss is not suggested again.

**One chip per idea.** Two phrasings of the same request ("Use ask mode",
"Use ask mode in bb") show as one chip, and the next idea takes the freed
place. Answers to the agent's question always stay, even when they read
alike. The row sits first above the composer, over other plugins' banners.

| The thread                       | The row                                              |
| -------------------------------- | ---------------------------------------------------- |
| Turn finished                    | *Suggesting replies*, then the model's picks         |
| Turn interrupted                 | **Continue** with the model's picks                  |
| Turn failed (rate limit, provider error) | **Continue**, which retries the failed turn  |
| Agent is working                 | Nothing                                              |
| You are typing                   | Chips that complete your draft                       |
| Agent asked you something        | Nothing: the answer form owns the composer           |
| Suggestions off, or no answer    | Your usual chips and **Status**                      |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/quick-replies-phone-dark.png">
    <img src="assets/screenshots/quick-replies-phone.png" width="380" alt="On a phone, pressing and holding a chip opens a sheet with the full message, why it fits, a large Send button, Edit, Dismiss and Suggest others.">
  </picture>
</p>

**Which model, and what it costs.** On Claude Code it is Haiku 5.5 and on
Codex gpt-6-luna, both at medium thinking; on any other provider the smallest
model it offers. It runs once per finished turn, only for a thread on your screen, so a
fleet of threads you never open never calls a model. The provider's own CLI
answers when it is signed in; otherwise a short-lived hidden bb thread on the
same provider does, in a scratch workspace that is deleted with it, so it works
with bb's Account Pooler too. The conversation goes only to the provider the
thread already uses. Pick other models with `quickRepliesModels`, or switch the
model off with `quickRepliesAi`; the row then shows your usual chips right after
each turn.

**Nothing sends without a tap.** With a draft in the composer a chip joins the
draft instead, so a half-written prompt never goes out by accident. Set
`quickReplyTap` to `fill` to always fill the composer and press send yourself.
A snippet with `{{fill-ins}}` always opens in the composer.

**Continue after a failure retries the turn** through bb's own retry: if the
provider never received your last message it goes again as you wrote it,
otherwise the agent picks up where it stopped. When a retry is already queued
(by another plugin, or an earlier tap) the chip sends its text instead.

**Your usual chips are learned on your machine.** The same history scan that
suggests snippets counts the short prompts you type (40 characters or less,
typed at least three times) and folds typos into the spelling you use most.
Fill `quickRepliesAfterDone` to pick your own instead; until the first scan
finishes, or with `mineHistory` off, generic follow-ups stand in.

Each list is one chip per line, `Label | text to send`, or just the text:

```text
Continue | continue
Status | status
Write the docs
```

## bb's own queue

bb has a native per-thread message queue that auto-delivers at the next turn
boundary. This plugin bridges to it: **push** a stashed prompt into it, or
**stash** one back out to stop it delivering. Copy-then-delete, so a message
can never be lost in the handoff. The **In bb's queue** section updates the
moment bb's queue changes, from the composer, from bb's queue card, or when a
message is delivered.

## Reference

<details>
<summary><b>Reading the composer pill</b></summary>
<br>

States are strictly ordered, and the most urgent one wins:

| State         | Looks like                        | Means                                                |
| ------------- | --------------------------------- | ---------------------------------------------------- |
| **idle**      | muted glyph, no count             | nothing queued here                                  |
| **queued**    | solid count chip                  | prompts waiting; nothing sends on its own            |
| **scheduled** | accent tint, calendar glyph       | a send is booked for a time                          |
| **armed**     | accent tint, clock glyph (pulses) | sends when the agent finishes; pulses while it works |
| **paused**    | pause glyph                       | armed prompts deliberately held                      |
| **failed**    | red tint, alert glyph             | a send failed; the prompt is still queued            |

Hovering names the specifics, for example "1 prompt will send when the agent
finishes · 2 for this thread" or "next send in 3 hours (Aug 13, 02:50 PM)",
and that same sentence is the button's accessible name.

</details>

<details>
<summary><b>Keyboard</b></summary>
<br>

| Keys                                      | Where                                          | Does                         |
| ----------------------------------------- | ---------------------------------------------- | ---------------------------- |
| <kbd>@</kbd> or <kbd>~</kbd>              | the composer                                   | mention a snippet            |
| <kbd>⌘</kbd>/<kbd>Ctrl</kbd> <kbd>Enter</kbd> | the write box in the popover, panel or manager | queue the prompt             |
| <kbd>⌘</kbd>/<kbd>Ctrl</kbd> <kbd>Enter</kbd> | **Edit prompt**                                | save the edit                |
| <kbd>Enter</kbd>                          | the fill-in dialog                             | finish with the filled prompt (insert or queue it) |

</details>

<details>
<summary><b>CLI</b></summary>
<br>

```
bb prompts list [--json]                 # thread + project + global
bb prompts add [-p|-g] [--arm] [--at +5m|ISO] <text…>
bb prompts send <id>                     # send to this thread now
bb prompts push <id>                     # move into bb's native queue
bb prompts stash                         # pull bb's queued messages into the stash
bb prompts arm|disarm <id>
bb prompts run                           # arm the whole thread queue
bb prompts pause | resume
bb prompts promote [<id>]                # keep for the project, past this thread
bb prompts rm <id>
bb prompts snips [query] [--json]
bb prompts snip-add --title <t> [--keywords <k>] [--group <g>] [--project] <body…>
bb prompts snip-show <id> [--set key=value …]
bb prompts snip-rm <id>
bb prompts group <name> [-p|-g]          # queue a whole group, in writing order
bb prompts suggest [--refresh] [--json]
```

`--` ends option parsing, so `bb prompts add -- -g starts the text` queues
text beginning with a dash.

</details>

<details>
<summary><b>Agent tools</b></summary>
<br>

`prompts_queue`, `prompts_list`, `prompts_snippets`, `prompts_snippet_get`,
`prompts_snippet_save`. The point of the first one: when you tell an agent
"later", it stashes the follow-up instead of starting it or forgetting it.

Agents also see a short instruction block naming how many prompts are waiting
for the thread and the project.

</details>

<details>
<summary><b>Settings</b></summary>
<br>

| Key                    | Default                | Meaning                                    |
| ---------------------- | ---------------------- | ------------------------------------------ |
| `autoSendDelaySeconds` | `20`                   | Grace period before an armed prompt sends  |
| `threadEnd`            | `keep for the project` | Archived or deleted thread: promote or delete |
| `mineHistory`          | `on`                   | Scan prompt history to suggest snippets and learn quick replies |
| `quickReplies`         | `true`                 | Show the quick-reply row above thread composers |
| `quickRepliesAi`       | `on`                   | Ask the thread's provider for suggestions after each turn |
| `quickRepliesModels`   | empty                  | `provider = model` per line; empty means each provider's fastest |
| `quickReplyTap`        | `send`                 | `send` sends on tap, `fill` fills the composer |
| `quickRepliesAfterStop` | `Continue \| continue` | Chips after a failed or interrupted turn; the first retries a failure |
| `quickRepliesAfterDone` | empty                 | Chips after a finished turn; empty means learned from history |
| `quickRepliesAnyTime`  | `Status \| status`     | Chips after your usual ones when there are no AI suggestions |

```sh
bb plugin config prompts
bb plugin config prompts set autoSendDelaySeconds 10
```

</details>

<details>
<summary><b>Development</b></summary>
<br>

```sh
npm install          # once
npm test             # vitest
npm run typecheck    # tsc --noEmit (server + app)
bb plugin build      # dist/server.js + dist/app.js
bb plugin reload prompts
npm run screenshots  # re-shoot the images above against a demo bb
```

Layout:

```
server.ts           factory: settings, rpc, events, schedule, tools, mentions, cli
lib/contract.ts     the rpc contract + the DTO types the frontend imports
lib/store.ts        SQLite: queue, snippets, thread state, fill-in values
lib/operations.ts   send / stash / push / promote: one copy, three callers
lib/queued-messages.ts the bridge to bb's own per-thread queue
lib/history.ts      bb's prompt-history rows, made minable
lib/suggest.ts      history mining: cluster, template, rank
lib/mining.ts       the cache and the single background pass in front of it
lib/template.ts     {{fill-in}} tokens
lib/time.ts         --at times: +5m, +2h, ISO
lib/quick-replies.ts quick replies: learn from history, read thread state, build the row
lib/reply-topics.ts what a chip asks for, which picks its icon
lib/ai-replies.ts   AI quick replies: the prompt, reading the answer, model choice
lib/ai-service.ts   one generation per thread per turn, cached, announced over realtime
lib/model-runner.ts the provider's CLI, or a hidden bb thread when the CLI is not signed in
lib/cli.ts          bb prompts …
lib/agent-tools.ts  prompts_* tools
lib/test-host.ts    a fake bb, enough to drive server.ts in tests
app.tsx             registrations only
app/                shared.ts, rows, dialogs, actions, queue-view, composer, manager, quick-replies
components/ui/      vendored UI; icon.tsx draws bb's own icons
assets/icons/       the nine chip icons bb has no glyph for
skills/             prompt-queue: what agents read about the queue
scripts/            capture-screenshots.mjs and mobile-test.mjs: drive a real bb
```

`components/ui/` is vendored shadcn source you own. Edit freely, and add more
with `npx shadcn add @bb/select`. React, the radix portal primitives, `sonner`,
`clsx`, `tailwind-merge` and `class-variance-authority` come from the bb app at
runtime and are never bundled, so they are dev dependencies. Icons come from
bb too: `Icon` wraps bb's `experimental_Icon`, and the few names bb lacks are
SVGs in `assets/icons/`, declared in `bb.branding.experimental_icons`.

The bb plugin API types come from the
[`@get-bb/plugin-sdk`](https://www.npmjs.com/package/@get-bb/plugin-sdk) dev
dependency, pinned to the SDK the plugin targets. `bb plugin types` moves the
pin to the installed bb's SDK.

</details>

<details>
<summary><b>Troubleshooting</b></summary>
<br>

**Tests fail with a `NODE_MODULE_VERSION` mismatch.** The tests drive real
SQLite, so `better-sqlite3`'s native binding has to match the Node running
them. Switching Node versions (a `mise` shell vs a Homebrew one) breaks it;
`npm rebuild better-sqlite3` under the Node you test with fixes it.

**`bb prompts add` says "unknown command".** bb's built-in Prompt Library
plugin (`bb--prompt-library`, off by default) also uses the `bb prompts`
command, and when it is enabled it wins. Run this plugin's commands with the
explicit form, `bb plugin run prompts <command> …`, or turn the library off in
Settings → Plugins. The agent tools are not affected.

</details>

<details>
<summary><b>About the screenshots</b></summary>
<br>

Every image above is Chromium driving a real bb with this plugin installed:
the same DOM you get. Only the *data* is invented: a throwaway bb with its own
data folder and ports, a few made-up projects and threads, and prompts and
snippets added through the CLI. `npm run screenshots` re-shoots them, light
and dark, and frames the hero.

</details>

## License

[MIT](LICENSE) © Vedran Burojević

<p align="center"><sub>More bb plugins by the same author: <a href="https://github.com/vburojevic/bb-plugins"><b>vburojevic/bb-plugins</b></a></sub></p>
