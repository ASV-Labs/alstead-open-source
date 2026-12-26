import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/AppSymbol";
import { ListFilterMenu } from "../workspace/ListFilterMenu";
import type { HomeHeaderProps } from "./HomeHeader.types";
import {
  NEEDS_ATTENTION_FILTER_SUBTITLE,
  NEEDS_ATTENTION_FILTER_TITLE,
} from "./home-list-filter-menu";

export function ThreadListFilters(
  props: Pick<
    HomeHeaderProps,
    | "environments"
    | "projects"
    | "selectedEnvironmentId"
    | "selectedProjectKey"
    | "needsAttentionOnly"
    | "onEnvironmentChange"
    | "onProjectChange"
    | "onNeedsAttentionChange"
  >,
) {
  const selectedEnvironment = props.environments.find(
    (environment) => environment.environmentId === props.selectedEnvironmentId,
  );
  const selectedProject = props.projects.find(
    (project) => project.key === props.selectedProjectKey,
  );
  return (
    <View className="flex-row items-center gap-1.5 px-4 pb-2.5 pt-0.5">
      <ListFilterMenu
        icon
        compact
        label={props.needsAttentionOnly ? NEEDS_ATTENTION_FILTER_TITLE : "All"}
        accessibilityLabel="Filter threads by attention"
        active={props.needsAttentionOnly}
        actions={[
          {
            id: "all",
            title: "All threads",
            state: props.needsAttentionOnly ? "off" : "on",
          },
          {
            id: "needsAttention",
            title: NEEDS_ATTENTION_FILTER_TITLE,
            subtitle: NEEDS_ATTENTION_FILTER_SUBTITLE,
            state: props.needsAttentionOnly ? "on" : "off",
          },
        ]}
        onSelect={(id) => props.onNeedsAttentionChange(id === "needsAttention")}
      />
      <ListFilterMenu
        compact
        label={selectedEnvironment?.label ?? "Systems"}
        accessibilityLabel="Filter threads by computer"
        active={selectedEnvironment !== undefined}
        actions={[
          {
            id: "all",
            title: "All computers",
            state: props.selectedEnvironmentId === null ? "on" : "off",
          },
          ...props.environments.map((environment) => ({
            id: JSON.stringify(environment.environmentId),
            title: environment.label,
            state:
              environment.environmentId === props.selectedEnvironmentId
                ? ("on" as const)
                : ("off" as const),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") props.onEnvironmentChange(null);
          else {
            const environment = props.environments.find(
              (candidate) => JSON.stringify(candidate.environmentId) === id,
            );
            if (environment) {
              props.onEnvironmentChange(environment.environmentId);
              props.onProjectChange(null);
            }
          }
        }}
      />
      <ListFilterMenu
        compact
        label={selectedProject?.label ?? "Projects"}
        accessibilityLabel="Filter threads by project"
        active={selectedProject !== undefined}
        actions={[
          {
            id: "all",
            title: "All projects",
            state: props.selectedProjectKey === null ? "on" : "off",
          },
          ...props.projects.map((project) => ({
            id: JSON.stringify(project.key),
            title: project.label,
            state: project.key === props.selectedProjectKey ? ("on" as const) : ("off" as const),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") props.onProjectChange(null);
          else {
            const project = props.projects.find(
              (candidate) => JSON.stringify(candidate.key) === id,
            );
            if (project) props.onProjectChange(project.key);
          }
        }}
      />
      {props.selectedEnvironmentId !== null ||
      props.selectedProjectKey !== null ||
      props.needsAttentionOnly ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reset thread filters"
          className="h-8 w-8 shrink-0 items-center justify-center"
          onPress={() => {
            props.onEnvironmentChange(null);
            props.onProjectChange(null);
            props.onNeedsAttentionChange(false);
          }}
        >
          <SymbolView name="xmark.circle.fill" size={18} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
    </View>
  );
}
