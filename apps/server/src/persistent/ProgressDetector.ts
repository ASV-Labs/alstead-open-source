/**
 * ProgressDetector — separates Activity, Evidence Acquisition, and Objective Advancement.
 *
 * Anti-gaming invariants:
 * - Tool calls / tokens alone = Activity (does NOT reset stagnation).
 * - A unique URL or content hash alone = NOT objective advancement unless it yields relevant
 *   passages tied to an open question or acceptance criterion.
 * - Rewording or reclassifying existing findings without new linked evidence passages does NOT
 *   advance the objective or reset `objectiveStagnationStreak`.
 * - Tracks `iterationNoProgressStreak` and `objectiveStagnationStreak` independently.
 *
 * @module persistent/ProgressDetector
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import type {
  PersistentFindingRecord,
  PersistentPassageRecord,
  PersistentProgressDelta,
  PersistentQuestionItem,
  PersistentSourceRecord,
  PersistentTaskKind,
  PersistentTaskRecord,
} from "@alstead/contracts";

export interface ProgressSnapshot {
  readonly taskKind?: PersistentTaskKind | undefined;
  readonly tasks?: ReadonlyArray<PersistentTaskRecord> | undefined;
  readonly sources: ReadonlyArray<PersistentSourceRecord>;
  readonly passages: ReadonlyArray<PersistentPassageRecord>;
  readonly findings: ReadonlyArray<PersistentFindingRecord>;
  readonly questions: ReadonlyArray<PersistentQuestionItem>;
  readonly deliverableHashes: Readonly<Record<string, string>>;
  readonly deliverableSizes?: Readonly<Record<string, number>> | undefined;
  readonly bestVerificationScore: number | null;
}

export interface IterationToolAction {
  readonly name: string;
  readonly argsSummary: string;
}

/** Deterministic fingerprint of an iteration's tool actions to detect repeated-action loops. */
export function computeActionFingerprint(actions: ReadonlyArray<IterationToolAction>): string {
  const normalized = actions
    .map(
      (a) => `${a.name}:${a.argsSummary.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 180)}`,
    )
    .toSorted()
    .join("|");
  return NodeCrypto.createHash("sha256")
    .update(normalized || "no_actions")
    .digest("hex")
    .slice(0, 16);
}

function normalizedStatementWords(text: string): ReadonlySet<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4),
  );
}

/** Returns true if `a` and `b` are > 0.85 Jaccard word overlap (superficial rewording). */
export function isSuperficialRewording(a: string, b: string): boolean {
  const setA = normalizedStatementWords(a);
  const setB = normalizedStatementWords(b);
  if (setA.size === 0 || setB.size === 0) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 && intersection / union >= 0.85;
}

function passageMatchesAnyQuestionOrCriterion(
  passageText: string,
  openQuestions: ReadonlyArray<PersistentQuestionItem>,
  acceptanceCriteria: ReadonlyArray<string>,
): boolean {
  const targets = [
    ...openQuestions.filter((q) => q.status !== "answered").map((q) => q.question),
    ...acceptanceCriteria,
  ];
  if (targets.length === 0) return true;
  const lower = passageText.toLowerCase();
  const targetWords = new Set(
    targets
      .flatMap((t) =>
        t
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/),
      )
      .filter((w) => w.length >= 4),
  );
  let hits = 0;
  for (const w of targetWords) {
    if (lower.includes(w)) {
      hits += 1;
      if (hits >= 2) return true;
    }
  }
  return false;
}

