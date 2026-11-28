// Snippet-suggestion mining: the cache in front of it, and the single
// background pass that refreshes it.
//
// Mining is slow — not because clustering is, but because the history behind
// it is hundreds of SDK round-trips. RPC handlers run on the server's shared
// event loop, so none of them may ever await it: reads answer from cache and
// kick at most one background mine, which announces itself over realtime.

import { learnQuickReplies, type LearnedReply } from "./quick-replies";
import {
  filterSuggestions,
  suggestSnippets,
  type HistoryPrompt,
  type Suggestion,
} from "./suggest";

export const SUGGESTION_CACHE_KEY = "suggestions:v2";
/** Proposals kept in the cache so filters can be re-applied without a recompute. */
export const SUGGESTION_CACHE_SIZE = 40;
/** How long a mined proposal list stays fresh. A full mine is minutes of I/O. */
export const SUGGESTION_TTL_MS = 6 * 3_600_000;

export interface SuggestionCache {
  computedAt: number;
  analyzed: number;
  considered: number;
  dropped: number;
  suggestions: Suggestion[];
  /**
   * The short prompts typed most, for the quick-reply chips. Learned in the
   * same pass because the history read is the expensive part. Missing in a
   * cache written before quick replies existed.
   */
  quickReplies?: LearnedReply[];
}

export interface QuickReplyRead {
  learned: LearnedReply[];
}

export interface LoadHistoryOptions {
  /** The user asked for a rescan: read every source again, cached or not. */
  refresh: boolean;
}

export interface MinerDeps {
  loadHistory(options: LoadHistoryOptions): Promise<HistoryPrompt[]>;
  /** Bodies of snippets that already exist — read fresh on every filter pass. */
  existingBodies(): string[];
  dismissedKeys(): string[];
  dismissedCount(): number;
  kvGet(key: string): Promise<SuggestionCache | undefined>;
  kvSet(key: string, value: SuggestionCache): Promise<void>;
  log: { info(message: string): void; warn(message: string): void };
  /** Announce a finished mine so open panels pick it up. */
  onMined(): void;
  isDisposed(): boolean;
  /** Settings gate: false means never scan history at all. */
  isEnabled(): boolean;
  now?: () => number;
}

export interface SuggestionRead {
  suggestions: Suggestion[];
  analyzed: number;
  considered: number;
  dropped: number;
  computedAt: number;
  dismissedCount: number;
  computing: boolean;
  enabled: boolean;
  lastError: string | null;
}

