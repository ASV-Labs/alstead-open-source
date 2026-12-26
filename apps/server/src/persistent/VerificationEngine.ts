/**
 * VerificationEngine — Modular Verification for Persistent Mode (Phase 1A).
 *
 * Core Principles:
 * - Separates citation integrity (`source_registered`, `evidence_matched`) from actual claim
 *   support (`supported`, `corroborated`, `disputed`, `inconclusive`).
 * - Executors can NEVER self-approve findings; every critical claim is checked against its linked
 *   passages (no sampling of critical claims!).
 * - Anti-bypass deliverable scan catches material factual/pricing/opportunity claims in final
 *   Markdown deliverables that lack citations or were omitted/misclassified in structured memory.
 * - An aggregate score CANNOT override unsupported critical claims, unregistered citations, or
 *   missing required deliverables (`hardFail: true`).
 * - Honest scope: does NOT claim mathematical proof of truth or zero-hallucination guarantees;
 *   explicitly records evaluator model and independence level.
 *
 * @module persistent/VerificationEngine
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import type {
  PersistentDeliverableSpec,
  PersistentEvaluatorIndependence,
  PersistentEvidenceState,
  PersistentFindingRecord,
  PersistentPassageRecord,
  PersistentRubricCriterion,
  PersistentSessionDetail,
  PersistentVerificationDimensions,
  PersistentVerificationFeedbackMode,
  PersistentVerifierFailure,
  PersistentVerifierResult,
} from "@alstead/contracts";

import { resolveConfinedPath } from "./PersistentProjection.ts";

export const CLAIM_EVALUATION_PROMPT_VERSION = "v2.0";
export const RUBRIC_EVALUATION_PROMPT_VERSION = "v1.0";
export const VERIFICATION_POLICY_VERSION = "v2.1";

export interface RubricCriterionScore {
  readonly name: string;
  readonly weight: number;
  readonly score: number;
  readonly rationale: string;
}

export interface RubricEvaluationOutput {
  readonly criterionScores: ReadonlyArray<RubricCriterionScore>;
  readonly actionableFeedback: ReadonlyArray<string>;
}

export interface RubricEvaluatorFn {
  readonly independence: PersistentEvaluatorIndependence;
  readonly evaluatorModel: string;
  readonly evaluatorModelVersion?: string | undefined;
  readonly promptVersion?: string | undefined;
  readonly evaluateRubric: (input: {
    readonly objective: string;
    readonly acceptanceCriteria: ReadonlyArray<string>;
    readonly deliverables: ReadonlyArray<{
      readonly relativePath: string;
      readonly content: string;
    }>;
    readonly criteria: ReadonlyArray<PersistentRubricCriterion>;
    readonly signal?: AbortSignal;
  }) => Promise<RubricEvaluationOutput>;
}

export interface ClaimEvaluationOutput {
  readonly claimId: string;
  readonly verdict: Extract<
    PersistentEvidenceState,
    "supported" | "corroborated" | "disputed" | "inconclusive"
  >;
  readonly rationale: string;
}

export interface ClaimEvaluatorFn {
  readonly independence: PersistentEvaluatorIndependence;
  readonly evaluatorModel: string;
  readonly evaluatorModelVersion?: string | undefined;
  readonly promptVersion?: string | undefined;
  readonly evaluateClaim: (input: {
    readonly claim: PersistentFindingRecord;
    readonly linkedPassages: ReadonlyArray<PersistentPassageRecord>;
    readonly contradictingPassages: ReadonlyArray<PersistentPassageRecord>;
    readonly signal?: AbortSignal;
  }) => Promise<ClaimEvaluationOutput>;
}

export interface VerdictCacheAdapter {
  readonly get: (cacheKey: string) => Promise<{
    readonly verdict: "supported" | "disputed" | "inconclusive";
    readonly rationale: string;
    readonly independence: PersistentEvaluatorIndependence;
  } | null>;
  readonly put: (input: {
    readonly cacheKey: string;
    readonly findingCanonicalId: string;
    readonly evaluatorModel: string;
    readonly evaluatorModelVersion: string;
    readonly promptVersion: string;
    readonly policyVersion: string;
    readonly verdict: "supported" | "disputed" | "inconclusive";
    readonly rationale: string;
    readonly independence: PersistentEvaluatorIndependence;
  }) => Promise<void>;
}

function sha256Hex(text: string): string {
  return NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Deterministic SHA-256 verdict cache fingerprint covering all 6 invalidation inputs:
 * 1. Normalized finding statement
 * 2. Sorted supporting passage content hashes
 * 3. Relevant contradictory evidence hashes (passages + active contradiction statements)
 * 4. Evaluator model identity & version
 * 5. Evaluation prompt version
 * 6. Verification policy version
 */
