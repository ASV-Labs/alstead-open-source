// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Persists saved HALO workflows alongside halo-settings.json.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { HaloSaveWorkflowInput, HaloWorkflow } from "@alstead/contracts";

const MAX_SAVED_WORKFLOWS = 40;

export class HaloWorkflowStore {
  private readonly filePath: string | undefined;
  private workflows: HaloWorkflow[];

  constructor(filePath: string | undefined) {
    this.filePath = filePath;
    this.workflows = loadPersistedWorkflows(filePath);
  }

  list(): readonly HaloWorkflow[] {
    return this.workflows;
  }

  save(input: HaloSaveWorkflowInput, nowIso: string): readonly HaloWorkflow[] {
    const cleanName = input.name.trim();
    const cleanPrompt = input.prompt.trim();
    const normalizedName = cleanName.toLowerCase();

    const existingIdx = this.workflows.findIndex(
      (wf) =>
        (input.id !== undefined && wf.id === input.id) || wf.name.toLowerCase() === normalizedName,
    );

    if (existingIdx >= 0) {
      const prev = this.workflows[existingIdx]!;
      const updated: HaloWorkflow = {
        id: prev.id,
        name: cleanName,
        prompt: cleanPrompt,
        runCount: input.markRun ? prev.runCount + 1 : prev.runCount,
        createdAt: prev.createdAt,
        lastRunAt: input.markRun ? nowIso : prev.lastRunAt,
      };
      this.workflows = [
        updated,
        ...this.workflows.slice(0, existingIdx),
        ...this.workflows.slice(existingIdx + 1),
      ];
    } else {
      const created: HaloWorkflow = {
        id: input.id ?? `wf_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
        name: cleanName,
        prompt: cleanPrompt,
        runCount: input.markRun ? 1 : 0,
        createdAt: nowIso,
        lastRunAt: input.markRun ? nowIso : null,
      };
      this.workflows = [created, ...this.workflows].slice(0, MAX_SAVED_WORKFLOWS);
    }

    persistWorkflows(this.filePath, this.workflows);
    return this.workflows;
  }

  delete(id: string): readonly HaloWorkflow[] {
    const next = this.workflows.filter((wf) => wf.id !== id);
    if (next.length !== this.workflows.length) {
      this.workflows = next;
      persistWorkflows(this.filePath, this.workflows);
    }
    return this.workflows;
  }
}

function loadPersistedWorkflows(filePath: string | undefined): HaloWorkflow[] {
  if (!filePath) return [];
  try {
    if (!NodeFS.existsSync(filePath)) return [];
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: HaloWorkflow[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.id === "string" &&
        rec.id.trim().length > 0 &&
        typeof rec.name === "string" &&
        rec.name.trim().length > 0 &&
        typeof rec.prompt === "string" &&
        rec.prompt.trim().length > 0 &&
        typeof rec.createdAt === "string"
      ) {
        out.push({
          id: rec.id.trim(),
          name: rec.name.trim(),
          prompt: rec.prompt.trim(),
          runCount:
            typeof rec.runCount === "number" && Number.isInteger(rec.runCount) && rec.runCount >= 0
              ? rec.runCount
              : 0,
          createdAt: rec.createdAt,
          lastRunAt: typeof rec.lastRunAt === "string" ? rec.lastRunAt : null,
        });
      }
      if (out.length >= MAX_SAVED_WORKFLOWS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function persistWorkflows(filePath: string | undefined, workflows: readonly HaloWorkflow[]): void {
  if (!filePath) return;
  try {
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(workflows, null, 2)}\n`, "utf8");
    NodeFS.renameSync(tmpPath, filePath);
  } catch {
    // Best-effort persistence: never fail an RPC on disk write issues.
  }
}