export function createMiner(deps: MinerDeps) {
  const now = deps.now ?? Date.now;
  let cached: SuggestionCache | null = null;
  let mining: Promise<void> | null = null;
  let lastError: string | null = null;

  async function readCache(): Promise<SuggestionCache | null> {
    if (cached) return cached;
    try {
      cached = (await deps.kvGet(SUGGESTION_CACHE_KEY)) ?? null;
    } catch {
      // An unreadable cache just means "mine again" — never a failed panel load.
    }
    return cached;
  }

  /**
   * Kick a mine unless one is already running. Never throws, never awaits.
   * `refresh` passes through to `loadHistory` so a rescan the user asked for
   * reads every source again instead of reusing cached history.
   */
  function start(refresh = false): Promise<void> {
    if (mining) return mining;
    if (deps.isDisposed() || !deps.isEnabled()) return Promise.resolve();
    const run = (async () => {
      const startedAt = now();
      const history = await deps.loadHistory({ refresh });
      if (deps.isDisposed()) return;
      const result = await suggestSnippets({
        history,
        limit: SUGGESTION_CACHE_SIZE,
      });
      if (deps.isDisposed()) return;
      const fresh: SuggestionCache = {
        computedAt: now(),
        analyzed: result.analyzed,
        considered: result.considered,
        dropped: result.dropped,
        // kv rows cap at 256KB; the variants are only ever shown as a count and
        // a preview, so they are the cheap thing to trim.
        suggestions: result.suggestions.map((suggestion) => ({
          ...suggestion,
          variants: suggestion.variants
            .slice(0, 3)
            .map((variant) => variant.slice(0, 300)),
        })),
        quickReplies: learnQuickReplies(history),
      };
      // The in-memory copy is authoritative for this process: if the kv write
      // fails, a stale-forever cache would re-mine on every single read.
      cached = fresh;
      lastError = null;
      try {
        await deps.kvSet(SUGGESTION_CACHE_KEY, fresh);
      } catch (error) {
        if (!deps.isDisposed())
          deps.log.warn(`suggestion cache write failed: ${message(error)}`);
      }
      if (deps.isDisposed()) return;
      deps.log.info(
        `mined ${fresh.suggestions.length} snippet suggestions from ` +
          `${result.considered} of ${result.analyzed} prompts` +
          `${result.dropped > 0 ? ` (${result.dropped} older candidates skipped)` : ""}` +
          ` in ${Math.round((now() - startedAt) / 100) / 10}s`,
      );
      deps.onMined();
    })()
      .catch((error) => {
        lastError = message(error);
        if (!deps.isDisposed())
          deps.log.warn(`snippet mining failed: ${lastError}`);
      })
      .finally(() => {
        if (mining === run) mining = null;
      });
    mining = run;
    return run;
  }

  /**
   * The cached proposals plus the filters (already saved, already dismissed),
   * re-applied on every read so the list reacts instantly to what the user
   * does with it. A stale or missing cache triggers a background mine; the
   * caller gets whatever exists right now.
   */
  async function read(refresh: boolean): Promise<SuggestionRead> {
    const enabled = deps.isEnabled();
    const cache = enabled ? await readCache() : null;
    const stale =
      cache === null || now() - cache.computedAt >= SUGGESTION_TTL_MS;
    if (enabled && (refresh || stale)) void start(refresh);
    return {
      suggestions: filterSuggestions(cache?.suggestions ?? [], {
        existingBodies: deps.existingBodies(),
        dismissedKeys: deps.dismissedKeys(),
      }),
      analyzed: cache?.analyzed ?? 0,
      considered: cache?.considered ?? 0,
      dropped: cache?.dropped ?? 0,
      computedAt: cache?.computedAt ?? 0,
      dismissedCount: deps.dismissedCount(),
      computing: mining !== null,
      enabled,
      lastError,
    };
  }

  /**
   * The learned quick replies. Like `read`, never waits on a mine: a stale,
   * missing, or pre-quick-reply cache kicks one in the background.
   */
  async function readQuickReplies(): Promise<QuickReplyRead> {
    const enabled = deps.isEnabled();
    const cache = enabled ? await readCache() : null;
    const stale =
      cache === null ||
      cache.quickReplies === undefined ||
      now() - cache.computedAt >= SUGGESTION_TTL_MS;
    if (enabled && stale) void start();
    return { learned: cache?.quickReplies ?? [] };
  }

  return {
    read,
    readQuickReplies,
    start,
    /** The in-flight mine, for callers that want to wait briefly on it. */
    inFlight: () => mining,
  };
}

/** A thread as the history scan lists it. */
export interface HistoryThread {
  id: string;
  /** Set once the thread is archived; null or missing while it is live. */
  archivedAt?: number | null;
}

/**
 * Prompt history already read from archived threads. An archived thread takes
 * no new prompts, so its history only needs one read; without this cache every
 * scan repeated hundreds of SDK round-trips for history that cannot change.
 *
 * An entry is keyed by the thread and its `archivedAt`: a thread unarchived
 * and archived again has a new timestamp and is read again. Only successful
 * reads are stored, and threads that fall out of the scan are dropped, so the
 * cache never holds more than one scan's worth of threads.
 */
export function createArchivedHistoryCache() {
  const entries = new Map<string, { archivedAt: number; prompts: HistoryPrompt[] }>();

  return {
    /** The cached history for an archived thread, or null to read it. */
    get(thread: HistoryThread): HistoryPrompt[] | null {
      const entry = entries.get(thread.id);
      if (!entry || thread.archivedAt == null || entry.archivedAt !== thread.archivedAt)
        return null;
      return entry.prompts;
    },
    /** Remember a successful read. Live threads are never stored. */
    set(thread: HistoryThread, prompts: HistoryPrompt[]): void {
      if (thread.archivedAt == null) {
        entries.delete(thread.id);
        return;
      }
      entries.set(thread.id, { archivedAt: thread.archivedAt, prompts });
    },
    /** Drop every thread that is not in this scan. */
    retain(threadIds: Iterable<string>): void {
      const keep = new Set(threadIds);
      for (const id of entries.keys()) if (!keep.has(id)) entries.delete(id);
    },
    clear(): void {
      entries.clear();
    },
    get size(): number {
      return entries.size;
    },
  };
}

export type ArchivedHistoryCache = ReturnType<typeof createArchivedHistoryCache>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type Miner = ReturnType<typeof createMiner>;
