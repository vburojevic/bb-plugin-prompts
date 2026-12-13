import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createStore, MIGRATIONS, withStatementCache, type Db } from "./store";

function makeStore(nowRef?: { value: number }) {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const store = createStore(
    db as unknown as Db,
    nowRef ? () => nowRef.value : undefined,
  );
  return { db, store };
}

describe("queue", () => {
  it("adds thread, project, and global prompts with increasing positions", () => {
    const { store } = makeStore();
    const first = store.addPrompt({
      text: "a",
      scope: "thread",
      threadId: "t1",
      autoSend: false,
    });
    const second = store.addPrompt({
      text: "b",
      scope: "thread",
      threadId: "t1",
      autoSend: false,
    });
    const project = store.addPrompt({
      text: "p",
      scope: "project",
      projectId: "prj1",
      autoSend: true, // must be dropped: only threads have an idle event
    });
    const other = store.addPrompt({
      text: "c",
      scope: "global",
      autoSend: true, // same
    });
    expect(second.position).toBeGreaterThan(first.position);
    expect(project.autoSend).toBe(false);
    expect(other.autoSend).toBe(false);
    expect(
      store.listQueued({ scope: "thread", threadId: "t1" }).map((p) => p.text),
    ).toEqual(["a", "b"]);
    expect(store.listQueued({ scope: "project", projectId: "prj1" })).toHaveLength(1);
    expect(store.listQueued({ scope: "global" })).toHaveLength(1);
  });

  it("keeps a thread prompt's project so it can be promoted later", () => {
    const { store } = makeStore();
    const prompt = store.addPrompt({
      text: "a",
      scope: "thread",
      threadId: "t1",
      projectId: "prj1",
      autoSend: false,
    });
    expect(prompt.threadId).toBe("t1");
    expect(prompt.projectId).toBe("prj1");
  });

  it("rejects a scope with no owner, and scheduling anything but a thread", () => {
    const { store } = makeStore();
    expect(() =>
      store.addPrompt({ text: "x", scope: "thread", threadId: null, autoSend: false }),
    ).toThrow();
    expect(() =>
      store.addPrompt({ text: "x", scope: "project", projectId: null, autoSend: false }),
    ).toThrow();
    expect(() =>
      store.addPrompt({ text: "x", scope: "global", autoSend: false, sendAt: 123 }),
    ).toThrow();
  });

  it("claims atomically: the second claim loses", () => {
    const { store } = makeStore();
    const prompt = store.addPrompt({
      text: "once",
      scope: "thread",
      threadId: "t1",
      autoSend: true,
    });
    const won = store.claimPrompt(prompt.id, "auto-send");
    const lost = store.claimPrompt(prompt.id, "auto-send");
    expect(won?.status).toBe("used");
    expect(won?.usedVia).toBe("auto-send");
    expect(lost).toBeNull();
    expect(store.nextArmed("t1")).toBeNull();
  });

  it("requeues a failed send at the tail with the error recorded", () => {
    const { store } = makeStore();
    const first = store.addPrompt({
      text: "first",
      scope: "thread",
      threadId: "t1",
      autoSend: true,
    });
    store.addPrompt({
      text: "second",
      scope: "thread",
      threadId: "t1",
      autoSend: false,
    });
    store.claimPrompt(first.id, "auto-send");
    const requeued = store.requeuePrompt(first.id, "boom");
    expect(requeued?.status).toBe("queued");
    expect(requeued?.lastError).toBe("boom");
    // Tail position: after "second".
    expect(
      store.listQueued({ scope: "thread", threadId: "t1" }).map((p) => p.text),
    ).toEqual(["second", "first"]);
    // A clean claim clears the error.
    const reclaimed = store.claimPrompt(first.id, "inject");
    expect(reclaimed?.lastError).toBeNull();
  });

  it("reorders only with a complete id permutation", () => {
    const { store } = makeStore();
    const a = store.addPrompt({ text: "a", scope: "global", autoSend: false });
    const b = store.addPrompt({ text: "b", scope: "global", autoSend: false });
    const c = store.addPrompt({ text: "c", scope: "global", autoSend: false });
    expect(
      store.reorderPrompts({ scope: "global" }, [c.id, a.id, b.id]),
    ).toBe(true);
    expect(store.listQueued({ scope: "global" }).map((p) => p.text)).toEqual([
      "c",
      "a",
      "b",
    ]);
    // Partial or foreign lists are refused.
    expect(store.reorderPrompts({ scope: "global" }, [a.id, b.id])).toBe(false);
    expect(
      store.reorderPrompts({ scope: "global" }, [a.id, b.id, "pq_nope"]),
    ).toBe(false);
  });

  it("drains armed prompts in position order", () => {
    const { store } = makeStore();
    const a = store.addPrompt({ text: "a", scope: "thread", threadId: "t1", autoSend: true });
    const b = store.addPrompt({ text: "b", scope: "thread", threadId: "t1", autoSend: true });
    store.reorderPrompts({ scope: "thread", threadId: "t1" }, [b.id, a.id]);
    expect(store.nextArmed("t1")?.text).toBe("b");
    store.claimPrompt(b.id, "auto-send");
    expect(store.nextArmed("t1")?.text).toBe("a");
  });

  it("lists due scheduled prompts and finds the earliest next scheduled time", () => {
    const nowRef = { value: 1_000 };
    const { store } = makeStore(nowRef);
    expect(store.nextScheduledAt()).toBeNull();
    const later = store.addPrompt({
      text: "later",
      scope: "thread",
      threadId: "t1",
      autoSend: false,
      sendAt: 9_000,
    });
    const sooner = store.addPrompt({
      text: "sooner",
      scope: "thread",
      threadId: "t1",
      autoSend: false,
      sendAt: 5_000,
    });
    expect(store.nextScheduledAt()).toBe(5_000);
    expect(store.listDue(4_999)).toHaveLength(0);
    expect(store.listDue(5_000)).toHaveLength(1);
    store.claimPrompt(sooner.id, "scheduled");
    expect(store.nextScheduledAt()).toBe(9_000);
    store.deletePrompt(later.id);
    expect(store.nextScheduledAt()).toBeNull();
  });

  it("prunes used prompts beyond the keep limit", () => {
    const nowRef = { value: 0 };
    const { store } = makeStore(nowRef);
    for (let i = 0; i < 5; i++) {
      nowRef.value = i;
      const prompt = store.addPrompt({
        text: `p${i}`,
        scope: "global",
        autoSend: false,
      });
      store.claimPrompt(prompt.id, "inject");
    }
    store.pruneUsed(2);
    expect(store.listRecentlyUsed(null, null, 10)).toHaveLength(2);
  });
});

