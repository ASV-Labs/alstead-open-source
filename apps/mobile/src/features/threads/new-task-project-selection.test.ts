import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { HomeProjectScope } from "../home/homeThreadList";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  groupProjectScopesByEnvironment,
  resolveDraftProjectSelection,
  resolveEnvironmentProjectMatch,
} from "./new-task-project-selection";

function makeProject(
  id: string,
  environmentId = "environment",
  options: {
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly repositoryKey?: string;
  } = {},
): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    title: options.title ?? id,
    workspaceRoot: options.workspaceRoot ?? `/work/${id}`,
    repositoryIdentity: options.repositoryKey
      ? {
          canonicalKey: options.repositoryKey,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://${options.repositoryKey}.git`,
          },
        }
      : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

function makeScope(projects: ReadonlyArray<EnvironmentProject>): HomeProjectScope {
  return {
    key: "github.com/example/haven",
    title: "Haven",
    representative: projects[0]!,
    projects,
    projectRefs: projects.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
  };
}

describe("getProjectScopeSelectionTarget", () => {
  it("keeps the current environment when it hosts the selected logical project", () => {
    const projects = [makeProject("haven-mac", "mac"), makeProject("haven-server", "server")];
    expect(getProjectScopeSelectionTarget(makeScope(projects), EnvironmentId.make("server"))).toBe(
      projects[1],
    );
  });

  it("falls back to the representative when the current environment does not host the project", () => {
    const projects = [makeProject("haven-mac", "mac"), makeProject("haven-server", "server")];
    expect(getProjectScopeSelectionTarget(makeScope(projects), EnvironmentId.make("other"))).toBe(
      projects[0],
    );
  });
});

describe("resolveEnvironmentProjectMatch", () => {
  it("follows the same repository onto the target machine", () => {
    const selected = makeProject("haven", "mac", { repositoryKey: "github.com/example/haven" });
    const target = [
      makeProject("other", "server", { repositoryKey: "github.com/t3tools/other" }),
      makeProject("haven-clone", "server", { repositoryKey: "github.com/example/haven" }),
    ];
    expect(resolveEnvironmentProjectMatch(target, selected)).toBe(target[1]);
  });

  it("falls back to workspace basename, then title, for unindexed projects", () => {
    const selected = makeProject("haven", "mac", { workspaceRoot: "/Users/me/haven" });
    const byBasename = [
      makeProject("other", "server"),
      makeProject("srv", "server", { workspaceRoot: "/home/me/haven" }),
    ];
    expect(resolveEnvironmentProjectMatch(byBasename, selected)).toBe(byBasename[1]);

    const byTitle = [
      makeProject("other", "server"),
      makeProject("srv", "server", { title: "haven" }),
    ];
    expect(resolveEnvironmentProjectMatch(byTitle, selected)).toBe(byTitle[1]);
  });

  it("does not treat a known different repository as a basename or title match", () => {
    const selected = makeProject("haven", "mac", {
      repositoryKey: "github.com/example/haven",
      workspaceRoot: "/Users/me/haven",
    });
    const fork = makeProject("fork", "server", {
      repositoryKey: "github.com/someone/haven",
      title: "haven",
      workspaceRoot: "/home/me/haven",
    });
    const unindexed = makeProject("unindexed", "server", { workspaceRoot: "/srv/haven" });
    expect(resolveEnvironmentProjectMatch([fork, unindexed], selected)).toBe(unindexed);
    // Without any weaker match the fork is still the first-project fallback.
    expect(resolveEnvironmentProjectMatch([fork], selected)).toBe(fork);
  });

  it("falls back to the first project on the target so the draft has a key to carry over to", () => {
    const selected = makeProject("haven", "mac", { repositoryKey: "github.com/example/haven" });
    const target = [makeProject("unrelated", "server"), makeProject("also-unrelated", "server")];
    expect(resolveEnvironmentProjectMatch(target, selected)).toBe(target[0]);
    expect(resolveEnvironmentProjectMatch([], selected)).toBeNull();
  });
});

