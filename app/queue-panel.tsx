// The side-panel tab: the queue view, minus the composer it would insert into.
import { experimental_useTabVisible, useBbContext } from "@get-bb/plugin-sdk/app";
import { QueueView } from "./queue-view";

/**
 * bb keeps the tab mounted while the panel is closed or another tab shows, so
 * it stops reading then, and catches up when it is shown again. Staying
 * mounted keeps a half-written prompt and the chosen tab.
 */
export function QueuePanel({ threadId }: { threadId: string }) {
  const { projectId } = useBbContext();
  const visible = experimental_useTabVisible();
  return (
    <QueueView
      threadId={threadId}
      projectId={projectId}
      onInsertText={null}
      listClassName="max-h-none"
      active={visible}
    />
  );
}
