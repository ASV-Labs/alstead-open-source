import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { repositoryGroupingKeyOf, type EnvironmentId } from "@t3tools/contracts";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { findHomeProjectScope, type HomeProjectScope } from "../home/homeThreadList";

type DraftProjectSelectionResolution =
  | { readonly kind: "preserve" }
  | { readonly kind: "select"; readonly project: EnvironmentProject }
  /** A thread without a project, on this environment's "No project" folder. */
  | { readonly kind: "noProject"; readonly environmentId: EnvironmentId }
  | { readonly kind: "pick" };

export function getProjectScopeSelectionTarget(
  scope: HomeProjectScope,
  preferredEnvironmentId: EnvironmentId | null,
): EnvironmentProject {
  return (
    scope.projects.find((project) => project.environmentId === preferredEnvironmentId) ??
    scope.representative
  );
}

export function filterProjectScopes(
  scopes: ReadonlyArray<HomeProjectScope>,
  searchText: string,
): ReadonlyArray<HomeProjectScope> {
  const query = searchText.trim().toLowerCase();
  if (!query) return scopes;
  return scopes.filter(
    (scope) =>
      scope.title.toLowerCase().includes(query) ||
      scope.projects.some(
        (project) =>
          project.title.toLowerCase().includes(query) ||
          project.workspaceRoot.toLowerCase().includes(query),
      ),
  );
}

/**
 * Picks the project on a target environment that corresponds to the project
 * currently selected in the new-task flow, so switching computers follows the
 * same repo. Repository identity is preferred; projects without one (e.g. not
 * yet indexed) fall back to workspace basename, then title. When nothing
 * matches, the first project on the target stands in — the same fallback the
 * render path applies when no key is selected — so the draft always has a
 * concrete key to carry over to.
 */
export function resolveEnvironmentProjectMatch(
  projectsOnTarget: ReadonlyArray<EnvironmentProject>,
  selectedProject: EnvironmentProject | null,
): EnvironmentProject | null {
  const repositoryKey = selectedProject?.repositoryIdentity
    ? repositoryGroupingKeyOf(selectedProject.repositoryIdentity)
    : null;
  // `|| null` (not `??`): a pending-task placeholder project can have an empty
  // workspaceRoot, and an "" basename would match nothing meaningful.
  const workspaceBasename = selectedProject?.workspaceRoot.split("/").at(-1) || null;
  // The weaker signals only apply where identity is unknown on at least one
  // side; two known, different repositories never match on a shared basename
  // or title (mirrors the environment list filter in the new-task flow).
  const isKnownMismatch = (project: EnvironmentProject) => {
    const projectKey = project.repositoryIdentity
      ? repositoryGroupingKeyOf(project.repositoryIdentity)
      : null;
    return repositoryKey !== null && projectKey !== null && projectKey !== repositoryKey;
  };
  return (
    (repositoryKey !== null
      ? projectsOnTarget.find(
          (project) =>
            (project.repositoryIdentity
              ? repositoryGroupingKeyOf(project.repositoryIdentity)
              : null) === repositoryKey,
        )
      : undefined) ??
    (workspaceBasename !== null
      ? projectsOnTarget.find(
          (project) =>
            !isKnownMismatch(project) &&
            project.workspaceRoot.split("/").at(-1) === workspaceBasename,
        )
      : undefined) ??
    (selectedProject !== null
      ? projectsOnTarget.find(
          (project) => !isKnownMismatch(project) && project.title === selectedProject.title,
        )
      : undefined) ??
    projectsOnTarget[0] ??
    null
  );
}

/**
 * Where a fresh "New thread" draft starts, so tapping it goes straight to typing. In order: the
 * project the home list is filtered to, the project the last new thread started in, the only
 * project, then a thread without a project. A home environment filter narrows the project steps
 * to that environment. "pick" means nothing qualifies, and the project picker explains why.
 */
