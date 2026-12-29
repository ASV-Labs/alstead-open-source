/**
 * ContextManager — provider-agnostic, model-agnostic context budgeting, bounded working memory
 * construction, intra-iteration tool-result compaction, and context rotation detection.
 *
 * Design rules:
 * - Distinguishes deterministic heuristic section token estimates (`*Est`, ~4 chars/token) from
 *   authoritative runtime-reported `measuredInputTokens`, `measuredOutputTokens`, and
 *   `cachedPromptTokens`.
 * - Distinguishes actual runtime-allocated `servedContextWindow` from advertised trained capacity.
 * - Avoids presenting arbitrary thresholds as universal truths: all policy parameters come from
 *   configurable `PersistentContextPolicy`.
 *
 * @module persistent/ContextManager
 */
import type {
  PersistentContextPolicy,
  PersistentPassageRecord,
  PersistentSessionDetail,
} from "@alstead/contracts";

import type { LocalInferenceCompletionMessage } from "./LocalGatewayHarness.ts";

/** Starting defaults — explicitly configurable per session and intended to be tuned via benchmarks. */
export const DEFAULT_CONTEXT_POLICY: PersistentContextPolicy = {
  enableContextManagement: true,
  compactionTriggerRatio: 0.65,
  rotationTriggerRatio: 0.85,
  maxWorkingMemoryTokens: 2_500,
  maxToolResultChars: 8_000,
  keepRecentToolSteps: 2,
};

export function resolveContextPolicy(
  override?: PersistentContextPolicy | undefined,
): PersistentContextPolicy {
  return override ?? DEFAULT_CONTEXT_POLICY;
}

/** Deterministic heuristic token estimator (~4 chars/token) used solely for section attribution. */
export function estimateTokens(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  return Math.ceil(len / 4);
}