describe("scope moves", () => {
  it("never produces a prompt no list can return", () => {
    const { store } = makeStore();
    const prompt = store.addPrompt({ text: "a", scope: "global", autoSend: false });
    // The shipped bug: "move to this thread" with no thread id wrote
    // scope='thread', thread_id=NULL — a row that matched no query.
    expect(() => store.movePrompt(prompt.id, { scope: "thread" })).toThrow();
    expect(() => store.movePrompt(prompt.id, { scope: "project" })).toThrow();
    expect(store.listQueued({ scope: "global" })).toHaveLength(1);
  });

  it("moves between all three scopes and clears thread-only state", () => {
    const { store } = makeStore();
    const prompt = store.addPrompt({
      text: "a",
      scope: "thread",
      threadId: "t1",
      projectId: "prj1",
      autoSend: true,
      sendAt: 5_000,
    });
    const project = store.movePrompt(prompt.id, {
      scope: "project",
      projectId: "prj1",
    });
    expect(project?.scope).toBe("project");
    expect(project?.threadId).toBeNull();
    // Arming and scheduling belong to threads; they cannot survive the move.
    expect(project?.autoSend).toBe(false);
    expect(project?.sendAt).toBeNull();
    expect(store.listQueued({ scope: "project", projectId: "prj1" })).toHaveLength(1);

    const back = store.movePrompt(prompt.id, { scope: "thread", threadId: "t2" });
    expect(back?.threadId).toBe("t2");
    expect(back?.projectId).toBe("prj1");
    expect(store.listQueued({ scope: "thread", threadId: "t2" })).toHaveLength(1);

    const global = store.movePrompt(prompt.id, { scope: "global" });
    expect(global?.scope).toBe("global");
    expect(global?.threadId).toBeNull();
    expect(store.listQueued({ scope: "global" })).toHaveLength(1);
  });

  it("repairs prompts a previous version orphaned", () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS.slice(0, 7)) db.exec(statement);
    // Exactly what the old updatePrompt wrote for "move to this thread".
    db.prepare(
      `INSERT INTO prompts (id, scope, thread_id, text, status, auto_send, position, created_at, updated_at)
       VALUES ('pq_orphan', 'thread', NULL, 'lost', 'queued', 0, 1, 1, 1)`,
    ).run();
    for (const statement of MIGRATIONS.slice(7)) db.exec(statement);
    const store = createStore(db as unknown as Db);
    expect(store.listQueued({ scope: "global" }).map((p) => p.text)).toEqual([
      "lost",
    ]);
  });
});

