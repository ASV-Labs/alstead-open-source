/**
 * PersistentProjection — transactional SQLite → Markdown projection generator and strictly
 * confined artifact I/O for Persistent Mode.
 *
 * Security & Reliability:
 * - Writes are confined strictly inside `session.artifactDir` (canonical `realpath` check prevents
 *   symlink escapes).
 * - Reads are confined strictly to `session.artifactDir` + explicitly `approvedInputPaths`
 *   (no unrestricted project-wide read for research sessions!).
 * - Detects stale or missing Markdown projections (`writtenVersion < stateVersion` or missing
 *   files on disk) and regenerates cleanly from SQLite.
 *
 * @module persistent/PersistentProjection
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { PersistentPassageRecord, PersistentSessionDetail } from "@alstead/contracts";

function isSubpath(parentReal: string, candidateReal: string): boolean {
  const rel = NodePath.relative(parentReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

/**
 * Resolves `relativePath` strictly inside `baseDir`, blocking traversal (`..`) and symlink escapes.
 */
export async function resolveConfinedPath(
  baseDir: string,
  relativePath: string,
  options?: { readonly createParentDir?: boolean },
): Promise<
  { readonly ok: true; readonly fullPath: string } | { readonly ok: false; readonly error: string }
> {
  const cleaned = relativePath.trim();
  if (!cleaned || NodePath.isAbsolute(cleaned) || cleaned.includes("\0")) {
    return { ok: false, error: `Path "${relativePath}" must be a clean relative path.` };
  }
  await NodeFSP.mkdir(baseDir, { recursive: true });
  const baseReal = await NodeFSP.realpath(baseDir);
  const target = NodePath.resolve(baseReal, cleaned);
  if (!isSubpath(baseReal, target)) {
    return { ok: false, error: `Path "${relativePath}" escapes confined directory.` };
  }

  // Verify existing ancestor (or target itself) does not resolve through a symlink outside baseReal
  let probe = target;
  while (true) {
    try {
      const probeReal = await NodeFSP.realpath(probe);
      if (!isSubpath(baseReal, probeReal)) {
        return { ok: false, error: `Symlink escape detected for "${relativePath}".` };
      }
      break;
    } catch {
      const parent = NodePath.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  if (options?.createParentDir) {
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    const parentReal = await NodeFSP.realpath(NodePath.dirname(target));
    if (!isSubpath(baseReal, parentReal)) {
      return { ok: false, error: `Parent directory for "${relativePath}" escapes confined root.` };
    }
  }

  return { ok: true, fullPath: target };
}

/**
 * Reads a file only if it resides inside `artifactDir` or an explicitly approved input path.
 */
export async function readConfinedInputFile(input: {
  readonly artifactDir: string;
  readonly approvedInputPaths: ReadonlyArray<string>;
  readonly requestedPath: string;
  readonly maxBytes?: number;
}): Promise<
  { readonly ok: true; readonly content: string } | { readonly ok: false; readonly error: string }
> {
  const maxBytes = input.maxBytes ?? 128_000;
  const trimmed = input.requestedPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, error: "Invalid file path." };
  }

  // Try relative to artifactDir first
  if (!NodePath.isAbsolute(trimmed)) {
    const resolved = await resolveConfinedPath(input.artifactDir, trimmed);
    if (resolved.ok) {
      try {
        const buf = await NodeFSP.readFile(resolved.fullPath);
        return { ok: true, content: buf.subarray(0, maxBytes).toString("utf8") };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  // Otherwise check explicit approvedInputPaths
  let targetReal: string;
  try {
    targetReal = await NodeFSP.realpath(trimmed);
  } catch {
    return { ok: false, error: `File "${trimmed}" does not exist or is not accessible.` };
  }

  for (const approved of input.approvedInputPaths) {
    try {
      const approvedReal = await NodeFSP.realpath(approved);
      if (isSubpath(approvedReal, targetReal)) {
        const buf = await NodeFSP.readFile(targetReal);
        return { ok: true, content: buf.subarray(0, maxBytes).toString("utf8") };
      }
    } catch {
      continue;
    }
  }

  return {
    ok: false,
    error: `Access denied: "${trimmed}" is outside the session artifact directory and approved input paths.`,
  };
}

/** Atomically writes an artifact file strictly inside `artifactDir` via temp file + rename.
 * Automatically saves a revision backup under `.revisions/` before overwriting existing content,
 * and guards against accidental destructive shrinking of large Markdown reports unless `allowShrink` is true.
 */
export async function writeConfinedArtifact(input: {
  readonly artifactDir: string;
  readonly relativePath: string;
  readonly content: string;
  readonly allowShrink?: boolean | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly fullPath: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly previousBytes: number;
    }
  | { readonly ok: false; readonly error: string }
> {
  const resolved = await resolveConfinedPath(input.artifactDir, input.relativePath, {
    createParentDir: true,
  });
  if (!resolved.ok) return resolved;

  const buf = Buffer.from(input.content, "utf8");
  const normalizedRel = NodePath.relative(
    NodePath.resolve(input.artifactDir),
    resolved.fullPath,
  ).replace(/\\/g, "/");
  let previousBytes = 0;
  try {
    const existingBuf = await NodeFSP.readFile(resolved.fullPath);
    previousBytes = existingBuf.byteLength;
    const isMarkdown = normalizedRel.toLowerCase().endsWith(".md");
    if (
      isMarkdown &&
      !input.allowShrink &&
      previousBytes >= 2_000 &&
      buf.byteLength < Math.floor(previousBytes * 0.55)
    ) {
      return {
        ok: false,
        error: `Refused destructive overwrite of "${normalizedRel}" (${previousBytes} bytes -> ${buf.byteLength} bytes). Use artifact_append or artifact_patch to preserve existing findings, or pass allowShrink=true if intentionally condensing.`,
      };
    }
    if (previousBytes >= 256) {
      const revDir = NodePath.join(input.artifactDir, ".revisions");
      await NodeFSP.mkdir(revDir, { recursive: true });
      const safeName = normalizedRel.replace(/[^a-zA-Z0-9._-]+/g, "_");
      const stamp = NodeCrypto.randomUUID().slice(0, 12);
      await NodeFSP.writeFile(NodePath.join(revDir, `${safeName}.${stamp}.bak`), existingBuf, {
        mode: 0o600,
      }).catch(() => undefined);
    }
  } catch {
    // New file — no previous content
  }

  const sha256 = NodeCrypto.createHash("sha256").update(buf).digest("hex");
  const tmpPath = `${resolved.fullPath}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
  await NodeFSP.writeFile(tmpPath, buf, { mode: 0o600 });
  await NodeFSP.rename(tmpPath, resolved.fullPath);
  return { ok: true, fullPath: resolved.fullPath, sha256, bytes: buf.byteLength, previousBytes };
}

/** Non-destructively appends content to an artifact file strictly inside `artifactDir`. */
export async function appendConfinedArtifact(input: {
  readonly artifactDir: string;
  readonly relativePath: string;
  readonly content: string;
}): Promise<
  | {
      readonly ok: true;
      readonly fullPath: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly addedBytes: number;
    }
  | { readonly ok: false; readonly error: string }
> {
  const resolved = await resolveConfinedPath(input.artifactDir, input.relativePath, {
    createParentDir: true,
  });
  if (!resolved.ok) return resolved;

  const existing = await NodeFSP.readFile(resolved.fullPath, "utf8").catch(() => "");
  const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n\n" : "";
  const nextContent = `${existing}${sep}${input.content}`;
  const written = await writeConfinedArtifact({
    artifactDir: input.artifactDir,
    relativePath: input.relativePath,
    content: nextContent,
    allowShrink: true,
  });
  if (!written.ok) return written;
  return {
    ok: true,
    fullPath: written.fullPath,
    sha256: written.sha256,
    bytes: written.bytes,
    addedBytes: Math.max(0, written.bytes - Buffer.byteLength(existing, "utf8")),
  };
}

/** Applies a targeted search-and-replace patch inside a confined artifact file without clobbering other sections. */
export async function patchConfinedArtifact(input: {
  readonly artifactDir: string;
  readonly relativePath: string;
  readonly target: string;
  readonly replacement: string;
}): Promise<
  | {
      readonly ok: true;
      readonly fullPath: string;
      readonly sha256: string;
      readonly bytes: number;
    }
  | { readonly ok: false; readonly error: string }
> {
  if (!input.target) {
    return { ok: false, error: "target text is required for artifact_patch." };
  }
  const resolved = await resolveConfinedPath(input.artifactDir, input.relativePath);
  if (!resolved.ok) return resolved;

  let existing: string;
  try {
    existing = await NodeFSP.readFile(resolved.fullPath, "utf8");
  } catch {
    return { ok: false, error: `Artifact "${input.relativePath}" does not exist.` };
  }
  if (!existing.includes(input.target)) {
    return {
      ok: false,
      error: `Target snippet not found in "${input.relativePath}". Read the file with artifact_read or use artifact_append.`,
    };
  }
  const nextContent = existing.replace(input.target, input.replacement);
  const written = await writeConfinedArtifact({
    artifactDir: input.artifactDir,
    relativePath: input.relativePath,
    content: nextContent,
    allowShrink: true,
  });
  if (!written.ok) return written;
  return { ok: true, fullPath: written.fullPath, sha256: written.sha256, bytes: written.bytes };
}

/** Lists user-facing artifact files (Markdown/JSON/diff/text) inside `artifactDir` (excluding `.revisions/` and `worktree/`). */
export async function listSessionArtifactFiles(artifactDir: string): Promise<
  ReadonlyArray<{
    readonly relativePath: string;
    readonly bytes: number;
    readonly updatedAt: string;
  }>
> {
  try {
    const entries = await NodeFSP.readdir(artifactDir, { withFileTypes: true });
    const files: Array<{
      readonly relativePath: string;
      readonly bytes: number;
      readonly updatedAt: string;
    }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith(".")) continue;
      const full = NodePath.join(artifactDir, entry.name);
      const st = await NodeFSP.stat(full).catch(() => null);
      if (!st) continue;
      files.push({
        relativePath: entry.name,
        bytes: st.size,
        updatedAt: st.mtime.toISOString(),
      });
    }
    return files.toSorted((a, b) => a.relativePath.localeCompare(b.relativePath));
  } catch {
    return [];
  }
}

/** Computes SHA-256 hashes of all existing deliverable files inside `artifactDir`. */
export async function hashArtifactDeliverables(
  artifactDir: string,
  deliverablePaths: ReadonlyArray<string>,
): Promise<Readonly<Record<string, string>>> {
  const hashes: Record<string, string> = {};
  for (const rel of deliverablePaths) {
    const resolved = await resolveConfinedPath(artifactDir, rel);
    if (!resolved.ok) continue;
    try {
      const buf = await NodeFSP.readFile(resolved.fullPath);
      hashes[rel] = NodeCrypto.createHash("sha256").update(buf).digest("hex");
    } catch {
      // Deliverable not created yet
    }
  }
  return hashes;
}

/** Renders deterministic Markdown projections from SQLite state into `artifactDir`. */
export async function regenerateMarkdownProjections(input: {
  readonly detail: PersistentSessionDetail;
  readonly passages: ReadonlyArray<PersistentPassageRecord>;
}): Promise<void> {
  const { session, questions, tasks, sources, findings, iterations, verifications } = input.detail;
  const isResearch = session.taskKind === "research";
  const currentFindings = findings.filter(
    (f) =>
      f.isCurrent !== false &&
      f.retired !== true &&
      f.lifecycleStatus !== "superseded" &&
      f.lifecycleStatus !== "retracted",
  );
  const supersededFindings = findings.filter((f) => f.lifecycleStatus === "superseded");
  const retractedFindings = findings.filter(
    (f) => f.lifecycleStatus === "retracted" || f.retired === true,
  );

  // Research-specific projections (SOURCES.md & UNRESOLVED_QUESTIONS.md) are written ONLY for
  // research workloads (or when research data exists) so non-research workloads stay decoupled.
  if (isResearch || sources.length > 0) {
    const availableSources = sources.filter(
      (s) => s.availability === "available" && s.duplicateOfSourceKey === null,
    );
    const restrictedSources = sources.filter(
      (s) => s.availability === "restricted" || s.availability === "paywalled",
    );
    const unavailableSources = sources.filter((s) => s.availability === "unavailable");
    const distinctDomains = new Set(
      availableSources.map((s) => s.domain).filter((d): d is string => Boolean(d)),
    );
    const sourceLines = [
      `# Source Registry — ${session.title}`,
      "",
      `- **Session ID:** \`${session.id}\``,
      `- **Execution Policy:** \`${session.executionPolicy}\``,
      `- **Source Coverage:** ${availableSources.length} distinct available source(s) across ${distinctDomains.size} domain(s) (${sources.length} total registered; ${restrictedSources.length} restricted/paywalled; ${unavailableSources.length} unavailable)`,
      `- **Total Retrieval Cost:** \$${(session.searchCostMicros / 1_000_000).toFixed(4)}`,
      "",
      "| Key | Title | Domain | Credibility | Availability | Published | HTTP | Injection Flag | URL |",
      "|---|---|---|---|---|---|---|---|---|",
      ...sources.map(
        (s) =>
          `| ${s.sourceKey} | ${s.title.replace(/\|/g, "\\|").slice(0, 80)} | ${s.domain ?? "-"} | ${s.credibilityTier} | ${s.availability} | ${s.publishedAt ?? "-"} | ${s.httpStatus ?? "-"} | ${s.injectionFlagged ? "YES" : "no"} | ${s.url ?? "-"} |`,
      ),
      "",
      "## Unavailable & Restricted Sources (Limitations)",
      ...(restrictedSources.length + unavailableSources.length === 0
        ? ["- None encountered."]
        : [...restrictedSources, ...unavailableSources].map(
            (s) =>
              `- **[${s.sourceKey}]** \`${s.domain ?? s.url ?? "unknown"}\` — \`${s.availability}\` (HTTP ${s.httpStatus ?? "n/a"}): ${s.url ?? "-"}`,
          )),
      "",
    ];
    await writeConfinedArtifact({
      artifactDir: session.artifactDir,
      relativePath: "SOURCES.md",
      content: sourceLines.join("\n"),
    });
  }

  if (isResearch || questions.length > 0) {
    const openQuestions = questions.filter((q) => q.status !== "answered");
    const disputedOrUnverified = currentFindings.filter(
      (f) =>
        f.evidenceState === "unverified" ||
        f.evidenceState === "disputed" ||
        f.evidenceState === "inconclusive" ||
        f.kind === "unavailable_info" ||
        f.kind === "assumption",
    );
    const unresolvedLines = [
      `# Unresolved Questions, Evidence Gaps & Limitations — ${session.title}`,
      "",
      "## Open / Partially Answered Questions",
      ...(openQuestions.length === 0
        ? ["- None recorded."]
        : openQuestions.map(
            (q) =>
              `- **[${q.status.toUpperCase()} · ${q.priority}]** ${q.question}${q.answerSummary ? ` — _Current notes:_ ${q.answerSummary}` : ""}`,
          )),
      "",
      "## Disputed, Inconclusive, Unverified, or Unavailable Items",
      ...(disputedOrUnverified.length === 0
        ? ["- None recorded."]
        : disputedOrUnverified.map(
            (f) =>
              `- **[${f.canonicalId ?? f.id}@r${f.revisionNumber ?? 1} · ${f.kind} · ${f.evidenceState} · ${f.criticality}]** ${f.statement}${f.evaluatorNote ? ` _(Evaluator: ${f.evaluatorNote})_` : ""}`,
          )),
      "",
    ];
    await writeConfinedArtifact({
      artifactDir: session.artifactDir,
      relativePath: "UNRESOLVED_QUESTIONS.md",
      content: unresolvedLines.join("\n"),
    });
  }

  // 3. Generic Execution Summary (EXECUTION_SUMMARY.md) — rendered for ALL workloads
  const latestVer = verifications[0];
  const totalInferenceMs = iterations.reduce((acc, it) => acc + (it.inferenceDurationMs ?? 0), 0);
  const totalToolMs = iterations.reduce((acc, it) => acc + (it.toolDurationMs ?? 0), 0);
  const totalRetrievalMs = iterations.reduce((acc, it) => acc + (it.retrievalDurationMs ?? 0), 0);
  const totalVerificationMs = iterations.reduce(
    (acc, it) => acc + (it.verificationDurationMs ?? 0),
    0,
  );
  const peakRssBytes = iterations.reduce((acc, it) => Math.max(acc, it.peakRssBytes ?? 0), 0);
  const totalCacheHits = verifications.reduce((acc, v) => acc + (v.cacheHits ?? 0), 0);
  const totalCacheMisses = verifications.reduce((acc, v) => acc + (v.cacheMisses ?? 0), 0);
  const totalCompactions = iterations.reduce(
    (acc, it) => acc + (it.contextTelemetry?.compactionsCount ?? 0),
    0,
  );
  const totalRotations = iterations.reduce(
    (acc, it) => acc + (it.contextTelemetry?.rotationsCount ?? 0),
    0,
  );
  const latestHw = iterations.toReversed().find((it) => it.hardwareTelemetry)?.hardwareTelemetry;
  const latestCtx = iterations.toReversed().find((it) => it.contextTelemetry)?.contextTelemetry;
  const fmtBytes = (b: number | null | undefined): string =>
    typeof b === "number" && b > 0 ? `${(b / (1024 * 1024)).toFixed(1)} MiB` : "unavailable";
  const dims = latestVer?.dimensions ?? null;

  const execLines = [
    `# Execution Summary — ${session.title}`,
    "",
    `- **Session ID:** \`${session.id}\``,
    `- **Status / Termination Reason:** \`${session.status}\`${session.statusReason ? ` (${session.statusReason})` : ""}`,
    `- **Task Kind / Time Mode / Execution Mode:** \`${session.taskKind}\` / \`${session.timeMode}\` / \`${session.config.executionMode ?? "default"}\``,
    `- **Execution Policy / Harness:** \`${session.executionPolicy}\` / \`${session.config.harnessId}\``,
    `- **Executor Model & Endpoint:** \`${session.config.model}\` via \`${session.config.serverId}\` (\`${session.config.approvedEndpointUrl}\`)`,
    `- **Auxiliary Evaluator Model:** ${
      session.config.executionMode === "solo"
        ? "None (solo pinned-model execution)"
        : session.config.verification.enableEvidenceVerifier ||
            session.config.verification.enableRubricVerifier
          ? `\`${session.config.evaluatorModel ?? session.config.model}\` (${
              session.config.evaluatorModel &&
              session.config.evaluatorModel !== session.config.model
                ? "independent_local_model"
                : "same_model_isolated"
            })`
          : "None (deterministic verification only)"
    }`,
    `- **Started:** ${session.startedAt}`,
    `- **Deadline:** ${session.deadlineAt} (${session.config.budget.deadlineAccounting})`,
    `- **Completed:** ${session.completedAt ?? "In progress"}`,
    `- **Iterations:** ${session.currentIteration} / ${session.config.budget.maxIterations}`,
    `- **Tokens (Measured):** ${session.totalInputTokens} in / ${session.totalOutputTokens} out`,
    `- **Durations (Measured):** inference=${totalInferenceMs}ms, tools=${totalToolMs}ms, retrieval=${totalRetrievalMs}ms, verification=${totalVerificationMs}ms`,
    `- **Context Management:** compactions=${totalCompactions}, rotations=${totalRotations}, servedContext=${latestCtx?.servedContextWindow ?? "unavailable"}, advertisedContext=${latestCtx?.advertisedContextWindow ?? "unavailable"}`,
    `- **Verdict Cache:** ${totalCacheHits} hit(s) / ${totalCacheMisses} miss(es)`,
    `- **External AI Spend:** \$${(session.externalSpendMicros / 1_000_000).toFixed(4)}`,
    `- **Search/Retrieval Cost:** \$${(session.searchCostMicros / 1_000_000).toFixed(4)}`,
    "",
    "## Separated Verification Report",
    ...(latestVer
      ? [
          `- **Completion Eligible:** ${latestVer.overallPassed ? "YES" : "NO"}`,
          `- **Artifact Compliance:** ${dims ? `${dims.artifactCompliance.passed ? "PASS" : "FAIL"} (${dims.artifactCompliance.breakdown})` : "see results"}`,
          `- **Evidence Support:** ${dims ? (dims.evidenceSupport.applicable ? `${dims.evidenceSupport.passed ? "PASS" : "FAIL"} (${dims.evidenceSupport.supportedCount}/${dims.evidenceSupport.evaluatedCount} supported, ${dims.evidenceSupport.disputedCount} disputed, ${dims.evidenceSupport.inconclusiveCount} inconclusive — ${dims.evidenceSupport.breakdown})` : "Not applicable for this workload") : "see results"}`,
          `- **Objective Coverage:** ${dims ? `criteria=${dims.objectiveCoverage.criteriaTotal}, tasks=${dims.objectiveCoverage.tasksCompleted}/${dims.objectiveCoverage.tasksTotal}${isResearch ? `, questions=${dims.objectiveCoverage.questionsAnswered}/${dims.objectiveCoverage.questionsTotal}` : ""}` : "unavailable"}`,
          `- **Rubric Evaluation:** ${dims ? (dims.rubricEvaluation.applicable ? `${dims.rubricEvaluation.passed ? "PASS" : "FAIL"} (${dims.rubricEvaluation.score}/${dims.rubricEvaluation.threshold}, model=${dims.rubricEvaluation.evaluatorModel ?? "n/a"}, independence=${dims.rubricEvaluation.independence ?? "n/a"}) — ${dims.rubricEvaluation.breakdown}` : "Not enabled") : "Not enabled"}`,
          `- **Hard Failures (${latestVer.hardFailReasons.length}):** ${latestVer.hardFailReasons.length === 0 ? "None" : latestVer.hardFailReasons.join(" | ")}`,
          `- **Secondary Aggregate Indicator:** ${latestVer.aggregateScore ?? "n/a"} (informational only; structural compliance is NOT equivalent to substantive quality)`,
        ]
      : ["- No verification executed yet."]),
    "",
    "## Separated Hardware & Resource Telemetry (Measured vs. Unavailable)",
    `- **Runtime Engine:** \`${latestHw?.runtimeEngine ?? "unavailable"}\``,
    `- **Workshop Process RSS (Measured):** ${fmtBytes(peakRssBytes)} (Workshop Node process only — NOT inference runtime memory)`,
    `- **Inference Runtime Memory:** ${fmtBytes(latestHw?.inferenceRuntimeMemoryBytes)}`,
    `- **Loaded Model Memory / VRAM:** ${fmtBytes(latestHw?.loadedModelMemoryBytes)} / ${fmtBytes(latestHw?.loadedModelVramBytes)}`,
    `- **KV Cache Estimate:** ${fmtBytes(latestHw?.kvCacheEstimatedBytes)}`,
    `- **System Memory Pressure / Swap Used:** \`${latestHw?.systemMemoryPressure ?? "unknown"}\` / ${fmtBytes(latestHw?.swapUsedBytes)}`,
    `- **Thermal / Battery State:** \`${latestHw?.thermalState ?? "unknown"}\` / ${latestHw?.batteryOnBattery === null || latestHw?.batteryOnBattery === undefined ? "unavailable" : `${latestHw.batteryOnBattery ? "battery" : "AC"} (${latestHw.batteryPercent ?? "?"}%)`}`,
    "",
    "## Objective",
    session.objective,
    "",
    "## Steered Constraints",
    ...(session.steeredConstraints.length === 0
      ? ["- None."]
      : session.steeredConstraints.map((c) => `- [Iter ${c.iteration}] ${c.text}`)),
    "",
    "## Tasks",
    ...(tasks.length === 0
      ? ["- None."]
      : tasks.map(
          (t) =>
            `- [${t.status === "completed" ? "x" : " "}] (${t.status}) **${t.title}**${t.outcomeSummary ? `: ${t.outcomeSummary}` : ""}`,
        )),
    ...(isResearch || findings.length > 0
      ? [
          "",
          "## Finding Lifecycle & Evidence Breakdown",
          `- **Current Active/Resolved/Disputed Revisions:** ${currentFindings.length} (active=${currentFindings.filter((f) => (f.lifecycleStatus ?? "active") === "active").length}, resolved=${currentFindings.filter((f) => f.lifecycleStatus === "resolved").length}, disputed=${currentFindings.filter((f) => f.lifecycleStatus === "disputed").length})`,
          `- **Historical Revisions Preserved:** superseded=${supersededFindings.length}, retracted=${retractedFindings.length}`,
          ...(
            [
              "corroborated",
              "supported",
              "evidence_matched",
              "source_registered",
              "disputed",
              "inconclusive",
              "unverified",
            ] as const
          ).map(
            (state) =>
              `- \`${state}\` (current): ${currentFindings.filter((f) => f.evidenceState === state).length}`,
          ),
        ]
      : []),
    "",
    "## Iteration History & Context Efficiency",
    "| # | Phase | End Reason | Obj. Adv | Tools | In/Out Tok | Repeated Est | Cached | Comp/Rot | TTFT (ms) | Decode (tok/s) | Inf (ms) | Ver (ms) |",
    "|---:|---|---|---|---:|---|---:|---:|---|---:|---:|---:|---:|",
    ...iterations.map((it) => {
      const d = it.progressDelta;
      const c = it.contextTelemetry;
      return `| ${it.iterationNumber} | ${it.pacingPhase} | ${it.endReason ?? "running"} | ${d?.objectiveAdvanced ? "YES" : "no"} | ${it.toolCallsCount} | ${it.inputTokens}/${it.outputTokens} | ${c?.repeatedInputTokensEst ?? "-"} | ${c?.cachedPromptTokens ?? "n/a"} | ${c ? `${c.compactionsCount}/${c.rotationsCount}` : "-"} | ${c?.ttftMs ?? "n/a"} | ${c?.decodeTokensPerSec ?? "n/a"} | ${it.inferenceDurationMs ?? 0} | ${it.verificationDurationMs ?? 0} |`;
    }),
    "",
  ];
  await writeConfinedArtifact({
    artifactDir: session.artifactDir,
    relativePath: "EXECUTION_SUMMARY.md",
    content: execLines.join("\n"),
  });

  // 4. Compact SQLite state snapshot JSON for deterministic audit/inspection
  await writeConfinedArtifact({
    artifactDir: session.artifactDir,
    relativePath: "STATE_SNAPSHOT.json",
    content: JSON.stringify(
      {
        session: input.detail.session,
        tasksCount: tasks.length,
        verificationsCount: verifications.length,
        latestVerificationDimensions: dims,
        telemetry: {
          totalInferenceMs,
          totalToolMs,
          totalRetrievalMs,
          totalVerificationMs,
          workshopProcessPeakRssBytes: peakRssBytes,
          totalCacheHits,
          totalCacheMisses,
          totalCompactions,
          totalRotations,
          latestContextTelemetry: latestCtx ?? null,
          latestHardwareTelemetry: latestHw ?? null,
        },
        ...(isResearch || sources.length > 0 || findings.length > 0
          ? {
              questionsCount: questions.length,
              sourcesCount: sources.length,
              passagesCount: input.passages.length,
              findingsTotalRevisions: findings.length,
              findingsCurrentCount: currentFindings.length,
              findingsSupersededCount: supersededFindings.length,
              findingsRetractedCount: retractedFindings.length,
            }
          : {}),
      },
      null,
      2,
    ),
  });
}