export function resolveDraftProjectSelection(input: {
  readonly selectedProjectKey: string | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly homeFilter: {
    readonly environmentId: EnvironmentId | null;
    readonly projectKey: string | null;
  } | null;
  readonly lastUsed: { readonly environmentId: string; readonly projectId: string } | null;
  readonly isScratchProject: (project: EnvironmentProject) => boolean;
  /** Connected environments that can hold a thread without a project, in preference order. */
  readonly noProjectEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): DraftProjectSelectionResolution {
  const { selectedProjectKey, projects } = input;
  if (
    selectedProjectKey !== null &&
    projects.some(
      (project) => scopedProjectKey(project.environmentId, project.id) === selectedProjectKey,
    )
  ) {
    return { kind: "preserve" };
  }

  const filterEnvironmentId = input.homeFilter?.environmentId ?? null;
  const inFilter = (project: EnvironmentProject) =>
    filterEnvironmentId === null || project.environmentId === filterEnvironmentId;

  const filteredScope = findHomeProjectScope(
    input.projectScopes,
    input.homeFilter?.projectKey ?? null,
  );
  const filteredProject = filteredScope
    ? getProjectScopeSelectionTarget(filteredScope, filterEnvironmentId)
    : null;
  if (filteredProject && inFilter(filteredProject)) {
    return { kind: "select", project: filteredProject };
  }

  const lastUsed = input.lastUsed;
  const lastUsedProject = lastUsed
    ? projects.find(
        (project) =>
          project.environmentId === lastUsed.environmentId && project.id === lastUsed.projectId,
      )
    : undefined;
  if (lastUsedProject && inFilter(lastUsedProject)) {
    return { kind: "select", project: lastUsedProject };
  }

  // One logical project counts once, however many workspaces or machines hold it.
  const projectScopes = input.projectScopes.filter(
    (scope) => !scope.projects.every(input.isScratchProject) && scope.projects.some(inFilter),
  );
  const onlyScope = projectScopes.length === 1 ? projectScopes[0] : undefined;
  if (onlyScope) {
    return {
      kind: "select",
      project: getProjectScopeSelectionTarget(onlyScope, filterEnvironmentId),
    };
  }

  const noProjectEnvironmentId =
    [filterEnvironmentId, lastUsedProject?.environmentId ?? null].find(
      (environmentId) =>
        environmentId !== null && input.noProjectEnvironmentIds.includes(environmentId),
    ) ??
    input.noProjectEnvironmentIds[0] ??
    null;
  return noProjectEnvironmentId !== null
    ? { kind: "noProject", environmentId: noProjectEnvironmentId }
    : { kind: "pick" };
}

export interface ProjectPickerRow {
  readonly key: string;
  readonly title: string;
  /** The workspace a tap selects. */
  readonly project: EnvironmentProject;
  /** Workspaces of this project on the row's environment. */
  readonly workspaceCount: number;
}

export interface ProjectPickerSection {
  readonly key: string;
  /** Null when only one environment is paired, which needs no heading. */
  readonly environmentId: EnvironmentId | null;
  readonly title: string | null;
  readonly rows: ReadonlyArray<ProjectPickerRow>;
}

/**
 * Lays the project picker out by environment so it is obvious where each project lives. A
 * project on two environments appears under both. With one environment paired it is a plain
 * list. `environmentLabels` holds every paired environment.
 */
export function groupProjectScopesByEnvironment(input: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly environmentLabels: Readonly<Record<string, string | undefined>>;
  readonly preferredEnvironmentId: EnvironmentId | null;
}): ReadonlyArray<ProjectPickerSection> {
  const environmentIds = [
    ...new Set(
      input.scopes.flatMap((scope) => scope.projects.map((project) => project.environmentId)),
    ),
  ];
  if (environmentIds.length <= 1 && Object.keys(input.environmentLabels).length <= 1) {
    return input.scopes.length === 0
      ? []
      : [
          {
            key: "all",
            environmentId: null,
            title: null,
            rows: input.scopes.map((scope) => ({
              key: scope.key,
              title: scope.title,
              project: getProjectScopeSelectionTarget(scope, input.preferredEnvironmentId),
              workspaceCount: scope.projects.length,
            })),
          },
        ];
  }
  const labelOf = (environmentId: EnvironmentId) =>
    input.environmentLabels[environmentId] ?? environmentId;
  return environmentIds
    .sort((left, right) => labelOf(left).localeCompare(labelOf(right)))
    .map((environmentId) => ({
      key: environmentId,
      environmentId,
      title: labelOf(environmentId),
      rows: input.scopes.flatMap((scope) => {
        const workspaces = scope.projects.filter(
          (project) => project.environmentId === environmentId,
        );
        const project = workspaces[0];
        return project
          ? [
              {
                key: `${environmentId}:${scope.key}`,
                title: scope.title,
                project,
                workspaceCount: workspaces.length,
              },
            ]
          : [];
      }),
    }));
}
