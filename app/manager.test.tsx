// @vitest-environment jsdom
// ManagerPanel against the real backend: the overview groups every queue, the
// write box lands in the global queue, and the library queues a whole group.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { ManagerPanel } from "./manager";
import { createBackend } from "./backend.test-support";

// Every phrase here is invented demo text.
const THREAD = "thr_demo";
const PROJECT = "proj_demo";

type Backend = Awaited<ReturnType<typeof createBackend>>;

function render(backend: Backend, subPath?: string) {
  return renderSlot(
    { component: ManagerPanel },
    { subPath },
    { rpc: backend.rpc, sdk: backend.appSdk, context: { projectId: null, threadId: null } },
  );
}

async function globalQueue(backend: Backend) {
  const listed = (await backend.call("listPrompts", { threadId: null, projectId: null })) as {
    globalPrompts: { text: string }[];
  };
  return listed.globalPrompts.map((prompt) => prompt.text);
}

afterEach(() => cleanup());

describe("ManagerPanel", () => {
  it("shows every queue, grouped by project and thread", async () => {
    const backend = await createBackend();
    await backend.call("addPrompt", { text: "tag the release", scope: "project", threadId: null, projectId: PROJECT, autoSend: false });
    await backend.call("addPrompt", { text: "rerun the importer", scope: "thread", threadId: THREAD, projectId: PROJECT, autoSend: true });
    await backend.call("addPrompt", { text: "water the plants", scope: "global", threadId: null, projectId: null, autoSend: false });
    const slot = render(backend);
    await screen.findByText("tag the release");
    expect(screen.getByText("Demo Storefront")).toBeTruthy();
    expect(screen.getByText("Tidy the importer")).toBeTruthy();
    expect(screen.getByText("rerun the importer")).toBeTruthy();
    expect(screen.getByText("water the plants")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Tidy the importer" }));
    expect(slot.inspection.navigateCalls).toContainEqual(expect.objectContaining({ method: "toThread", threadId: THREAD }));
  });

  it("greets an empty workspace instead of showing empty lists", async () => {
    const backend = await createBackend();
    render(backend);
    await screen.findByText("Nothing queued yet");
    expect(screen.getByRole("button", { name: /New snippet/ })).toBeTruthy();
  });

  it("queues a written prompt globally", async () => {
    const backend = await createBackend();
    await backend.call("addSnippet", { title: "Lint", body: "run the linter" });
    render(backend);
    const box = await screen.findByPlaceholderText("Write a prompt for later — it lands in the global queue…");
    fireEvent.change(box, { target: { value: "check the nightly export" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    await screen.findByText("check the nightly export");
    expect(await globalQueue(backend)).toEqual(["check the nightly export"]);
  });

  it("filters the library by group and queues the group in writing order", async () => {
    const backend = await createBackend();
    await backend.call("addSnippet", { title: "Lint", body: "run the linter", groupName: "ship" });
    await backend.call("addSnippet", { title: "Push", body: "commit and push", groupName: "ship" });
    await backend.call("addSnippet", { title: "Standup", body: "draft my standup notes", groupName: "daily" });
    render(backend, "snippets");
    await screen.findByText("Standup");
    fireEvent.click(screen.getByRole("button", { name: "ship" }));
    await waitFor(() => expect(screen.queryByText("Standup")).toBeNull());
    expect(screen.getByText("Lint")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Queue this group/ }));
    await waitFor(async () => expect(await globalQueue(backend)).toEqual(["run the linter", "commit and push"]));
  });

  it("searches the library by body text", async () => {
    const backend = await createBackend();
    await backend.call("addSnippet", { title: "Review", body: "review the diff for missing tests" });
    await backend.call("addSnippet", { title: "Deploy", body: "deploy {{service}} to staging" });
    render(backend, "snippets");
    await screen.findByText("Review");
    fireEvent.change(screen.getByPlaceholderText("Search snippets by title, body, or keyword…"), {
      target: { value: "staging" },
    });
    await waitFor(() => expect(screen.queryByText("Review")).toBeNull());
    expect(screen.getByText("Deploy")).toBeTruthy();
  });
});
