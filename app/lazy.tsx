// The surfaces opened on demand, each loaded from its own chunk: the queue
// and snippet view (the composer popovers and the side-panel tab) and the
// manager page. Startup carries only what mounts with every composer, and bb
// fetches these chunks once startup settles, so a surface opened later still
// renders in its first frame.
import { Suspense, type ComponentProps } from "react";
import { experimental_lazy } from "@get-bb/plugin-sdk/app";
import type { QueueView as QueueViewComponent } from "./queue-view";
import { Skeleton } from "@/components/ui/skeleton";

export const ManagerPanel = experimental_lazy(() =>
  import("./manager").then((module) => ({ default: module.ManagerPanel })),
);

export const QueuePanel = experimental_lazy(() =>
  import("./queue-panel").then((module) => ({ default: module.QueuePanel })),
);

const LazyQueueView = experimental_lazy(() =>
  import("./queue-view").then((module) => ({ default: module.QueueView })),
);

/**
 * The queue view inside a popover. A popover is this plugin's own tree, not a
 * slot bb reveals, so it holds its own boundary for the rare open that beats
 * the chunk.
 */
export function QueueView(props: ComponentProps<typeof QueueViewComponent>) {
  return (
    <Suspense
      fallback={
        <div className="flex flex-col gap-2 p-3" aria-busy="true">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      }
    >
      <LazyQueueView {...props} />
    </Suspense>
  );
}