export function estimateMessageTokens(msg: LocalInferenceCompletionMessage): number {
  let chars = (msg.content ?? "").length + 16;
  if (msg.tool_calls && msg.tool_calls.length > 0) {
    for (const tc of msg.tool_calls) {
      chars += tc.function.name.length + tc.function.arguments.length + 24;
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Builds an incremental, bounded working-memory context packet prioritized by:
 * 1. Objective, acceptance criteria, steered constraints, approved inputs, required deliverables
 * 2. Prior verification failure feedback (highest priority during revision)
 * 3. Active tasks
 * 4. (Research workloads only) Open questions, registered sources, bounded passage index, and
 *    current active/disputed findings (never re-injecting superseded or retracted clutter!)
 */
export function buildBoundedWorkingMemoryPacket(input: {
  readonly detail: PersistentSessionDetail;
  readonly passages: ReadonlyArray<PersistentPassageRecord>;
  readonly lastFeedback: string | null;
  readonly policy: PersistentContextPolicy;
}): {
  readonly packetText: string;
  readonly workingMemoryTokensEst: number;
  readonly retrievedContextTokensEst: number;
  readonly truncated: boolean;
} {
  const { session, questions, tasks, sources, findings } = input.detail;
  const isResearch = session.taskKind === "research";
  const maxChars = input.policy.enableContextManagement
    ? input.policy.maxWorkingMemoryTokens * 4
    : 64_000;

  const currentFindings = findings.filter(
    (f) =>
      f.isCurrent !== false &&
      f.retired !== true &&
      f.lifecycleStatus !== "superseded" &&
      f.lifecycleStatus !== "retracted",
  );

  // Core header sections (always preserved first)
  const coreSections: Array<string> = [
    `## Objective\n${session.objective}`,
    session.acceptanceCriteria.length > 0
      ? `## Acceptance Criteria\n${session.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`
      : "",
    session.steeredConstraints.length > 0
      ? `## User Steered Constraints (MANDATORY)\n${session.steeredConstraints.map((c) => `- ${c.text}`).join("\n")}`
      : "",
    session.config.permissions.approvedInputPaths.length > 0
      ? `## Approved Input Files (read via artifact_read)\n${session.config.permissions.approvedInputPaths.map((p) => `- ${p}`).join("\n")}`
      : "",
    `## Required Deliverables (write via artifact_write)\n${
      session.config.verification.requiredDeliverables.length > 0
        ? session.config.verification.requiredDeliverables
            .map(
              (d) =>
                `- ${d.relativePath}${d.requiredHeadings?.length ? ` (sections: ${d.requiredHeadings.join(", ")})` : ""}${d.mustBeValidJson ? " (valid JSON)" : ""}${d.jsonRequiredKeys?.length ? ` (JSON keys: ${d.jsonRequiredKeys.join(", ")})` : ""}`,
            )
            .join("\n")
        : "- REPORT.md"
    }`,
    input.lastFeedback
      ? `## Feedback / Verification Failures from Prior Iteration\n${input.lastFeedback.slice(0, 2_400)}`
      : "",
    `## Tasks (${tasks.filter((t) => t.status === "completed").length}/${tasks.length} completed)\n${
      tasks.length > 0
        ? tasks
            .slice(-16)
            .map((t) => `- [${t.id}] (${t.status}) ${t.title}`)
            .join("\n")
        : "- Track work steps with persistent_upsert_task."
    }`,
  ].filter(Boolean);

  let usedChars = coreSections.reduce((acc, s) => acc + s.length + 2, 0);
  let retrievedChars = 0;
  let truncated = false;
  const sections = [...coreSections];

  const appendBounded = (header: string, lines: ReadonlyArray<string>, isRetrieved: boolean) => {
    const remaining = maxChars - usedChars;
    if (remaining < header.length + 40) {
      if (lines.length > 0) truncated = true;
      return;
    }
    const kept: Array<string> = [];
    let sectionChars = header.length + 1;
    for (const line of lines) {
      if (sectionChars + line.length + 1 > remaining - 60) {
        truncated = true;
        kept.push(
          `- ... (${lines.length - kept.length} additional item(s) omitted; query via persistent_read_memory / persistent_status)`,
        );
        break;
      }
      kept.push(line);
      sectionChars += line.length + 1;
    }
    const block = `${header}\n${kept.join("\n")}`;
    sections.push(block);
    usedChars += block.length + 2;
    if (isRetrieved) retrievedChars += block.length;
  };

  if (isResearch) {
    // Prioritize disputed/inconclusive findings FIRST so revisions address blockers immediately
    const sortedFindings = [...currentFindings].toSorted((a, b) => {
      const score = (f: typeof a) =>
        f.evidenceState === "disputed" || f.evidenceState === "inconclusive"
          ? 0
          : f.kind === "contradiction"
            ? 1
            : 2;
      return score(a) - score(b);
    });
    appendBounded(
      `## Current Active Findings (${currentFindings.length})`,
      sortedFindings.length > 0
        ? sortedFindings.map(
            (f) =>
              `- [canonical=${f.canonicalId ?? f.id} rev=${f.revisionNumber ?? 1}] (${f.kind}/${f.lifecycleStatus ?? "active"}/${f.evidenceState}) ${f.statement.slice(0, 140)} [${f.supportingSourceKeys.join(",")}]`,
          )
        : ["- None yet."],
      false,
    );

    const openQuestions = questions.filter((q) => q.status !== "answered");
    appendBounded(
      `## Open Questions (${openQuestions.length}/${questions.length})`,
      openQuestions.length > 0
        ? openQuestions.map((q) => `- [${q.id}] (${q.status}/${q.priority}) ${q.question}`)
        : ["- All recorded questions answered (or create explicit questions if needed)."],
      false,
    );

    appendBounded(
      `## Registered Sources (${sources.length})`,
      sources.length > 0
        ? sources
            .slice(-16)
            .map(
              (s) =>
                `- [${s.sourceKey}] (${s.availability === "available" ? "AVAILABLE" : `${s.availability.toUpperCase()} — DO NOT CITE AS SUPPORT`}/${s.credibilityTier}) ${s.title.slice(0, 70)} — ${s.domain ?? "local"}`,
            )
        : ["- None yet."],
      true,
    );

    // Bounded passage index (top passages by relevance, compact 95-char preview)
    const topPassages = [...input.passages]
      .toSorted((a, b) => b.relevanceScore - a.relevanceScore)
      .slice(0, input.policy.enableContextManagement ? 14 : 24);
    appendBounded(
      `## Available Evidence Passages Index (${input.passages.length} stored)`,
      topPassages.length > 0
        ? topPassages.map(
            (p) => `- ${p.id} [${p.sourceKey}]: "${p.text.replace(/\s+/g, " ").slice(0, 95)}..."`,
          )
        : ["- None yet."],
      true,
    );
  }

  sections.push(
    isResearch
      ? "Take concrete tool actions this iteration to advance open questions, gather/verify evidence, update deliverables, and request verification when ready."
      : "Take concrete tool actions this iteration to read inputs, update tasks, produce verified deliverables, and request verification when ready.",
  );

  const packetText = sections.join("\n\n");
  return {
    packetText,
    workingMemoryTokensEst: estimateTokens(packetText),
    retrievedContextTokensEst: Math.ceil(retrievedChars / 4),
    truncated,
  };
}

/**
 * Summarizes a verbose tool JSON payload (>1,200 chars) into a compact durable pointer for older
 * conversation turns. Small payloads (e.g., concise CSV inputs or status checks) are preserved
 * verbatim so compaction never forces redundant re-reads mid-iteration.
 */
export function compactToolResultPayload(toolName: string, rawContent: string): string {
  if (rawContent.length <= 1_200) return rawContent;
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (typeof parsed.error === "string") {
      return JSON.stringify({ compacted: true, tool: toolName, error: parsed.error.slice(0, 200) });
    }
    if (toolName === "research_fetch") {
      const passages = Array.isArray(parsed.passages) ? parsed.passages : [];
      const passageIds = passages
        .map((p) => (p && typeof p === "object" ? (p as { passageId?: string }).passageId : null))
        .filter((id): id is string => typeof id === "string");
      return JSON.stringify({
        compacted: true,
        sourceKey: parsed.sourceKey,
        availability: parsed.availability,
        passageIds,
        note: `Stored in SQLite; call persistent_read_memory(sourceKey='${String(parsed.sourceKey ?? "")}') to re-read full text.`,
      });
    }
    if (toolName === "research_search") {
      const results = Array.isArray(parsed.results) ? parsed.results : [];
      return JSON.stringify({
        compacted: true,
        query: parsed.query,
        resultCount: results.length,
        urls: results
          .slice(0, 4)
          .map((r) => (r && typeof r === "object" ? (r as { url?: string }).url : null))
          .filter(Boolean),
      });
    }
    if (toolName === "persistent_read_memory") {
      const passages = Array.isArray(parsed.passages) ? parsed.passages : [];
      return JSON.stringify({
        compacted: true,
        passagesReturned: passages.length,
        note: "Previously read passages omitted to save context; re-read by sourceKey if needed.",
      });
    }
    if (toolName === "artifact_read") {
      return JSON.stringify({
        compacted: true,
        ok: parsed.ok,
        charsRead: typeof parsed.content === "string" ? parsed.content.length : 0,
        note: "File content previously inspected; call artifact_read again if needed.",
      });
    }
    if (toolName === "artifact_write") {
      return JSON.stringify({
        compacted: true,
        ok: parsed.ok,
        bytes: parsed.bytes,
        sha256: parsed.sha256,
      });
    }
  } catch {
    // Non-JSON payload
  }
  return `${rawContent.slice(0, 180)}... [compacted ${rawContent.length} chars]`;
}

/**
 * Classifies a tool result's retention importance so critical primary inputs and errors stay
 * pinned in context longer while verbose SQLite-backed search/fetch results compact first.
 */
export function classifyToolResultImportance(
  toolName: string,
  content: string,
): "critical" | "normal" | "low" {
  if (toolName === "persistent_status") return "critical";
  if (content.includes('"error"') || content.includes("HARD FAIL")) return "critical";
  // Pin concise/medium primary input reads (<= 2,400 chars) so compaction never forces redundant re-reads
  if (toolName === "artifact_read" && content.length <= 2_400) return "critical";
  if (
    toolName === "research_fetch" ||
    toolName === "research_search" ||
    toolName === "persistent_read_memory"
  ) {
    return "low";
  }
  return "normal";
}

/**
 * Compacts older tool-result messages in-place inside `messages` using importance-aware retention:
 * 1. Compact `low` and `normal` older tool outputs first (SQLite-backed fetches, writes, searches).
 * 2. Keep `critical` messages (approved-input `artifact_read` payloads, errors, status) intact
 *    unless total context utilization STILL exceeds `compactionTriggerRatio` after pass 1.
 * Prevents both the v6 quadratic token blowup and compaction-induced re-fetching of primary inputs.
 */
export function compactConversationHistory(input: {
  readonly messages: Array<LocalInferenceCompletionMessage>;
  readonly policy: PersistentContextPolicy;
  readonly servedContextWindow: number | null;
  readonly extraOverheadTokensEst?: number | undefined;
  readonly lastMeasuredPromptTokens?: number | undefined;
}): {
  readonly compactedMessagesCount: number;
  readonly tokensSavedEst: number;
  readonly currentHistoryTokensEst: number;
  readonly shouldRotate: boolean;
  readonly retainedCriticalCount: number;
} {
  const extraOverhead = Math.max(0, input.extraOverheadTokensEst ?? 0);
  const measuredFloor = Math.max(0, input.lastMeasuredPromptTokens ?? 0);
  const totalBefore = input.messages.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
  const effectiveBefore = Math.max(totalBefore + extraOverhead, measuredFloor);
  if (!input.policy.enableContextManagement) {
    const ratio =
      input.servedContextWindow && input.servedContextWindow > 0
        ? effectiveBefore / input.servedContextWindow
        : 0;
    return {
      compactedMessagesCount: 0,
      tokensSavedEst: 0,
      currentHistoryTokensEst: effectiveBefore,
      shouldRotate:
        input.servedContextWindow !== null && ratio >= input.policy.rotationTriggerRatio,
      retainedCriticalCount: 0,
    };
  }

  // Find assistant-with-tool-calls turn boundaries so we keep the last `keepRecentToolSteps` turns intact
  const assistantToolTurnIndices: Array<number> = [];
  for (let i = 0; i < input.messages.length; i += 1) {
    const m = input.messages[i]!;
    if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
      assistantToolTurnIndices.push(i);
    }
  }

  const keepFromTurn =
    assistantToolTurnIndices.length > input.policy.keepRecentToolSteps
      ? assistantToolTurnIndices[
          assistantToolTurnIndices.length - input.policy.keepRecentToolSteps
        ]!
      : input.messages.length;

  const utilizationBefore =
    input.servedContextWindow && input.servedContextWindow > 0
      ? effectiveBefore / input.servedContextWindow
      : 0;
  const forceCompactAllOlder =
    input.servedContextWindow !== null && utilizationBefore >= input.policy.compactionTriggerRatio;

  let compactedMessagesCount = 0;
  let tokensSavedEst = 0;
  let retainedCriticalCount = 0;

  const tryCompactAt = (idx: number): boolean => {
    const msg = input.messages[idx]!;
    if (!msg.content) return false;
    const beforeTok = estimateMessageTokens(msg);
    const compacted = compactToolResultPayload(msg.name ?? "tool", msg.content);
    if (compacted.length < msg.content.length) {
      input.messages[idx] = { ...msg, content: compacted };
      const afterTok = estimateMessageTokens(input.messages[idx]!);
      compactedMessagesCount += 1;
      tokensSavedEst += Math.max(0, beforeTok - afterTok);
      return true;
    }
    return false;
  };

  // Pass 1: compact low + normal importance older tool messages while preserving critical inputs
  const deferredCriticalIndices: Array<number> = [];
  for (let i = 2; i < input.messages.length; i += 1) {
    const msg = input.messages[i]!;
    if (msg.role !== "tool" || !msg.content) continue;
    const isOlderStep = i < keepFromTurn;
    if (!isOlderStep && !forceCompactAllOlder) continue;
    if (msg.content.includes('"compacted":true') || msg.content.includes("[compacted ")) continue;

    const importance = classifyToolResultImportance(msg.name ?? "tool", msg.content);
    if (importance === "critical") {
      deferredCriticalIndices.push(i);
      retainedCriticalCount += 1;
      continue;
    }
    tryCompactAt(i);
  }

  // Pass 2: only compact critical inputs if context utilization STILL exceeds trigger ratio
  const afterPass1 = input.messages.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
  const effectiveAfterPass1 = Math.max(
    afterPass1 + extraOverhead,
    Math.max(0, measuredFloor - tokensSavedEst),
  );
  const stillOverTrigger =
    input.servedContextWindow !== null &&
    input.servedContextWindow > 0 &&
    effectiveAfterPass1 / input.servedContextWindow >= input.policy.compactionTriggerRatio;
  if (stillOverTrigger) {
    for (const idx of deferredCriticalIndices) {
      if (tryCompactAt(idx)) {
        retainedCriticalCount = Math.max(0, retainedCriticalCount - 1);
      }
    }
  }

  const totalAfter = input.messages.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
  const effectiveAfter = Math.max(
    totalAfter + extraOverhead,
    Math.max(0, measuredFloor - tokensSavedEst),
  );
  const effectiveCeiling = input.servedContextWindow ?? 32_768;
  const shouldRotate = effectiveAfter / effectiveCeiling >= input.policy.rotationTriggerRatio;

  return {
    compactedMessagesCount,
    tokensSavedEst,
    currentHistoryTokensEst: effectiveAfter,
    shouldRotate,
    retainedCriticalCount,
  };
}