export function computeVerdictCacheKey(input: {
  readonly statement: string;
  readonly linkedPassages: ReadonlyArray<PersistentPassageRecord>;
  readonly contradictingPassages: ReadonlyArray<PersistentPassageRecord>;
  readonly relevantContradictionStatements: ReadonlyArray<string>;
  readonly evaluatorModel: string;
  readonly evaluatorModelVersion: string;
  readonly promptVersion: string;
  readonly policyVersion: string;
}): string {
  const normalizedStatement = input.statement.trim().toLowerCase().replace(/\s+/g, " ");
  const supportingHashes = input.linkedPassages
    .map((p) => sha256Hex(`${p.sourceKey}:${p.text.trim()}`))
    .toSorted();
  const contraPassageHashes = input.contradictingPassages
    .map((p) => sha256Hex(`contra_p:${p.sourceKey}:${p.text.trim()}`))
    .toSorted();
  const contraStmtHashes = input.relevantContradictionStatements
    .map((s) => sha256Hex(`contra_s:${s.trim().toLowerCase().replace(/\s+/g, " ")}`))
    .toSorted();

  const payload = JSON.stringify({
    statement: normalizedStatement,
    supportingHashes,
    contraPassageHashes,
    contraStmtHashes,
    evaluatorModel: input.evaluatorModel,
    evaluatorModelVersion: input.evaluatorModelVersion,
    promptVersion: input.promptVersion,
    policyVersion: input.policyVersion,
  });
  return sha256Hex(payload);
}

const CITATION_GROUP_RE = /\[((?:S\d+)(?:\s*,\s*S\d+)*)\]/g;

function extractCitedSourceKeys(text: string): ReadonlyArray<string> {
  const keys: Array<string> = [];
  CITATION_GROUP_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CITATION_GROUP_RE.exec(text)) !== null) {
    for (const part of match[1]!.split(",")) {
      const k = part.trim();
      if (/^S\d+$/.test(k)) keys.push(k);
    }
  }
  return keys;
}

/**
 * 1. ArtifactVerifier — checks required deliverables exist inside confined `artifactDir`,
 *    meet minimum byte size, and include required Markdown headings.
 */
