import type { EnvironmentId, ProjectId } from "@alstead/contracts";
import * as Haptics from "expo-haptics";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";

export interface BoardSystemChoice {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly activeAgentCount: number;
  readonly openCardCount: number;
  readonly waitingCount: number;
}

export interface BoardProjectChoice {
  readonly id: ProjectId;
  readonly title: string;
}

/**
 * Cascading System -> Project dropdown selectors for the Board.
 * Replaces horizontal chip strips so systems and large project lists
 * always open in clean vertical scrollable dropdown menus.
 */
export function BoardFilterDropdowns(props: {
  readonly systems: ReadonlyArray<BoardSystemChoice>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly activeEnvironmentLabel: string;
  readonly projects: ReadonlyArray<BoardProjectChoice>;
  readonly selectedProjectId: ProjectId | null;
  readonly compact?: boolean;
  readonly onSelectSystem: (environmentId: EnvironmentId) => void;
  readonly onSelectProject: (projectId: ProjectId | null) => void;
}) {
  const [openMenu, setOpenMenu] = useState<"system" | "project" | null>(null);

  const selectedSystem = props.systems.find(
    (entry) => entry.environmentId === props.selectedEnvironmentId,
  );
  const selectedProject = props.projects.find((project) => project.id === props.selectedProjectId);

  const systemLabel = selectedSystem?.environmentLabel ?? props.activeEnvironmentLabel;
  const projectLabel = selectedProject
    ? selectedProject.title
    : props.projects.length > 0
      ? `All projects (${props.projects.length})`
      : "No projects";

  return (
    <View className="gap-2">
      <View className={cn("gap-2", props.compact ? "flex-col" : "flex-row")}>
        {/* System dropdown trigger */}
        <View className={props.compact ? "w-full" : "flex-1"}>
          <Text className="mb-1 text-2xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            System
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`System: ${systemLabel}`}
            accessibilityState={{ expanded: openMenu === "system" }}
            onPress={() => {
              void Haptics.selectionAsync();
              setOpenMenu((current) => (current === "system" ? null : "system"));
            }}
            className={cn(
              "min-h-11 flex-row items-center justify-between gap-2 rounded-xl border px-3 py-2 active:opacity-80",
              openMenu === "system" ? "border-primary bg-subtle" : "border-border bg-card",
            )}
          >
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <SymbolView name="desktopcomputer" size={14} tintColorClassName="accent-foreground" />
              <Text className="flex-1 text-xs font-t3-bold text-foreground" numberOfLines={1}>
                {systemLabel}
              </Text>
              {selectedSystem && selectedSystem.activeAgentCount > 0 ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text className="text-2xs font-t3-medium text-foreground-muted">
                    {selectedSystem.activeAgentCount}
                  </Text>
                </View>
              ) : null}
            </View>
            <SymbolView
              name={openMenu === "system" ? "chevron.up" : "chevron.down"}
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        </View>

        {/* Project dropdown trigger */}
        <View className={props.compact ? "w-full" : "flex-1"}>
          <Text className="mb-1 text-2xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Project
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Project: ${projectLabel}`}
            accessibilityState={{ expanded: openMenu === "project" }}
            disabled={props.projects.length === 0}
            onPress={() => {
              void Haptics.selectionAsync();
              setOpenMenu((current) => (current === "project" ? null : "project"));
            }}
            className={cn(
              "min-h-11 flex-row items-center justify-between gap-2 rounded-xl border px-3 py-2 active:opacity-80 disabled:opacity-50",
              openMenu === "project" ? "border-primary bg-subtle" : "border-border bg-card",
            )}
          >
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <SymbolView name="folder" size={14} tintColorClassName="accent-foreground" />
              <Text className="flex-1 text-xs font-t3-bold text-foreground" numberOfLines={1}>
                {projectLabel}
              </Text>
            </View>
            <SymbolView
              name={openMenu === "project" ? "chevron.up" : "chevron.down"}
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        </View>
      </View>

      {/* Expanded vertical System list */}
      {openMenu === "system" ? (
        <View className="overflow-hidden rounded-2xl border border-border bg-card">
          <ScrollView
            nestedScrollEnabled
            style={{ maxHeight: 240 }}
            contentContainerStyle={{ padding: 6, gap: 4 }}
          >
            {props.systems.length === 0 ? (
              <View className="px-3 py-2.5">
                <Text className="text-xs text-foreground-muted">No connected systems</Text>
              </View>
            ) : (
              props.systems.map((sys) => {
                const picked = sys.environmentId === props.selectedEnvironmentId;
                return (
                  <Pressable
                    key={sys.environmentId}
                    accessibilityRole="button"
                    accessibilityState={{ selected: picked }}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      props.onSelectSystem(sys.environmentId);
                      setOpenMenu(null);
                    }}
                    className={cn(
                      "min-h-11 flex-row items-center justify-between gap-2 rounded-xl px-3 py-2 active:opacity-80",
                      picked ? "bg-primary" : "bg-transparent",
                    )}
                  >
                    <View className="min-w-0 flex-1 flex-row items-center gap-2">
                      <SymbolView
                        name="desktopcomputer"
                        size={14}
                        tintColorClassName={
                          picked ? "accent-primary-foreground" : "accent-foreground-muted"
                        }
                      />
                      <View className="min-w-0 flex-1">
                        <Text
                          className={cn(
                            "text-xs font-t3-bold",
                            picked ? "text-primary-foreground" : "text-foreground",
                          )}
                          numberOfLines={1}
                        >
                          {sys.environmentLabel}
                        </Text>
                        <Text
                          className={cn(
                            "text-2xs",
                            picked ? "text-primary-foreground" : "text-foreground-muted",
                          )}
                          numberOfLines={1}
                        >
                          {sys.activeAgentCount} {sys.activeAgentCount === 1 ? "bot" : "bots"} ·{" "}
                          {sys.openCardCount} {sys.openCardCount === 1 ? "card" : "cards"}
                        </Text>
                      </View>
                    </View>
                    {picked ? (
                      <SymbolView
                        name="checkmark"
                        size={14}
                        tintColorClassName="accent-primary-foreground"
                      />
                    ) : null}
                  </Pressable>
                );
              })
            )}
          </ScrollView>
        </View>
      ) : null}

      {/* Expanded vertical Project list (populated for the selected System) */}
      {openMenu === "project" ? (
        <View className="overflow-hidden rounded-2xl border border-border bg-card">
          <ScrollView
            nestedScrollEnabled
            style={{ maxHeight: 260 }}
            contentContainerStyle={{ padding: 6, gap: 4 }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: props.selectedProjectId === null }}
              onPress={() => {
                void Haptics.selectionAsync();
                props.onSelectProject(null);
                setOpenMenu(null);
              }}
              className={cn(
                "min-h-11 flex-row items-center justify-between gap-2 rounded-xl px-3 py-2 active:opacity-80",
                props.selectedProjectId === null ? "bg-primary" : "bg-transparent",
              )}
            >
              <Text
                className={cn(
                  "text-xs font-t3-bold",
                  props.selectedProjectId === null ? "text-primary-foreground" : "text-foreground",
                )}
              >
                All projects ({props.projects.length})
              </Text>
              {props.selectedProjectId === null ? (
                <SymbolView
                  name="checkmark"
                  size={14}
                  tintColorClassName="accent-primary-foreground"
                />
              ) : null}
            </Pressable>

            {props.projects.map((project) => {
              const picked = props.selectedProjectId === project.id;
              return (
                <Pressable
                  key={project.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: picked }}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    props.onSelectProject(project.id);
                    setOpenMenu(null);
                  }}
                  className={cn(
                    "min-h-11 flex-row items-center justify-between gap-2 rounded-xl px-3 py-2 active:opacity-80",
                    picked ? "bg-primary" : "bg-transparent",
                  )}
                >
                  <Text
                    className={cn(
                      "flex-1 text-xs font-t3-medium",
                      picked ? "text-primary-foreground" : "text-foreground",
                    )}
                    numberOfLines={1}
                  >
                    {project.title}
                  </Text>
                  {picked ? (
                    <SymbolView
                      name="checkmark"
                      size={14}
                      tintColorClassName="accent-primary-foreground"
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}