export function evaluateIterationProgress(input: {
  readonly before: ProgressSnapshot;
  readonly after: ProgressSnapshot;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  readonly toolCallsCount: number;
  readonly outputTokens: number;
  readonly currentActionFingerprint: string;
  readonly recentActionFingerprints: ReadonlyArray<string>;
}): {
  readonly delta: PersistentProgressDelta;
  readonly repeatedActionLoop: boolean;
} {
  const reasons: Array<string> = [];
  const activityOccurred = input.toolCallsCount > 0 || input.outputTokens > 0;
  const repeatedActionLoop =
    input.toolCallsCount > 0 &&
    input.recentActionFingerprints.slice(-2).includes(input.currentActionFingerprint);

  // 1. Evidence Acquisition: count ONLY new non-duplicate, available sources whose passages match
  //    an outstanding question or acceptance criterion.
  const beforeSourceKeys = new Set(input.before.sources.map((s) => s.sourceKey));
  const beforePassageIds = new Set(input.before.passages.map((p) => p.id));

  const newPassages = input.after.passages.filter((p) => !beforePassageIds.has(p.id));
  const relevantNewPassages = newPassages.filter((p) =>
    passageMatchesAnyQuestionOrCriterion(p.text, input.before.questions, input.acceptanceCriteria),
  );
  const relevantNewSourceKeys = new Set(relevantNewPassages.map((p) => p.sourceKey));
  const newRelevantSources = input.after.sources.filter(
    (s) =>
      !beforeSourceKeys.has(s.sourceKey) &&
      s.availability === "available" &&
      s.duplicateOfSourceKey === null &&
      relevantNewSourceKeys.has(s.sourceKey),
  ).length;

  const evidenceAcquired = newRelevantSources > 0 || relevantNewPassages.length > 0;
  if (evidenceAcquired) {
    reasons.push(
      `Acquired ${newRelevantSources} relevant source(s) and ${relevantNewPassages.length} matching passage(s).`,
    );
  }

  // 2. Objective Advancement: claims genuinely backed by new passages, questions answered,
  //    contradictions investigated, hypotheses rejected with evidence, deliverables substantively
  //    updated, or verification score improved.
  const beforeFindingById = new Map(input.before.findings.map((f) => [f.id, f]));
  let claimsSupported = 0;
  let contradictionsInvestigated = 0;
  let hypothesesRejected = 0;

  for (const finding of input.after.findings) {
    const prev = beforeFindingById.get(finding.id);
    const hasNewEvidenceLink =
      finding.supportingPassageIds.length > 0 &&
      (prev === undefined ||
        finding.supportingPassageIds.some((pid) => !prev.supportingPassageIds.includes(pid)));

    const isRewordedDuplicate =
      prev === undefined &&
      input.before.findings.some((old) => isSuperficialRewording(old.statement, finding.statement));

    if (finding.kind === "contradiction") {
      if (
        (prev === undefined &&
          !isRewordedDuplicate &&
          finding.contradictingSourceKeys.length > 0) ||
        (prev !== undefined &&
          finding.contradictingSourceKeys.length > prev.contradictingSourceKeys.length)
      ) {
        contradictionsInvestigated += 1;
      }
      continue;
    }

    if (finding.kind === "rejected_hypothesis") {
      if (prev === undefined && !isRewordedDuplicate && finding.supportingSourceKeys.length > 0) {
        hypothesesRejected += 1;
      }
      continue;
    }

    // Supported / evidence-matched claim tied to at least one question or evidence passage
    const advancedState =
      finding.evidenceState === "evidence_matched" ||
      finding.evidenceState === "supported" ||
      finding.evidenceState === "corroborated";

    if (
      advancedState &&
      hasNewEvidenceLink &&
      !isRewordedDuplicate &&
      (finding.questionIds.length > 0 || input.before.questions.length === 0)
    ) {
      claimsSupported += 1;
    }
  }

  const beforeQuestionById = new Map(input.before.questions.map((q) => [q.id, q]));
  let questionsAnswered = 0;
  for (const q of input.after.questions) {
    const prev = beforeQuestionById.get(q.id);
    const rank = (s: PersistentQuestionItem["status"]) =>
      s === "open" ? 0 : s === "partially_answered" ? 1 : s === "answered" ? 2 : 1;
    if (
      prev !== undefined &&
      rank(q.status) > rank(prev.status) &&
      q.supportingFindingIds.length > 0
    ) {
      questionsAnswered += 1;
    }
  }

  let deliverablesUpdated = 0;
  for (const [path, hash] of Object.entries(input.after.deliverableHashes)) {
    const prevHash = input.before.deliverableHashes[path];
    if (prevHash === hash) continue;
    // Newly created deliverables or actual Git worktree code diffs always count.
    if (prevHash === undefined || path === "__worktree_diff__") {
      deliverablesUpdated += 1;
      continue;
    }
    // Guard against superficial rewrites or destructive shrinks of existing reports gaming stagnation:
    // if byte sizes are supplied for an existing Markdown report, require meaningful net addition (>= 120 bytes).
    const beforeSize = input.before.deliverableSizes?.[path];
    const afterSize = input.after.deliverableSizes?.[path];
    if (
      path.toLowerCase().endsWith(".md") &&
      typeof beforeSize === "number" &&
      typeof afterSize === "number" &&
      beforeSize > 0
    ) {
      if (afterSize - beforeSize >= 120) {
        deliverablesUpdated += 1;
      } else {
        reasons.push(
          `Ignored non-additive rewrite of ${path} (${beforeSize}B -> ${afterSize}B) for stagnation reset.`,
        );
      }
    } else {
      deliverablesUpdated += 1;
    }
  }

  // Generic task progression (works for non-research workloads too!)
  const beforeTaskById = new Map((input.before.tasks ?? []).map((t) => [t.id, t]));
  let tasksCompleted = 0;
  for (const t of input.after.tasks ?? []) {
    const prev = beforeTaskById.get(t.id);
    if (t.status === "completed" && prev?.status !== "completed") {
      tasksCompleted += 1;
    }
  }

  const verificationScoreDelta =
    input.after.bestVerificationScore !== null && input.before.bestVerificationScore !== null
      ? Number((input.after.bestVerificationScore - input.before.bestVerificationScore).toFixed(2))
      : input.after.bestVerificationScore !== null
        ? input.after.bestVerificationScore
        : 0;

  if (tasksCompleted > 0) reasons.push(`Completed ${tasksCompleted} task milestone(s).`);
  if (claimsSupported > 0)
    reasons.push(`Matched/supported ${claimsSupported} claim(s) with evidence.`);
  if (questionsAnswered > 0) reasons.push(`Advanced ${questionsAnswered} research question(s).`);
  if (contradictionsInvestigated > 0) {
    reasons.push(`Investigated ${contradictionsInvestigated} contradiction(s).`);
  }
  if (hypothesesRejected > 0)
    reasons.push(`Rejected ${hypothesesRejected} hypothesis(es) with evidence.`);
  if (deliverablesUpdated > 0) reasons.push(`Updated ${deliverablesUpdated} deliverable file(s).`);
  if (verificationScoreDelta >= 3) {
    reasons.push(`Verification score improved by +${verificationScoreDelta}.`);
  }
  if (repeatedActionLoop) {
    reasons.push("Detected repeated tool-action fingerprint across consecutive iterations.");
  }

  const isResearchTask = (input.after.taskKind ?? "research") === "research";
  const objectiveAdvanced =
    !repeatedActionLoop &&
    (tasksCompleted > 0 ||
      claimsSupported > 0 ||
      questionsAnswered > 0 ||
      contradictionsInvestigated > 0 ||
      hypothesesRejected > 0 ||
      verificationScoreDelta >= 3 ||
      (deliverablesUpdated > 0 && (!isResearchTask || claimsSupported > 0 || evidenceAcquired)));

  if (!objectiveAdvanced && reasons.length === 0) {
    reasons.push(
      activityOccurred
        ? "Activity occurred without advancing an open question, supported claim, or deliverable."
        : "No substantive activity recorded.",
    );
  }

  return {
    delta: {
      activityOccurred,
      evidenceAcquired,
      objectiveAdvanced,
      newRelevantSources,
      newRelevantPassages: relevantNewPassages.length,
      claimsSupported,
      questionsAnswered,
      contradictionsInvestigated,
      hypothesesRejected,
      deliverablesUpdated,
      verificationScoreDelta,
      reasons,
    },
    repeatedActionLoop,
  };
}
