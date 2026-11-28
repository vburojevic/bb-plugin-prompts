// Types, formatting, and the realtime/fetch plumbing every surface shares.
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  experimental_usePluginId,
  useBbContext,
  useComposer,
  useRealtime,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../lib/contract";
import {
  EMPTY_QUEUE,
  type LoadState,
  type QueueData,
  type QueueScope,
  type Signal,
  type SnippetDto,
} from "./format";

// One import for consumers: the pure half re-exported through the hook half.
export * from "./format";
export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

// ---------------------------------------------------------------------------
// Direct rpc
// ---------------------------------------------------------------------------

/**
 * The id bb installed this plugin under. "prompts" from the marketplace, but a
 * copy installed under another name gets its own id, and its rpc route with
 * it. Learned from the composer pills, which render before any plus-menu row
 * can run.
 */
let directRpcPluginId = "prompts";

/** Keep `callRpcDirect` pointed at this install's rpc route. */
export function useDirectRpcPluginId(): void {
  const pluginId = experimental_usePluginId();
  if (pluginId) directRpcPluginId = pluginId;
}

/**
 * Rpc for host-rendered callbacks (the composer's plus-menu rows) that cannot
 * use the useRpc hook — they are not React components. Same wire as the hook:
 * the local-auth plugin rpc route. A proxy error page or a dropped connection
 * rejects with a plain message instead of a JSON parse error.
 */