export async function runArtifactVerifier(input: {
  readonly artifactDir: string;
  readonly deliverables: ReadonlyArray<PersistentDeliverableSpec>;
  readonly feedbackMode?: PersistentVerificationFeedbackMode | undefined;
}): Promise<{
  readonly result: PersistentVerifierResult;
  readonly deliverableTexts: ReadonlyMap<string, string>;
}> {
  const feedbackMode: PersistentVerificationFeedbackMode = input.feedbackMode ?? "prescriptive";
  const startedAt = Date.now();
  const failures: Array<PersistentVerifierFailure> = [];
  const deliverableTexts = new Map<string, string>();

  for (const spec of input.deliverables) {
    const resolved = await resolveConfinedPath(input.artifactDir, spec.relativePath);
    if (!resolved.ok) {
      failures.push({
        code: "INVALID_DELIVERABLE_PATH",
        hardFail: true,
        message: `Deliverable "${spec.relativePath}" failed path confinement: ${resolved.error}`,
        remediation: `Write deliverable "${spec.relativePath}" as a clean relative path inside the session artifact directory.`,
      });
      continue;
    }

    let text: string;
    try {
      text = await NodeFSP.readFile(resolved.fullPath, "utf8");
    } catch {
      failures.push({
        code: "MISSING_DELIVERABLE",
        hardFail: true,
        message: `Required deliverable "${spec.relativePath}" is missing.`,
        remediation: `Create "${spec.relativePath}" using artifact_write before requesting completion.`,
      });
      continue;
    }

    deliverableTexts.set(spec.relativePath, text);
    const minBytes = spec.minBytes ?? 100;
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen < minBytes) {
      failures.push({
        code: "DELIVERABLE_TOO_SHORT",
        hardFail: true,
        message: `Deliverable "${spec.relativePath}" is ${byteLen} bytes (minimum required: ${minBytes} bytes).`,
        remediation: `Expand "${spec.relativePath}" with substantive, evidence-backed content.`,
      });
    }

    if (spec.requiredHeadings && spec.requiredHeadings.length > 0) {
      const lowerText = text.toLowerCase();
      for (const heading of spec.requiredHeadings) {
        if (!lowerText.includes(heading.toLowerCase())) {
          failures.push({
            code: "MISSING_REQUIRED_SECTION",
            hardFail: true,
            message: `Deliverable "${spec.relativePath}" is missing required section "${heading}".`,
            remediation: `Add a dedicated "${heading}" section to "${spec.relativePath}".`,
          });
        }
      }
    }

    if (spec.mustBeValidJson || (spec.jsonRequiredKeys && spec.jsonRequiredKeys.length > 0)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        failures.push({
          code: "INVALID_JSON_DELIVERABLE",
          hardFail: true,
          message: `Deliverable "${spec.relativePath}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
          remediation: `Write valid JSON to "${spec.relativePath}" using artifact_write.`,
        });
        parsed = null;
      }
      if (parsed !== null && spec.jsonRequiredKeys && spec.jsonRequiredKeys.length > 0) {
        if (typeof parsed !== "object" || Array.isArray(parsed)) {
          failures.push({
            code: "JSON_OBJECT_REQUIRED",
            hardFail: true,
            message: `Deliverable "${spec.relativePath}" must be a JSON object containing required keys [${spec.jsonRequiredKeys.join(", ")}].`,
            remediation: `Format "${spec.relativePath}" as a top-level JSON object with the required keys.`,
          });
        } else {
          const obj = parsed as Record<string, unknown>;
          for (const key of spec.jsonRequiredKeys) {
            if (!(key in obj) || obj[key] === null || obj[key] === undefined) {
              failures.push({
                code: "MISSING_JSON_KEY",
                hardFail: true,
                message: `JSON deliverable "${spec.relativePath}" is missing required key "${key}".`,
                remediation: `Include non-null key "${key}" in "${spec.relativePath}".`,
              });
            }
          }
        }
      }
    }

    if (spec.requiredSubstrings && spec.requiredSubstrings.length > 0) {
      let missingInvariantCount = 0;
      for (const needle of spec.requiredSubstrings) {
        if (!text.includes(needle)) {
          missingInvariantCount += 1;
          if (feedbackMode === "prescriptive") {
            failures.push({
              code: "MISSING_REQUIRED_CONTENT",
              hardFail: true,
              message: `Deliverable "${spec.relativePath}" does not include required text "${needle}".`,
              remediation: `Ensure "${spec.relativePath}" includes the verified value/text "${needle}".`,
            });
          }
        }
      }
      if (feedbackMode === "diagnostic" && missingInvariantCount > 0) {
        failures.push({
          code: "CONTENT_INVARIANT_FAILED",
          hardFail: true,
          message: `Deliverable "${spec.relativePath}" failed ${missingInvariantCount} required value/content invariant check(s) against the specification.`,
          remediation: `Re-verify all computed figures, identifiers, and formatting in "${spec.relativePath}" directly from the approved source inputs.`,
        });
      }
    }

    if (spec.forbiddenSubstrings && spec.forbiddenSubstrings.length > 0) {
      for (const banned of spec.forbiddenSubstrings) {
        if (text.includes(banned)) {
          failures.push({
            code: "FORBIDDEN_CONTENT_PRESENT",
            hardFail: true,
            message: `Deliverable "${spec.relativePath}" still contains forbidden placeholder/text "${banned}".`,
            remediation: `Remove "${banned}" from "${spec.relativePath}" and replace with verified output.`,
          });
        }
      }
    }
  }

  const score = failures.length === 0 ? 100 : Math.max(0, 100 - failures.length * 25);
  return {
    result: {
      verifierKind: "artifact",
      passed: failures.length === 0,
      score,
      threshold: 100,
      scoreBreakdown: `artifact = max(0, 100 - ${failures.length} failures * 25) = ${score}`,
      independence: "deterministic",
      failures,
      durationMs: Math.max(0, Date.now() - startedAt),
    },
    deliverableTexts,
  };
}

/**
 * Scans final deliverable text for material factual/pricing/opportunity sentences that lack
 * `[S#]` citations or explicit assumption/inference/unavailable labeling (anti-bypass check).
 */
export function scanDeliverableForUncitedMaterialClaims(
  text: string,
): ReadonlyArray<{ readonly lineNumber: number; readonly excerpt: string }> {
  const findings: Array<{ readonly lineNumber: number; readonly excerpt: string }> = [];
  const lines = text.split(/\r?\n/);
  let inHighStakesSection = false;
  let inExcludedSection = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.startsWith("#")) {
      const lowerH = line.toLowerCase();
      inExcludedSection =
        /(?:assumption|inference|unavailable|unresolved|open question|methodology|limitation|execution summary)/i.test(
          lowerH,
        );
      inHighStakesSection =
        !inExcludedSection &&
        /(?:executive summary|verified finding|pricing|complaint|opportunity|recommendation|competitor|market|gap)/i.test(
          lowerH,
        );
      continue;
    }
    if (inExcludedSection || line.length < 40) continue;
    if (line.startsWith("|---") || line.startsWith("```") || line.startsWith(">")) continue;

    const hasCitation = extractCitedSourceKeys(line).length > 0;
    const hasExplicitCaveat =
      /\b(?:assumption|inferred|inference|unverified|unavailable|no publicly available|not publicly (?:disclosed|available|listed|found)|disputed|inconclusive|estimate)\b/i.test(
        line,
      );
    if (hasCitation || hasExplicitCaveat) continue;

    // Detect concrete numeric/pricing/market/ranking factual claims without citation
    const looksMaterialFactual =
      /(?:\$\d|\b\d+%\b|\bper\s+(?:month|user|tech|seat|year)\b|\bmost\s+customers\b|\bdominant\b|\bmarket\s+leader\b|\btop\s+complaint\b|\branked\s+#?\d\b)/i.test(
        line,
      ) ||
      (inHighStakesSection &&
        /^[-*]\s+\*\*/.test(line) &&
        /\b(?:charges|costs|pricing|requires|lacks|fails|complains|dominates|offers)\b/i.test(
          line,
        ));

    if (looksMaterialFactual) {
      findings.push({ lineNumber: i + 1, excerpt: line.slice(0, 160) });
      if (findings.length >= 8) break;
    }
  }
  return findings;
}

/**
 * 2. EvidenceVerifier + Full Critical-Claim Evaluation (No Sampling of Critical Claims!).
 */
export async function runEvidenceVerifier(input: {
  readonly detail: PersistentSessionDetail;
  readonly passages: ReadonlyArray<PersistentPassageRecord>;
  readonly deliverableTexts: ReadonlyMap<string, string>;
  readonly claimEvaluator?: ClaimEvaluatorFn | undefined;
  readonly verdictCache?: VerdictCacheAdapter | undefined;
  readonly policyVersion?: string | undefined;
  readonly onClaimEvaluated?: (update: {
    readonly claim: PersistentFindingRecord;
    readonly nextState: PersistentEvidenceState;
    readonly evaluatorNote: string;
    readonly evaluatedBy: string;
  }) => Promise<void>;
  readonly signal?: AbortSignal;
}): Promise<PersistentVerifierResult> {
  const startedAt = Date.now();
  const failures: Array<PersistentVerifierFailure> = [];
  const { session, sources, findings } = input.detail;
  const policy = session.config.verification;
  const policyVersion = input.policyVersion ?? VERIFICATION_POLICY_VERSION;
  let cacheHits = 0;
  let cacheMisses = 0;

  const sourceByKey = new Map(sources.map((s) => [s.sourceKey, s]));
  const passageById = new Map(input.passages.map((p) => [p.id, p]));
  const passagesBySourceKey = new Map<string, Array<PersistentPassageRecord>>();
  for (const p of input.passages) {
    const arr = passagesBySourceKey.get(p.sourceKey) ?? [];
    arr.push(p);
    passagesBySourceKey.set(p.sourceKey, arr);
  }

  // A. Minimum distinct available sources & domains
  const availableSources = sources.filter(
    (s) => s.availability === "available" && s.duplicateOfSourceKey === null,
  );
  const distinctDomains = new Set(
    availableSources.map((s) => s.domain).filter((d): d is string => Boolean(d)),
  );
  const minSources = policy.minDistinctSources ?? 0;
  const minDomains = policy.minDistinctDomains ?? 0;

  if (availableSources.length < minSources) {
    failures.push({
      code: "INSUFFICIENT_SOURCES",
      hardFail: true,
      message: `Only ${availableSources.length} distinct available source(s) registered (minimum required: ${minSources}).`,
      remediation: `Use research_search and research_fetch to gather at least ${minSources} distinct credible sources.`,
    });
  }
  if (distinctDomains.size < minDomains) {
    failures.push({
      code: "INSUFFICIENT_DOMAIN_DIVERSITY",
      hardFail: true,
      message: `Only ${distinctDomains.size} distinct source domain(s) registered (minimum required: ${minDomains}).`,
      remediation: `Diversify research across at least ${minDomains} independent domains.`,
    });
  }

  // B. Citation Integrity across all deliverables (separate from claim support!)
  //    Honest disclosures of restricted/unavailable sources inside Limitations/Unresolved sections
  //    do NOT incur soft penalties.
  const citedKeysInDeliverables = new Set<string>();
  for (const [relPath, text] of input.deliverableTexts.entries()) {
    const lines = text.split(/\r?\n/);
    let inLimitationsSection = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed.startsWith("#")) {
        inLimitationsSection =
          /(?:limitation|unavailable|unresolved|restricted|open question|gap)/i.test(trimmed);
        continue;
      }
      const lineDisclosesRestriction =
        inLimitationsSection ||
        /\b(?:restricted|unavailable|paywalled|403|401|not publicly available|blocked|inaccessible)\b/i.test(
          trimmed,
        );
      for (const key of extractCitedSourceKeys(line)) {
        citedKeysInDeliverables.add(key);
        const src = sourceByKey.get(key);
        if (!src) {
          failures.push({
            code: "UNREGISTERED_CITATION",
            hardFail: true,
            message: `Deliverable "${relPath}" line ${i + 1} cites [${key}], which does not exist in the Source Registry.`,
            remediation: `Remove fabricated/unregistered citation [${key}] or fetch and register a real source via research_fetch.`,
          });
        } else if (src.availability !== "available" && !lineDisclosesRestriction) {
          failures.push({
            code: "UNAVAILABLE_SOURCE_CITED",
            hardFail: false,
            message: `Deliverable "${relPath}" line ${i + 1} cites [${key}] whose availability is "${src.availability}" outside a Limitations/restricted disclosure.`,
            remediation: `Move disclosure of [${key}] into a Limitations section or explicitly label it as restricted/unavailable.`,
          });
        }
      }
    }

    // Anti-bypass check: catch uncited material factual claims in deliverables
    const uncitedMaterial = scanDeliverableForUncitedMaterialClaims(text);
    for (const item of uncitedMaterial) {
      failures.push({
        code: "UNCITED_MATERIAL_CLAIM_IN_DELIVERABLE",
        hardFail: true,
        message: `Deliverable "${relPath}" line ${item.lineNumber} contains a material factual/pricing claim without a [S#] citation or explicit assumption/unavailable label: "${item.excerpt}"`,
        remediation: `Either back line ${item.lineNumber} with a registered [S#] citation and structured finding, or explicitly label it as an Assumption/Inference/Unavailable item.`,
      });
    }
  }

  // C. Finding Lifecycle filtering: ONLY current active/disputed/resolved revisions participate
  //    in ordinary completion verification; superseded & retracted revisions remain audited history.
  const activeFindings = findings.filter(
    (f) =>
      f.isCurrent !== false &&
      f.retired !== true &&
      f.lifecycleStatus !== "superseded" &&
      f.lifecycleStatus !== "retracted",
  );

  // Anti-bypass retraction guard: if a previously disputed/inconclusive finding was retracted
  // (and NOT superseded by a resolved/supported revision of the same canonical finding), verify
  // that no active deliverable still asserts that unverified/disputed claim without a caveat!
  const resolvedCanonicalIds = new Set(
    activeFindings
      .filter((f) => f.evidenceState === "supported" || f.evidenceState === "corroborated")
      .map((f) => f.canonicalId ?? f.id),
  );
  const retractedDisputed = findings.filter(
    (f) =>
      (f.lifecycleStatus === "retracted" || f.retired === true) &&
      (f.evidenceState === "disputed" || f.evidenceState === "inconclusive") &&
      !resolvedCanonicalIds.has(f.canonicalId ?? f.id),
  );
  for (const retracted of retractedDisputed) {
    const claimTokens = new Set(
      retracted.statement
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 4),
    );
    if (claimTokens.size < 4) continue;
    for (const [relPath, text] of input.deliverableTexts.entries()) {
      const lines = text.split(/\r?\n/);
      let inDisclosedSection = false;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!.trim();
        if (line.startsWith("#")) {
          inDisclosedSection =
            /(?:contradiction|disputed|limitation|unavailable|unresolved|assumption)/i.test(line);
          continue;
        }
        if (inDisclosedSection || line.length < 30) continue;
        if (
          /\b(?:disputed|inconclusive|unverified|retracted|unavailable|not confirmed|not verified|assumption|inference)\b/i.test(
            line,
          )
        ) {
          continue;
        }
        const lineLower = line.toLowerCase();
        let matchedTokens = 0;
        for (const tok of claimTokens) {
          if (lineLower.includes(tok)) matchedTokens += 1;
        }
        if (matchedTokens / claimTokens.size >= 0.6) {
          failures.push({
            code: "RETRACTED_DISPUTED_CLAIM_STILL_IN_DELIVERABLE",
            hardFail: true,
            claimId: retracted.canonicalId ?? retracted.id,
            message: `Retracted ${retracted.evidenceState} finding ${retracted.canonicalId ?? retracted.id} is still asserted as fact on line ${i + 1} of "${relPath}". Retracting a finding does not bypass verification while the claim remains in deliverables.`,
            remediation: `Remove or accurately qualify line ${i + 1} of "${relPath}" (or revise ${retracted.canonicalId ?? retracted.id} to match verified source passages).`,
          });
          break;
        }
      }
    }
  }

  const activeContradictions = activeFindings.filter(
    (f) => f.kind === "contradiction" || f.kind === "rejected_hypothesis",
  );
  if (policy.requireContradictionCheck) {
    if (activeContradictions.length === 0) {
      failures.push({
        code: "MISSING_CONTRADICTION_INVESTIGATION",
        hardFail: true,
        message:
          "No contradictions or rejected hypotheses were recorded. Active investigation of counter-evidence is required.",
        remediation:
          "Actively search for counter-evidence, incumbent strengths, or reasons proposed opportunities may fail, and record findings with kind='contradiction' or 'rejected_hypothesis'.",
      });
    }
  }

  // D. Evaluate EVERY active factual finding (not just executor-labeled 'critical' claims!)
  //    Prevents executor from bypassing verification by misclassifying material claims as 'normal'.
  const factualFindings = activeFindings.filter((f) => f.kind === "finding");
  if (session.taskKind === "research" && factualFindings.length === 0) {
    failures.push({
      code: "NO_STRUCTURED_FINDINGS",
      hardFail: true,
      message: "No structured research findings were recorded in persistent memory.",
      remediation:
        "Record key findings via persistent_record_finding linked to supportingSourceKeys and supportingPassageIds.",
    });
  }

  // Every factual finding is evaluated against its linked passages (no sampling, no 'normal' bypass!)
  const claimsToEvaluate = factualFindings;
  let supportedOrCorroboratedCount = 0;

  for (const claim of claimsToEvaluate) {
    // 1. Must link to registered available sources
    const validSources = claim.supportingSourceKeys
      .map((k) => sourceByKey.get(k))
      .filter((s): s is NonNullable<typeof s> => s !== undefined && s.availability === "available");
    if (validSources.length === 0) {
      failures.push({
        code: "UNSUPPORTED_CRITICAL_CLAIM",
        hardFail: true,
        claimId: claim.id,
        message: `Critical claim ${claim.id} has no valid available supporting source: "${claim.statement.slice(0, 140)}"`,
        remediation: `Fetch supporting evidence for ${claim.id}, link valid supportingSourceKeys and supportingPassageIds, or reclassify as assumption/unavailable_info.`,
      });
      continue;
    }

    // 2. Must link to actual stored evidence passages (source URL alone does NOT prove support!)
    let linkedPassages = claim.supportingPassageIds
      .map((pid) => passageById.get(pid))
      .filter((p): p is PersistentPassageRecord => p !== undefined);

    if (linkedPassages.length === 0) {
      // Check if source has passages that were not explicitly linked
      failures.push({
        code: "CRITICAL_CLAIM_MISSING_PASSAGE_EVIDENCE",
        hardFail: true,
        claimId: claim.id,
        message: `Critical claim ${claim.id} cites sources [${claim.supportingSourceKeys.join(", ")}] but has no linked evidence passages (URL registration alone does not establish support).`,
        remediation: `Read source passages via persistent_read_memory and re-record ${claim.id} with exact supportingPassageIds.`,
      });
      continue;
    }

    const contradictingPassages = claim.contradictingSourceKeys.flatMap(
      (k) => passagesBySourceKey.get(k) ?? [],
    );

    // 3. Evaluate actual claim support (never trust executor self-approval!)
    //    Use deterministic content-addressed verdict cache when attached.
    if (input.claimEvaluator) {
      const relevantContradictionStatements = activeContradictions
        .filter(
          (c) =>
            c.supportingSourceKeys.some((sk) => claim.supportingSourceKeys.includes(sk)) ||
            c.contradictingSourceKeys.some((sk) => claim.supportingSourceKeys.includes(sk)) ||
            c.questionIds.some((qid) => claim.questionIds.includes(qid)),
        )
        .map((c) => c.statement);

      const evaluatorModelVersion = input.claimEvaluator.evaluatorModelVersion ?? "unspecified";
      const promptVersion = input.claimEvaluator.promptVersion ?? CLAIM_EVALUATION_PROMPT_VERSION;
      const cacheKey = computeVerdictCacheKey({
        statement: claim.statement,
        linkedPassages,
        contradictingPassages,
        relevantContradictionStatements,
        evaluatorModel: input.claimEvaluator.evaluatorModel,
        evaluatorModelVersion,
        promptVersion,
        policyVersion,
      });

      const cached = input.verdictCache ? await input.verdictCache.get(cacheKey) : null;
      let verdict: ClaimEvaluationOutput;
      let evaluatedFromCache = false;
      if (cached) {
        cacheHits += 1;
        evaluatedFromCache = true;
        verdict = {
          claimId: claim.id,
          verdict: cached.verdict,
          rationale: cached.rationale,
        };
      } else {
        cacheMisses += 1;
        verdict = await input.claimEvaluator.evaluateClaim({
          claim,
          linkedPassages,
          contradictingPassages,
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
        if (input.verdictCache) {
          const cacheableVerdict: "supported" | "disputed" | "inconclusive" =
            verdict.verdict === "corroborated" ? "supported" : verdict.verdict;
          await input.verdictCache.put({
            cacheKey,
            findingCanonicalId: claim.canonicalId ?? claim.id,
            evaluatorModel: input.claimEvaluator.evaluatorModel,
            evaluatorModelVersion,
            promptVersion,
            policyVersion,
            verdict: cacheableVerdict,
            rationale: verdict.rationale,
            independence: input.claimEvaluator.independence,
          });
        }
      }

      // Upgrade supported -> corroborated only if >= 2 independent domains support it
      const distinctClaimDomains = new Set(
        validSources.map((s) => s.domain).filter((d): d is string => Boolean(d)),
      );
      const finalState: PersistentEvidenceState =
        verdict.verdict === "supported" && distinctClaimDomains.size >= 2
          ? "corroborated"
          : verdict.verdict;

      if (input.onClaimEvaluated) {
        await input.onClaimEvaluated({
          claim,
          nextState: finalState,
          evaluatorNote: verdict.rationale,
          evaluatedBy: `${input.claimEvaluator.evaluatorModel} (${input.claimEvaluator.independence}${evaluatedFromCache ? ", cached" : ""})`,
        });
      }

      if (finalState === "supported" || finalState === "corroborated") {
        supportedOrCorroboratedCount += 1;
      } else {
        const canonical = claim.canonicalId ?? claim.id;
        failures.push({
          code:
            finalState === "disputed" ? "CRITICAL_CLAIM_DISPUTED" : "CRITICAL_CLAIM_INCONCLUSIVE",
          hardFail: true,
          claimId: canonical,
          message: `Finding ${canonical} (${claim.id}) evaluated as "${finalState}": ${verdict.rationale}`,
          remediation: `Revise canonical finding id='${canonical}' via persistent_record_finding(id='${canonical}', ...) so it strictly matches the quoted passage evidence, OR retract it via persistent_retire_finding(id='${canonical}', reason='...') AND remove/qualify the claim in REPORT.md.`,
        });
      }
    } else {
      // Deterministic lexical passage-overlap sanity check when no LLM evaluator is attached
      const passageBlob = linkedPassages.map((p) => p.text.toLowerCase()).join(" ");
      const keywords = claim.statement
        .toLowerCase()
        .replace(/[^a-z0-9$%\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 4);
      const matched = keywords.filter((w) => passageBlob.includes(w));
      const overlap = keywords.length > 0 ? matched.length / keywords.length : 0;
      if (overlap < 0.25) {
        failures.push({
          code: "CRITICAL_CLAIM_PASSAGE_MISMATCH",
          hardFail: true,
          claimId: claim.id,
          message: `Critical claim ${claim.id} shows low lexical alignment (${Math.round(overlap * 100)}%) with its linked passages.`,
          remediation: `Verify the linked passages actually state "${claim.statement.slice(0, 100)}" and link the exact supporting passage IDs.`,
        });
      } else {
        supportedOrCorroboratedCount += 1;
      }
    }
  }

  if (session.taskKind === "research" && supportedOrCorroboratedCount === 0) {
    failures.push({
      code: "ZERO_SUPPORTED_FINDINGS",
      hardFail: true,
      message:
        "Zero factual findings were independently evaluated as supported or corroborated by linked source passages.",
      remediation:
        "Record factual findings backed by concrete passages from available sources so independent evaluation can verify support.",
    });
  }

  const hardFails = failures.filter((f) => f.hardFail);
  const softWarnings = failures.filter((f) => !f.hardFail);
  const rawScore =
    claimsToEvaluate.length > 0
      ? Math.round((supportedOrCorroboratedCount / claimsToEvaluate.length) * 100)
      : failures.length === 0
        ? 100
        : 50;
  // Penalize non-hard warnings slightly, but hard fails always force passed = false
  const score = Math.max(0, rawScore - softWarnings.length * 5);
  const threshold = policy.rubricPassThreshold ?? 85;
  const scoreBreakdown =
    claimsToEvaluate.length > 0
      ? `evidence = max(0, round(${supportedOrCorroboratedCount}/${claimsToEvaluate.length} * 100) - ${softWarnings.length} warnings * 5) = ${score} (hardFails=${hardFails.length}, cacheHits=${cacheHits}, cacheMisses=${cacheMisses})`
      : `evidence = ${score} (no factual claims evaluated, hardFails=${hardFails.length})`;

  return {
    verifierKind: "evidence",
    passed: hardFails.length === 0 && score >= threshold,
    score,
    threshold,
    scoreBreakdown,
    independence: input.claimEvaluator?.independence ?? "deterministic",
    ...(input.claimEvaluator ? { evaluatorModel: input.claimEvaluator.evaluatorModel } : {}),
    cacheHits,
    cacheMisses,
    failures,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

export const DEFAULT_GENERIC_RUBRIC_CRITERIA: ReadonlyArray<PersistentRubricCriterion> = [
  {
    name: "Accuracy and Fidelity",
    weight: 35,
    description:
      "Outputs accurately reflect inputs/constraints without unsupported claims or arithmetic errors.",
  },
  {
    name: "Completeness",
    weight: 30,
    description:
      "Every acceptance criterion and required deliverable section is substantively addressed.",
  },
  {
    name: "Actionable Quality",
    weight: 20,
    description:
      "Conclusions, recommendations, or transformed outputs are concrete, specific, and usable.",
  },
  {
    name: "Clarity and Structure",
    weight: 15,
    description: "Deliverables are well-structured, concise, and free of placeholders or filler.",
  },
];

/**
 * 3. RubricVerifier — generic, workload-agnostic weighted rubric evaluator.
 *    Does NOT impose research citations or shell commands; works on any deliverable set.
 */
export async function runRubricVerifier(input: {
  readonly detail: PersistentSessionDetail;
  readonly deliverableTexts: ReadonlyMap<string, string>;
  readonly rubricEvaluator: RubricEvaluatorFn;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly result: PersistentVerifierResult;
  readonly criterionScores: ReadonlyArray<RubricCriterionScore>;
}> {
  const startedAt = Date.now();
  const { session } = input.detail;
  const policy = session.config.verification;
  const criteria =
    policy.rubricCriteria && policy.rubricCriteria.length > 0
      ? policy.rubricCriteria
      : DEFAULT_GENERIC_RUBRIC_CRITERIA;
  const threshold = policy.rubricPassThreshold ?? 85;

  const deliverables = [...input.deliverableTexts.entries()].map(([relativePath, content]) => ({
    relativePath,
    content,
  }));

  const evalOut = await input.rubricEvaluator.evaluateRubric({
    objective: session.objective,
    acceptanceCriteria: session.acceptanceCriteria,
    deliverables,
    criteria,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });

  const totalWeight = evalOut.criterionScores.reduce((acc, c) => acc + c.weight, 0);
  const weightedScore =
    totalWeight > 0
      ? Math.round(
          evalOut.criterionScores.reduce((acc, c) => acc + c.score * c.weight, 0) / totalWeight,
        )
      : 0;

  const failures: Array<PersistentVerifierFailure> = [];
  if (weightedScore < threshold) {
    failures.push({
      code: "RUBRIC_BELOW_THRESHOLD",
      hardFail: true,
      message: `Weighted rubric score ${weightedScore}/100 is below threshold ${threshold}/100.`,
      remediation:
        evalOut.actionableFeedback.length > 0
          ? evalOut.actionableFeedback.join(" ")
          : evalOut.criterionScores
              .filter((c) => c.score < threshold)
              .map((c) => `${c.name} (${c.score}/100): ${c.rationale}`)
              .join("; "),
    });
  }
  for (const c of evalOut.criterionScores) {
    if (c.score < 60) {
      failures.push({
        code: "RUBRIC_CRITERION_WEAK",
        hardFail: false,
        criterion: c.name,
        message: `Criterion "${c.name}" scored ${c.score}/100: ${c.rationale}`,
        remediation: `Substantively strengthen "${c.name}" in the deliverables.`,
      });
    }
  }

  const breakdownParts = evalOut.criterionScores.map((c) => `${c.name}=${c.score}(w${c.weight})`);
  return {
    result: {
      verifierKind: "rubric",
      passed: weightedScore >= threshold,
      score: weightedScore,
      threshold,
      scoreBreakdown: `rubric = weighted_mean(${breakdownParts.join(", ")}) = ${weightedScore}/${threshold}`,
      independence: input.rubricEvaluator.independence,
      evaluatorModel: input.rubricEvaluator.evaluatorModel,
      failures,
      durationMs: Math.max(0, Date.now() - startedAt),
    },
    criterionScores: evalOut.criterionScores,
  };
}

/**
 * Builds separated, transparent verification dimensions so artifact compliance, evidence support,
 * objective coverage, rubric evaluation, hard failures, and completion eligibility are NEVER
 * conflated into a single opaque number.
 */
export function buildVerificationDimensions(input: {
  readonly detail: PersistentSessionDetail;
  readonly results: ReadonlyArray<PersistentVerifierResult>;
  readonly rubricCriterionScores: ReadonlyArray<RubricCriterionScore>;
  readonly hardFailReasons: ReadonlyArray<string>;
  readonly overallPassed: boolean;
  readonly secondaryAggregateScore: number | null;
  readonly terminationReason: string | null;
  readonly shellSummary?:
    | {
        readonly checksPassed: number;
        readonly checksTotal: number;
        readonly regressionsDetected: number;
        readonly tamperingDetected: boolean;
      }
    | undefined;
}): PersistentVerificationDimensions {
  const artifact = input.results.find((r) => r.verifierKind === "artifact");
  const shell = input.results.find((r) => r.verifierKind === "shell");
  const evidence = input.results.find((r) => r.verifierKind === "evidence");
  const rubric = input.results.find((r) => r.verifierKind === "rubric");

  const currentFindings = input.detail.findings.filter(
    (f) =>
      f.isCurrent !== false &&
      f.retired !== true &&
      f.lifecycleStatus !== "superseded" &&
      f.lifecycleStatus !== "retracted",
  );
  const factualCurrent = currentFindings.filter((f) => f.kind === "finding");

  return {
    artifactCompliance: {
      passed: artifact ? artifact.passed : true,
      score: artifact?.score ?? null,
      failuresCount: artifact?.failures.length ?? 0,
      breakdown: artifact?.scoreBreakdown ?? "not_run",
    },
    ...(shell !== undefined
      ? {
          shellVerification: {
            applicable: true,
            passed: shell.passed,
            score: shell.score ?? null,
            checksPassed: input.shellSummary?.checksPassed ?? 0,
            checksTotal: input.shellSummary?.checksTotal ?? 0,
            regressionsDetected: input.shellSummary?.regressionsDetected ?? 0,
            tamperingDetected: input.shellSummary?.tamperingDetected ?? false,
            breakdown: shell.scoreBreakdown ?? "shell_run",
          },
        }
      : {}),
    evidenceSupport: {
      applicable: evidence !== undefined,
      passed: evidence ? evidence.passed : null,
      score: evidence?.score ?? null,
      supportedCount: factualCurrent.filter(
        (f) => f.evidenceState === "supported" || f.evidenceState === "corroborated",
      ).length,
      evaluatedCount: factualCurrent.length,
      disputedCount: factualCurrent.filter((f) => f.evidenceState === "disputed").length,
      inconclusiveCount: factualCurrent.filter((f) => f.evidenceState === "inconclusive").length,
      breakdown: evidence?.scoreBreakdown ?? "not_applicable",
    },
    objectiveCoverage: {
      criteriaTotal: input.detail.session.acceptanceCriteria.length,
      tasksCompleted: input.detail.tasks.filter((t) => t.status === "completed").length,
      tasksTotal: input.detail.tasks.length,
      questionsAnswered: input.detail.questions.filter((q) => q.status === "answered").length,
      questionsTotal: input.detail.questions.length,
    },
    rubricEvaluation: {
      applicable: rubric !== undefined,
      passed: rubric ? rubric.passed : null,
      score: rubric?.score ?? null,
      threshold: rubric?.threshold ?? null,
      evaluatorModel: rubric?.evaluatorModel ?? null,
      independence: rubric?.independence ?? null,
      criterionScores: [...input.rubricCriterionScores],
      breakdown: rubric?.scoreBreakdown ?? "not_applicable",
    },
    hardFailures: [...input.hardFailReasons],
    completionEligible: input.overallPassed,
    terminationReason: input.terminationReason,
    secondaryAggregateScore: input.secondaryAggregateScore,
  };
}