describe("thread lifecycle", () => {
  it("promotes a thread's prompts to its project, keeping order and origin", () => {
    const { store } = makeStore();
    store.addPrompt({
      text: "a",
      scope: "thread",
      threadId: "t1",
      projectId: "prj1",
      autoSend: true,
    });
    store.addPrompt({
      text: "b",
      scope: "thread",
      threadId: "t1",
      projectId: "prj1",
      autoSend: false,
    });
    const promoted = store.promoteThreadPrompts("t1", {
      projectId: "prj1",
      threadTitle: "Fix the flaky test",
    });
    expect(promoted).toHaveLength(2);
    const project = store.listQueued({ scope: "project", projectId: "prj1" });
    expect(project.map((p) => p.text)).toEqual(["a", "b"]);
    expect(project[0]!.originThreadTitle).toBe("Fix the flaky test");
    expect(project[0]!.autoSend).toBe(false);
    expect(store.listQueued({ scope: "thread", threadId: "t1" })).toHaveLength(0);
  });

  it("falls back to the global queue when the thread has no project", () => {
    const { store } = makeStore();
    store.addPrompt({ text: "a", scope: "thread", threadId: "t1", autoSend: false });
    const promoted = store.promoteThreadPrompts("t1");
    expect(promoted[0]!.scope).toBe("global");
    expect(store.listQueued({ scope: "global" })).toHaveLength(1);
  });

  it("deletes only the thread's own queued prompts", () => {
    const { store } = makeStore();
    store.addPrompt({ text: "a", scope: "thread", threadId: "t1", autoSend: false });
    store.addPrompt({ text: "b", scope: "global", autoSend: false });
    expect(store.deleteThreadPrompts("t1")).toBe(1);
    expect(store.listQueued({ scope: "global" })).toHaveLength(1);
  });

  it("tracks pause state per thread", () => {
    const { store } = makeStore();
    expect(store.isPaused("t1")).toBe(false);
    store.setPaused("t1", true);
    expect(store.isPaused("t1")).toBe(true);
    expect(store.pausedThreadIds()).toEqual(["t1"]);
    store.setPaused("t1", false);
    expect(store.isPaused("t1")).toBe(false);
    expect(store.pausedThreadIds()).toEqual([]);
  });

  it("counts and arms a thread's queue", () => {
    const { store } = makeStore();
    store.addPrompt({ text: "a", scope: "thread", threadId: "t1", autoSend: false });
    store.addPrompt({ text: "b", scope: "thread", threadId: "t1", autoSend: false });
    store.addPrompt({ text: "c", scope: "global", autoSend: false });
    expect(store.countQueued("t1")).toBe(2);
    expect(store.setArmedForThread("t1", true)).toBe(2);
    expect(store.setArmedForThread("t1", true)).toBe(0);
    expect(store.setArmedForThread("t1", false)).toBe(2);
  });
});

