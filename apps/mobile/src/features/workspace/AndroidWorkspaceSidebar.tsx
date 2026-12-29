import type { ReactNode } from "react";

export function AndroidWorkspaceSidebar(props: {
  readonly children: ReactNode;
  readonly embeddedWorkspaceTabs?: boolean;
  readonly onRequestVisibility: () => void;
  readonly selectedPullRequestKey: string | null;
  readonly selectedThreadKey: string | null;
}) {
  return props.children;
}