describe("resolveDraftProjectSelection", () => {
  const mac = EnvironmentId.make("mac");
  const vps = EnvironmentId.make("vps");
  const havenMac = makeProject("haven-mac", "mac");
  const havenVps = makeProject("haven-vps", "vps");
  const docsVps = makeProject("docs", "vps");
  const scratchVps = makeProject("scratch", "vps");
  const haven = { ...makeScope([havenMac, havenVps]), key: "haven" };
  const docs = { ...makeScope([docsVps]), key: "docs", title: "Docs" };
  const scratch = { ...makeScope([scratchVps]), key: "scratch", title: "No project" };
  const projects = [havenMac, havenVps, docsVps, scratchVps];

  const resolve = (overrides: Partial<Parameters<typeof resolveDraftProjectSelection>[0]> = {}) =>
    resolveDraftProjectSelection({
      selectedProjectKey: null,
      projects,
      projectScopes: [haven, docs, scratch],
      homeFilter: null,
      lastUsed: null,
      isScratchProject: (project) => project === scratchVps,
      noProjectEnvironmentIds: [mac, vps],
      ...overrides,
    });

  it("keeps a project the user already chose in this draft", () => {
    expect(resolve({ selectedProjectKey: "vps:docs" })).toEqual({ kind: "preserve" });
  });

  it("starts in the project the home list is filtered to, on the filtered environment", () => {
    expect(resolve({ homeFilter: { environmentId: vps, projectKey: "haven" } })).toEqual({
      kind: "select",
      project: havenVps,
    });
    expect(resolve({ homeFilter: { environmentId: null, projectKey: "haven" } })).toEqual({
      kind: "select",
      project: havenMac,
    });
  });

  it("falls back to the project the last new thread started in", () => {
    expect(resolve({ lastUsed: { environmentId: "vps", projectId: "docs" } })).toEqual({
      kind: "select",
      project: docsVps,
    });
  });

  it("prefers the home filter over the last used project", () => {
    expect(
      resolve({
        homeFilter: { environmentId: null, projectKey: "haven" },
        lastUsed: { environmentId: "vps", projectId: "docs" },
      }),
    ).toEqual({ kind: "select", project: havenMac });
  });

  it("skips a last used project that is gone or outside the home environment filter", () => {
    expect(resolve({ lastUsed: { environmentId: "vps", projectId: "removed" } })).toEqual({
      kind: "noProject",
      environmentId: mac,
    });
    // Only one project lives on the Mac, so the filter makes it the only choice.
    expect(
      resolve({
        homeFilter: { environmentId: mac, projectKey: null },
        lastUsed: { environmentId: "vps", projectId: "docs" },
      }),
    ).toEqual({ kind: "select", project: havenMac });
  });

  it("selects the only project, counting one logical project once and ignoring No project", () => {
    expect(resolve({ projectScopes: [haven, scratch] })).toEqual({
      kind: "select",
      project: havenMac,
    });
  });

  it("starts without a project when there is no single obvious project", () => {
    expect(resolve()).toEqual({ kind: "noProject", environmentId: mac });
    expect(resolve({ homeFilter: { environmentId: vps, projectKey: null } })).toEqual({
      kind: "noProject",
      environmentId: vps,
    });
  });

  it("starts without a project on the last used environment when the filtered one cannot", () => {
    expect(
      resolve({
        lastUsed: { environmentId: "vps", projectId: "docs" },
        homeFilter: { environmentId: EnvironmentId.make("offline"), projectKey: null },
      }),
    ).toEqual({ kind: "noProject", environmentId: vps });
  });

  it("asks the picker when nothing can be selected", () => {
    expect(resolve({ projects: [], projectScopes: [], noProjectEnvironmentIds: [] })).toEqual({
      kind: "pick",
    });
  });
});

describe("groupProjectScopesByEnvironment", () => {
  const havenMac = makeProject("haven-mac", "mac");
  const havenVps = makeProject("haven-vps", "vps");
  const havenVpsApp = makeProject("haven-vps-app", "vps");
  const docsVps = makeProject("docs", "vps");
  const haven = { ...makeScope([havenMac, havenVps, havenVpsApp]), key: "haven" };
  const docs = { ...makeScope([docsVps]), key: "docs", title: "Docs" };

  it("is one plain list with a single paired environment", () => {
    const sections = groupProjectScopesByEnvironment({
      scopes: [docs],
      environmentLabels: { vps: "VPS" },
      preferredEnvironmentId: null,
    });
    expect(sections).toEqual([
      {
        key: "all",
        environmentId: null,
        title: null,
        rows: [{ key: "docs", title: "Docs", project: docsVps, workspaceCount: 1 }],
      },
    ]);
  });

  it("lists each project under every environment that holds it, sorted by label", () => {
    const sections = groupProjectScopesByEnvironment({
      scopes: [haven, docs],
      environmentLabels: { mac: "Mac", vps: "VPS" },
      preferredEnvironmentId: null,
    });
    expect(
      sections.map((section) => [section.title, section.rows.map((row) => row.project)]),
    ).toEqual([
      ["Mac", [havenMac]],
      ["VPS", [havenVps, docsVps]],
    ]);
    expect(sections[1]?.rows[0]?.workspaceCount).toBe(2);
  });

  it("still names the environment when only one of several paired ones has projects", () => {
    const sections = groupProjectScopesByEnvironment({
      scopes: [docs],
      environmentLabels: { mac: "Mac", vps: "VPS" },
      preferredEnvironmentId: null,
    });
    expect(sections.map((section) => section.title)).toEqual(["VPS"]);
  });
});

describe("filterProjectScopes", () => {
  const mac = makeProject("code", "mac", { title: "Desktop checkout" });
  const server = makeProject("remote-code", "server", { workspaceRoot: "/srv/remote-workspace" });
  const code = makeScope([mac, server]);
  const docs = { ...makeScope([makeProject("docs")]), key: "docs", title: "Documentation" };
  const scopes = [code, docs];

  it("keeps all projects for an empty or whitespace-only query", () => {
    expect(filterProjectScopes(scopes, "")).toBe(scopes);
    expect(filterProjectScopes(scopes, "  ")).toBe(scopes);
  });

  it("matches logical names and workspace names or paths without case sensitivity", () => {
    expect(filterProjectScopes(scopes, "  HAVEN ")).toEqual([code]);
    expect(filterProjectScopes(scopes, "DESKTOP")).toEqual([code]);
    expect(filterProjectScopes(scopes, "REMOTE-WORKSPACE")).toEqual([code]);
    expect(filterProjectScopes(scopes, "documentation")).toEqual([docs]);
    expect(filterProjectScopes(scopes, "missing-project")).toEqual([]);
  });

  it("preserves the whole logical project and preferred environment when a workspace matches", () => {
    const matches = filterProjectScopes(scopes, "REMOTE-WORKSPACE");
    expect(matches[0]).toBe(code);
    expect(getProjectScopeSelectionTarget(matches[0]!, EnvironmentId.make("mac"))).toBe(mac);
    expect(code.projects).toEqual([mac, server]);
  });
});