describe("snippets", () => {
  it("creates groups on demand and reuses them by name", () => {
    const { store } = makeStore();
    const a = store.addSnippet({ title: "A", body: "x", groupName: "Infra" });
    const b = store.addSnippet({ title: "B", body: "y", groupName: "Infra" });
    expect(a.groupId).toBe(b.groupId);
    expect(a.groupName).toBe("Infra");
  });

  it("searches title, keywords, body, and group name", () => {
    const { store } = makeStore();
    store.addSnippet({ title: "Deploy checklist", body: "steps", groupName: "Infra" });
    store.addSnippet({ title: "Review", body: "review this code", keywords: "quality" });
    expect(store.listSnippets("deploy").snippets).toHaveLength(1);
    expect(store.listSnippets("quality").snippets).toHaveLength(1);
    expect(store.listSnippets("infra").snippets).toHaveLength(1);
    expect(store.listSnippets("code").snippets).toHaveLength(1);
    expect(store.listSnippets("nothing").snippets).toHaveLength(0);
  });

  it("hides another project's snippets but always shows unscoped ones", () => {
    const { store } = makeStore();
    store.addSnippet({ title: "Shared", body: "x" });
    store.addSnippet({ title: "Mine", body: "y", projectId: "prj1" });
    store.addSnippet({ title: "Theirs", body: "z", projectId: "prj2" });
    expect(
      store
        .listSnippets("", { projectId: "prj1" })
        .snippets.map((s) => s.title)
        .sort(),
    ).toEqual(["Mine", "Shared"]);
    expect(store.listSnippets("").snippets).toHaveLength(3);
  });

  it("reports the true total when the page is capped", () => {
    const { store } = makeStore();
    for (let i = 0; i < 5; i++) store.addSnippet({ title: `S${i}`, body: "x" });
    const page = store.listSnippets("", { limit: 2 });
    expect(page.snippets).toHaveLength(2);
    expect(page.total).toBe(5);
  });

  it("returns a group in writing order, for queueing as a checklist", () => {
    const nowRef = { value: 0 };
    const { store } = makeStore(nowRef);
    nowRef.value = 3;
    store.addSnippet({ title: "Third", body: "c", groupName: "Ship" });
    nowRef.value = 1;
    store.addSnippet({ title: "First", body: "a", groupName: "Ship" });
    nowRef.value = 2;
    store.addSnippet({ title: "Second", body: "b", groupName: "Ship" });
    expect(store.listGroupSnippets("Ship").map((s) => s.title)).toEqual([
      "First",
      "Second",
      "Third",
    ]);
  });

  it("prunes empty groups after delete and regroup", () => {
    const { db, store } = makeStore();
    const snippet = store.addSnippet({ title: "A", body: "x", groupName: "Solo" });
    store.updateSnippet({ id: snippet.id, groupName: "Other" });
    const groups = db
      .prepare(`SELECT name FROM snippet_groups`)
      .all() as { name: string }[];
    expect(groups.map((g) => g.name)).toEqual(["Other"]);
    store.deleteSnippet(snippet.id);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM snippet_groups`).get()).toEqual({ n: 0 });
  });

  it("bumps use counters", () => {
    const { store } = makeStore();
    const snippet = store.addSnippet({ title: "A", body: "x" });
    store.touchSnippet(snippet.id);
    store.touchSnippet(snippet.id);
    expect(store.getSnippet(snippet.id)?.useCount).toBe(2);
  });
});

describe("remembered fill-in values", () => {
  it("stores the last value per token, case-insensitively", () => {
    const { store } = makeStore();
    store.rememberFillValues({ Branch: "main", env: "  staging  ", blank: "  " });
    expect(store.fillValuesFor(["branch", "env", "blank", "unknown"])).toEqual({
      branch: "main",
      env: "staging",
    });
    store.rememberFillValues({ branch: "release" });
    expect(store.fillValuesFor(["BRANCH"])).toEqual({ BRANCH: "release" });
  });
});

describe("batched and transactional writes", () => {
  it("reads many fill-in values in one batch, keeping each caller's spelling", () => {
    const { store } = makeStore();
    const values: Record<string, string> = {};
    for (let index = 0; index < 50; index += 1) values[`t${index}`] = `v${index}`;
    store.rememberFillValues(values);
    const tokens = [...Object.keys(values), "T7", "missing"];
    const found = store.fillValuesFor(tokens);
    expect(Object.keys(found)).toHaveLength(51);
    expect(found.t49).toBe("v49");
    expect(found.T7).toBe("v7");
    expect(found.missing).toBeUndefined();
    expect(store.fillValuesFor([])).toEqual({});
  });

  it("counts a project's queue without loading it", () => {
    const { store } = makeStore();
    store.addPrompt({ text: "a", scope: "project", projectId: "prj1" });
    store.addPrompt({ text: "b", scope: "project", projectId: "prj1" });
    store.addPrompt({ text: "c", scope: "project", projectId: "prj2" });
    // A thread prompt carries its project but is not on the project's queue.
    store.addPrompt({ text: "d", scope: "thread", threadId: "t1", projectId: "prj1" });
    const used = store.addPrompt({ text: "e", scope: "project", projectId: "prj1" });
    store.claimPrompt(used.id, "inject");
    expect(store.countQueuedByProject("prj1")).toBe(2);
    expect(store.countQueuedByProject("prj2")).toBe(1);
    expect(store.countQueuedByProject("nope")).toBe(0);
  });

  it("rolls a transaction back whole when it throws", () => {
    const { store } = makeStore();
    expect(() =>
      store.transaction(() => {
        store.addPrompt({ text: "a", scope: "global" });
        store.addPrompt({ text: "b", scope: "thread", threadId: null });
      }),
    ).toThrow(/threadId/);
    expect(store.listQueued({ scope: "global" })).toEqual([]);
    expect(store.transaction(() => store.addPrompt({ text: "c", scope: "global" })).text).toBe("c");
  });

  it("keeps group pruning in the same transaction as the snippet write", () => {
    const { db, store } = makeStore();
    const snippet = store.addSnippet({ title: "A", body: "x", groupName: "ship" });
    // A failing prune must undo the delete it follows.
    db.exec(`CREATE TRIGGER no_prune BEFORE DELETE ON snippet_groups BEGIN SELECT RAISE(ABORT, 'prune refused'); END`);
    expect(() => store.deleteSnippet(snippet.id)).toThrow(/prune refused/);
    expect(store.getSnippet(snippet.id)?.groupName).toBe("ship");
    expect(() => store.updateSnippet({ id: snippet.id, groupName: null })).toThrow(/prune refused/);
    expect(store.getSnippet(snippet.id)?.groupName).toBe("ship");
    db.exec(`DROP TRIGGER no_prune`);
    expect(store.deleteSnippet(snippet.id)).toBe(true);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM snippet_groups`).get()).toEqual({ n: 0 });
  });
});