export async function callRpcDirect(
  method: string,
  input: unknown,
): Promise<unknown> {
  const response = await fetch(
    `/api/v1/plugins/${encodeURIComponent(directRpcPluginId)}/rpc/${encodeURIComponent(method)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  type Envelope =
    | { ok: true; result: unknown }
    | { ok: false; error?: { message?: string } };
  const envelope = (await response.json().catch(() => null)) as Envelope | null;
  if (envelope === null || typeof envelope !== "object")
    throw new Error(
      response.ok
        ? "Prompts rpc returned an unreadable answer"
        : `Prompts rpc failed (HTTP ${response.status})`,
    );
  if (!envelope.ok)
    throw new Error(
      envelope.error?.message ??
        (response.ok ? "Prompts rpc failed" : `Prompts rpc failed (HTTP ${response.status})`),
    );
  return envelope.result;
}

// ---------------------------------------------------------------------------
// Composer / route scope
// ---------------------------------------------------------------------------

/** Thread the composer's messages land in, or null on the new-thread screen. */
export function useComposerThreadId(): string | null {
  const composer = useComposer();
  return composerThreadIdFromScope(composer.scope);
}

export function composerThreadIdFromScope(scope: {
  kind: string;
  threadId?: string;
}): string | null {
  if (scope.kind === "thread" || scope.kind === "queued-message")
    return scope.threadId ?? null;
  return null;
}

export function composerProjectIdFromScope(scope: {
  kind: string;
  projectId?: string | null;
}): string | null {
  return scope.projectId ?? null;
}

/**
 * The project a composer surface belongs to. The composer scope knows it for
 * the new-thread composer; inside a thread the route does.
 */
export function useComposerProjectId(): string | null {
  const composer = useComposer();
  const context = useBbContext();
  return composerProjectIdFromScope(composer.scope) ?? context.projectId ?? null;
}

// ---------------------------------------------------------------------------
// Realtime
// ---------------------------------------------------------------------------

/**
 * Subscribe to this plugin's signals, filtered by topic and by whose state
 * changed, and coalesced — a busy machine emits idle/active transitions in
 * bursts, and every one of them used to cost a full refetch in every mounted
 * surface.
 */
export function usePromptSignal(
  topics: Signal["topic"][],
  scope: QueueScope | null,
  handler: (signal: Signal) => void,
  options: { debounceMs?: number } = {},
): void {
  const debounceMs = options.debounceMs ?? 120;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const topicKey = topics.join(",");
  const pending = useRef<Signal | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  useRealtime("prompts", (payload) => {
    const signal = payload as Signal;
    if (!topicKey.split(",").includes(signal.topic)) return;
    if (scope !== null && signal.threadId !== null && signal.projectId !== null) {
      // A signal naming both an owner and a project is only interesting to a
      // surface watching one of them.
      const mine =
        signal.threadId === scope.threadId || signal.projectId === scope.projectId;
      if (!mine) return;
    } else if (scope !== null && signal.threadId !== null) {
      if (signal.threadId !== scope.threadId) return;
    }
    pending.current = signal;
    if (timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      const latest = pending.current;
      pending.current = null;
      if (latest) handlerRef.current(latest);
    }, debounceMs);
  });
}

/**
 * Call `onReconnect` when the realtime socket comes back after a drop.
 * Realtime events are not replayed, so whatever changed while it was down
 * arrives only through a refetch.
 */
export function useRealtimeReconnect(
  onReconnect: () => void,
  enabled = true,
): void {
  const sdk = useSdk();
  const onReconnectRef = useRef(onReconnect);
  onReconnectRef.current = onReconnect;
  useEffect(() => {
    if (!enabled) return;
    return sdk.subscribe({
      event: "realtime:connection",
      callback: (event) => {
        if (event.state === "connected" && event.reconnected)
          onReconnectRef.current();
      },
    });
  }, [sdk, enabled]);
}

/**
 * Call `onChange` whenever bb's own message queue for `threadId` changes: a
 * message queued from the composer, edited or deleted in bb's queue card, or
 * delivered at a turn boundary. bb announces each of those as a
 * `queue-changed` thread change, so nothing here polls. Realtime events are
 * not replayed, so a reconnect counts as a change too.
 */
export function useNativeQueueChanges(
  threadId: string | null,
  onChange: () => void,
  enabled = true,
): void {
  const sdk = useSdk();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!enabled || threadId === null) return;
    // A delivery is several writes in a row (dispatch, then the turn's own
    // queue bookkeeping); one refetch covers the burst.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: (event) => {
        if (!event.changes.includes("queue-changed")) return;
        if (timer !== null) return;
        timer = setTimeout(() => {
          timer = null;
          onChangeRef.current();
        }, 120);
      },
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [sdk, threadId, enabled]);

  // The reconnect that matters is the one of the socket carrying these
  // events, not the app's own: refetch when it is back.
  useRealtimeReconnect(() => onChangeRef.current(), enabled && threadId !== null);
}

// ---------------------------------------------------------------------------
// Data hooks
// ---------------------------------------------------------------------------

// One queue read per scope, shared by every surface showing it. A thread's
// composer mounts the pill, the armed banner and (when open) the popover, and
// each used to fetch and refetch the same `listPrompts` on its own: three
// round trips per change for one answer.

interface QueueSnapshot {
  data: QueueData;
  state: LoadState;
}

interface QueueEntry {
  snapshot: QueueSnapshot;
  listeners: Set<() => void>;
  /** Mounted, enabled readers in mount order; the first handles signals. */
  readers: string[];
  /** Kept current by a mounted reader since the last read. */
  live: boolean;
  inflight: boolean;
  /** A refresh asked for while a read was running: read again after it. */
  again: boolean;
  rpc: Rpc | null;
}

const queueEntries = new Map<string, QueueEntry>();

function queueKey(scope: QueueScope): string {
  return `${scope.threadId ?? ""}|${scope.projectId ?? ""}`;
}

function queueEntry(key: string): QueueEntry {
  let entry = queueEntries.get(key);
  if (entry === undefined) {
    entry = {
      snapshot: { data: EMPTY_QUEUE, state: "loading" },
      listeners: new Set(),
      readers: [],
      live: false,
      inflight: false,
      again: false,
      rpc: null,
    };
    queueEntries.set(key, entry);
  }
  return entry;
}

function publishQueue(entry: QueueEntry, snapshot: QueueSnapshot): void {
  entry.snapshot = snapshot;
  for (const listener of entry.listeners) listener();
}

function readQueue(entry: QueueEntry, scope: QueueScope): void {
  const rpc = entry.rpc;
  if (rpc === null) return;
  if (entry.inflight) {
    entry.again = true;
    return;
  }
  entry.inflight = true;
  void rpc
    .call("listPrompts", { threadId: scope.threadId, projectId: scope.projectId })
    .then(
      (data) => publishQueue(entry, { data, state: "ready" }),
      () => publishQueue(entry, { data: entry.snapshot.data, state: "error" }),
    )
    .finally(() => {
      entry.inflight = false;
      if (entry.again) {
        entry.again = false;
        readQueue(entry, scope);
      }
    });
}

/** Forget every shared queue read. Tests only: each test starts cold. */
export function resetQueueStore(): void {
  queueEntries.clear();
}

/**
 * The queue for one surface. Exposes a real load state: a failed fetch used to
 * render as "No queued prompts", which is the one message guaranteed to make
 * someone retype a prompt they had already saved.
 *
 * Every surface on the same scope shares one read: mounting a second one
 * reuses the first one's answer, and one realtime signal costs one refetch,
 * however many are mounted. `enabled: false` keeps the last answer on screen
 * and stops reading (a hidden side panel, a composer with no thread).
 */
export function useQueue(scope: QueueScope, enabled = true) {
  const rpc = useRpc<typeof rpcContract>();
  const { threadId, projectId } = scope;
  const key = queueKey(scope);
  const readerId = useId();

  const subscribe = useCallback(
    (listener: () => void) => {
      const current = queueEntry(key);
      current.listeners.add(listener);
      return () => {
        current.listeners.delete(listener);
      };
    },
    [key],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    () => queueEntry(key).snapshot,
    () => queueEntry(key).snapshot,
  );

  // Join as a reader. The first reader of a scope nobody was watching reads
  // it; later ones reuse that answer, which signals keep current.
  useEffect(() => {
    if (!enabled) return;
    const current = queueEntry(key);
    current.rpc = rpc;
    current.readers.push(readerId);
    // A failed last read is not an answer worth reusing: read again.
    if (!current.live || current.snapshot.state === "error") {
      current.live = true;
      readQueue(current, { threadId, projectId });
    }
    return () => {
      current.readers = current.readers.filter((id) => id !== readerId);
      if (current.readers.length === 0) current.live = false;
    };
  }, [key, enabled, rpc, readerId, threadId, projectId]);

  /** Read again now; after the read in flight when one is running. */
  const refresh = useCallback(() => {
    if (!enabled) return;
    const current = queueEntry(key);
    current.rpc = rpc;
    readQueue(current, { threadId, projectId });
  }, [key, enabled, rpc, threadId, projectId]);

  const leaderRefresh = useCallback(() => {
    if (queueEntry(key).readers[0] === readerId) refresh();
  }, [key, readerId, refresh]);
  usePromptSignal(["queue"], { threadId, projectId }, leaderRefresh);
  useRealtimeReconnect(leaderRefresh, enabled);

  return { data: snapshot.data, state: snapshot.state, refresh, rpc };
}

export function useSnippets(
  rpc: Rpc,
  query: string,
  projectId: string | null,
  enabled = true,
) {
  const [snippets, setSnippets] = useState<SnippetDto[]>([]);
  const [total, setTotal] = useState(0);
  const [state, setState] = useState<LoadState>(enabled ? "loading" : "ready");

  const refresh = useCallback(() => {
    if (!enabled) return;
    void rpc
      .call("listSnippets", { query, projectId })
      .then((result) => {
        setSnippets(result.snippets);
        setTotal(result.total);
        setState("ready");
      })
      .catch(() => setState("error"));
  }, [rpc, query, projectId, enabled]);

  useEffect(refresh, [refresh]);
  usePromptSignal(["snippets"], null, refresh);
  useRealtimeReconnect(refresh, enabled);

  return { snippets, total, state, refresh };
}

/** Groups present in a snippet list, for the filter chips. */
export function useSnippetGroups(snippets: SnippetDto[]): string[] {
  return useMemo(
    () =>
      [
        ...new Set(
          snippets
            .map((snippet) => snippet.groupName)
            .filter((name): name is string => name !== null),
        ),
      ].sort(),
    [snippets],
  );
}
