// The real plugin backend behind a frontend test: server.ts runs in the SDK's
// fake host, and every rpc method the UI calls goes through it with the
// host's own validation. Test-only; nothing in the app imports this.
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { rpcContract } from "../lib/contract";

export async function createBackend() {
  const sends: { threadId: string; text: string }[] = [];
  const threads = new Map(
    [
      makeThreadResponse({ id: "thr_demo", projectId: "proj_demo", title: "Tidy the importer" }),
      makeThreadResponse({ id: "thr_other", projectId: "proj_demo", title: "Write the changelog" }),
    ].map((thread) => [thread.id, thread]),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "prompts",
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error(`No thread ${threadId}`);
          return thread;
        },
        list: async () => [...threads.values()],
        send: async ({ threadId, input }) => {
          sends.push({ threadId, text: input.map((part) => ("text" in part ? part.text : "")).join("\n") });
          return { id: "msg" };
        },
        queuedMessages: { list: async () => [] },
      },
      projects: { list: async () => [{ id: "proj_demo", name: "Demo Storefront" }] },
    },
  });
  await plugin(bb);
  const call = (method: string, input?: unknown) => harness.behavior.callRpc(method, input ?? null);
  const rpc = Object.fromEntries(
    Object.keys(rpcContract).map((method) => [method, (input: unknown) => call(method, input)]),
  );
  /** The frontend `bb.sdk` fakes these views reach: bb's own change feed. */
  const appSdk = { subscribe: () => () => {} } as never;
  return { harness, rpc, call, sends, appSdk };
}