describe("query plans", () => {
  function plan(db: Database.Database, sql: string, ...params: unknown[]): string {
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map((row) => row.detail)
      .join("\n");
  }

  it("reads history, the armed head and dismissed replies from an index", () => {
    const { db, store } = makeStore();
    for (let index = 0; index < 40; index += 1) {
      const prompt = store.addPrompt({ text: `p${index}`, scope: "thread", threadId: "t1", projectId: "prj1", autoSend: true });
      if (index % 2 === 0) store.claimPrompt(prompt.id, "cli");
    }
    const plans = {
      listAllUsed: plan(db, `SELECT * FROM prompts WHERE status = 'used' ORDER BY used_at DESC LIMIT ?`, 30),
      listRecentlyUsed: plan(
        db,
        `SELECT * FROM prompts WHERE status = 'used'
           AND (thread_id IS ? OR (project_id IS NOT NULL AND project_id IS ?) OR scope = 'global')
         ORDER BY used_at DESC LIMIT ?`,
        "t1",
        "prj1",
        10,
      ),
      nextArmed: plan(
        db,
        `SELECT * FROM prompts WHERE thread_id = ? AND scope = 'thread' AND status = 'queued' AND auto_send = 1
         ORDER BY position ASC, created_at ASC LIMIT 1`,
        "t1",
      ),
      dismissedReplies: plan(
        db,
        `SELECT text FROM quick_reply_feedback WHERE project_id = ? AND dismissals > taps
         ORDER BY updated_at DESC LIMIT ?`,
        "",
        20,
      ),
    };
    for (const [name, detail] of Object.entries(plans)) {
      expect(detail, name).not.toMatch(/SCAN prompts|TEMP B-TREE/);
      expect(detail, name).toMatch(/USING (COVERING )?INDEX/);
    }
  });

  it("upgrades a database that already ran the earlier migrations", () => {
    const db = new Database(":memory:");
    const shipped = MIGRATIONS.indexOf(`CREATE INDEX IF NOT EXISTS idx_prompts_used ON prompts (status, used_at)`);
    expect(shipped).toBeGreaterThan(0);
    for (const statement of MIGRATIONS.slice(0, shipped)) db.exec(statement);
    const store = createStore(db as unknown as Db);
    store.addPrompt({ text: "kept", scope: "thread", threadId: "t1" });
    for (const statement of MIGRATIONS.slice(shipped)) db.exec(statement);
    expect(store.listQueued({ scope: "thread", threadId: "t1" }).map((prompt) => prompt.text)).toEqual(["kept"]);
    const indexes = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'prompts'`).all() as { name: string }[]).map((row) => row.name);
    expect(indexes).not.toContain("idx_prompts_scope");
    expect(indexes).toContain("idx_prompts_thread_order");
  });
});

describe("withStatementCache", () => {
  it("prepares each statement once and reuses it", () => {
    const db = new Database(":memory:");
    let prepared = 0;
    const counting: Db = {
      prepare: (sql) => {
        prepared += 1;
        return db.prepare(sql);
      },
      transaction: (fn) => db.transaction(fn),
    };
    const cached = withStatementCache(counting);
    cached.prepare("CREATE TABLE t (n INTEGER)").run();
    for (let n = 0; n < 5; n += 1) cached.prepare("INSERT INTO t (n) VALUES (?)").run(n);
    expect(cached.prepare("SELECT COUNT(*) AS c FROM t").get()).toEqual({ c: 5 });
    expect(cached.prepare("SELECT COUNT(*) AS c FROM t").get()).toEqual({ c: 5 });
    expect(prepared).toBe(3);
  });

  it("runs a transaction through the handle it wraps", () => {
    const db = new Database(":memory:");
    const cached = withStatementCache(db as unknown as Db);
    cached.prepare("CREATE TABLE t (n INTEGER)").run();
    const insertTwo = cached.transaction(() => {
      cached.prepare("INSERT INTO t (n) VALUES (?)").run(1);
      cached.prepare("INSERT INTO t (n) VALUES (?)").run(2);
    });
    insertTwo();
    expect(cached.prepare("SELECT SUM(n) AS s FROM t").get()).toEqual({ s: 3 });
  });
});
