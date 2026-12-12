import type { EnvironmentId } from "@t3tools/contracts";

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface HomeListFilterMenuProject {
  readonly key: string;
  readonly label: string;
}

type HomeListFilterMenuAction = {
  readonly type: "action";
  readonly title: string;
  readonly subtitle?: string;
  readonly state?: "on" | "off";
  readonly onPress: () => void;
};

type HomeListFilterMenuSubmenu = {
  readonly type: "submenu";
  readonly title: string;
  readonly items: HomeListFilterMenuAction[];
};

export interface HomeListFilterMenu {
  readonly title: string;
  readonly items: Array<HomeListFilterMenuAction | HomeListFilterMenuSubmenu>;
}

export const NEEDS_ATTENTION_FILTER_TITLE = "Needs attention";
export const NEEDS_ATTENTION_FILTER_SUBTITLE = "Approvals, questions, and failures";

export function buildHomeListFilterMenu(props: {
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly needsAttentionOnly: boolean;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectChange: (projectKey: string | null) => void;
  readonly onNeedsAttentionChange: (needsAttentionOnly: boolean) => void;
}): HomeListFilterMenu {
  // First, because "which agents need me?" is the question phones open for.
  // A checked toggle, so choosing it again is the way back to every thread.
  const items: Array<HomeListFilterMenuAction | HomeListFilterMenuSubmenu> = [
    {
      type: "action",
      title: NEEDS_ATTENTION_FILTER_TITLE,
      subtitle: NEEDS_ATTENTION_FILTER_SUBTITLE,
      state: props.needsAttentionOnly ? "on" : "off",
      onPress: () => props.onNeedsAttentionChange(!props.needsAttentionOnly),
    },
  ];

  items.push({
    type: "submenu",
    title: "Computer",
    items: [
      {
        type: "action",
        title: "All computers",
        subtitle: "Show threads from every computer",
        state: props.selectedEnvironmentId === null ? "on" : "off",
        onPress: () => props.onEnvironmentChange(null),
      },
      ...props.environments.map((environment) => ({
        type: "action" as const,
        title: environment.label,
        state:
          props.selectedEnvironmentId === environment.environmentId
            ? ("on" as const)
            : ("off" as const),
        onPress: () => props.onEnvironmentChange(environment.environmentId),
      })),
    ],
  });

  if (props.projects.length > 0) {
    items.push({
      type: "submenu",
      title: "Project",
      items: [
        {
          type: "action",
          title: "All projects",
          subtitle: "Show threads from every project",
          state: props.selectedProjectKey === null ? "on" : "off",
          onPress: () => props.onProjectChange(null),
        },
        ...props.projects.map((project) => ({
          type: "action" as const,
          title: project.label,
          state: props.selectedProjectKey === project.key ? ("on" as const) : ("off" as const),
          onPress: () => props.onProjectChange(project.key),
        })),
      ],
    });
  }

  return {
    title: "Thread list options",
    items,
  };
}
