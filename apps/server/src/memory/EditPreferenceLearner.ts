import {
  type EditLearningProposal,
  MemoryHubError,
  type MemoryHubRecordEditSignalInput,
  type MemoryHubRecordEditSignalResult,
  type MemoryHubResolveEditProposalInput,
  type MemoryHubResolveEditProposalResult,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as MemoryHubStore from "./MemoryHubStore.ts";

interface DetectedPreferenceSignal {
  readonly category: "preferences" | "work";
  readonly title: string;
  readonly content: string;
  readonly evidenceSummary: string;
}

function countMatches(text: string, pattern: RegExp): number {
  const matches = text.match(pattern);
  return matches ? matches.length : 0;
}

export function analyzeEditPreferenceSignal(
  input: MemoryHubRecordEditSignalInput,
): DetectedPreferenceSignal | null {
  const orig = input.originalText.trim();
  const edited = input.editedText.trim();
  if (orig.length === 0 || edited.length === 0 || orig === edited) {
    return null;
  }

  const fileSuffix = input.filePath ? ` in ${input.filePath}` : "";

  // 1. TypeScript `interface` -> `type` or vice versa
  const origInterfaces = countMatches(orig, /\binterface\s+[A-Z]\w*/g);
  const editedInterfaces = countMatches(edited, /\binterface\s+[A-Z]\w*/g);
  const origTypes = countMatches(orig, /\btype\s+[A-Z]\w*\s*=/g);
  const editedTypes = countMatches(edited, /\btype\s+[A-Z]\w*\s*=/g);
  if (origInterfaces > editedInterfaces && editedTypes > origTypes) {
    return {
      category: "preferences",
      title: "Prefer TypeScript type aliases over interfaces",
      content:
        "Use `type` aliases instead of `interface` declarations for TypeScript object shapes.",
      evidenceSummary: `Replaced interface declaration with type alias${fileSuffix}.`,
    };
  }
  if (origTypes > editedTypes && editedInterfaces > origInterfaces) {
    return {
      category: "preferences",
      title: "Prefer TypeScript interfaces over type aliases",
      content: "Use `interface` declarations instead of `type` aliases for object shapes.",
      evidenceSummary: `Replaced type alias with interface declaration${fileSuffix}.`,
    };
  }

  // 2. Replacing `any` with `unknown`
  const origAny = countMatches(orig, /:\s*any\b/g);
  const editedAny = countMatches(edited, /:\s*any\b/g);
  const origUnknown = countMatches(orig, /:\s*unknown\b/g);
  const editedUnknown = countMatches(edited, /:\s*unknown\b/g);
  if (origAny > editedAny && editedUnknown > origUnknown) {
    return {
      category: "preferences",
      title: "Use unknown instead of any",
      content: "Avoid `any` type annotations; use `unknown` with runtime narrowing.",
      evidenceSummary: `Replaced explicit \`any\` with \`unknown\`${fileSuffix}.`,
    };
  }

  // 3. Arrow functions vs function declarations
  const origFnDecl = countMatches(orig, /\bfunction\s+[a-zA-Z_$][\w$]*\s*\(/g);
  const editedFnDecl = countMatches(edited, /\bfunction\s+[a-zA-Z_$][\w$]*\s*\(/g);
  const origArrow = countMatches(orig, /\bconst\s+[a-zA-Z_$][\w$]*\s*=\s*(?:async\s*)?\(/g);
  const editedArrow = countMatches(edited, /\bconst\s+[a-zA-Z_$][\w$]*\s*=\s*(?:async\s*)?\(/g);
  if (origFnDecl > editedFnDecl && editedArrow > origArrow) {
    return {
      category: "preferences",
      title: "Prefer const arrow functions",
      content: "Write helper functions as `const name = (...) => ...` arrow expressions.",
      evidenceSummary: `Converted function declaration to const arrow function${fileSuffix}.`,
    };
  }

  // 4. Paragraph prose converted into concise bullet points
  const origBullets = countMatches(orig, /^\s*[-*]\s+/gm);
  const editedBullets = countMatches(edited, /^\s*[-*]\s+/gm);
  if (origBullets === 0 && editedBullets >= 3) {
    return {
      category: "preferences",
      title: "Prefer bulleted lists over prose paragraphs",
      content: "Format multi-point explanations and summaries as concise bulleted lists.",
      evidenceSummary: `Reformatted prose into ${editedBullets} bullet points${fileSuffix}.`,
    };
  }

  // 5. Removing inline code comments or preamble for terse output
  const origComments = countMatches(orig, /^\s*\/\/.*$/gm);
  const editedComments = countMatches(edited, /^\s*\/\/.*$/gm);
  if (origComments >= 2 && editedComments === 0) {
    return {
      category: "preferences",
      title: "Keep generated code free of obvious inline comments",
      content: "Avoid redundant line-by-line comments; keep code self-documenting and concise.",
      evidenceSummary: `Removed ${origComments} inline comments${fileSuffix}.`,
    };
  }

  // 6. Significant prose condensation
  if (orig.length >= 180 && edited.length <= Math.floor(orig.length * 0.6)) {
    return {
      category: "preferences",
      title: "Prefer concise, direct responses",
      content: "Keep explanations brief and direct without conversational filler or preamble.",
      evidenceSummary: `Shortened draft from ${orig.length} to ${edited.length} chars${fileSuffix}.`,
    };
  }

  // 7. Naming or stack conventions detected via filePath + edit
  if (orig.includes("@effect/vitest") === false && edited.includes("@effect/vitest")) {
    return {
      category: "work",
      title: "Use @effect/vitest for Effect test suites",
      content: "Write Effect-based tests using `it.effect` from `@effect/vitest`.",
      evidenceSummary: `Switched test runner imports to @effect/vitest${fileSuffix}.`,
    };
  }

  // Prose-only formatting heuristics (never fire on source-code files).
  const isSourceCodeFile =
    input.filePath !== undefined &&
    /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|c|cpp|h|hpp|cs|rb|php|sh|ps1|sql|json|yaml|yml|toml|html|css)$/i.test(
      input.filePath,
    );
  if (!isSourceCodeFile) {
    // 8. Removing AI filler/preamble openings in prose answers
    const fillerOpeningRe = /^(?:certainly!?|sure!?|of course!?|here(?:'s| is)\b[^\n]*:)\s*/i;
    if (fillerOpeningRe.test(orig) && !fillerOpeningRe.test(edited)) {
      return {
        category: "preferences",
        title: "Skip conversational preamble",
        content: "Start answers directly without filler openings like 'Sure!' or 'Here is...'.",
        evidenceSummary: `Removed conversational preamble from generated draft${fileSuffix}.`,
      };
    }

    // 9. Converting prose into numbered steps (>= 3 items)
    const origNumbered = (orig.match(/^\s*\d+\.\s+/gm) ?? []).length;
    const editedNumbered = (edited.match(/^\s*\d+\.\s+/gm) ?? []).length;
    if (origNumbered === 0 && editedNumbered >= 3) {
      return {
        category: "preferences",
        title: "Prefer numbered step-by-step instructions",
        content: "Format multi-step explanations as concise numbered lists.",
        evidenceSummary: `Reformatted prose into ${editedNumbered} numbered steps${fileSuffix}.`,
      };
    }
  }

  return null;
}

export interface EditPreferenceLearnerShape {
  readonly listProposals: (
    status?: EditLearningProposal["status"],
  ) => Effect.Effect<ReadonlyArray<EditLearningProposal>, MemoryHubError>;
  readonly recordEditSignal: (
    input: MemoryHubRecordEditSignalInput,
  ) => Effect.Effect<MemoryHubRecordEditSignalResult, MemoryHubError>;
  readonly resolveEditProposal: (
    input: MemoryHubResolveEditProposalInput,
  ) => Effect.Effect<MemoryHubResolveEditProposalResult, MemoryHubError>;
}

export class EditPreferenceLearner extends Context.Service<
  EditPreferenceLearner,
  EditPreferenceLearnerShape
>()("@alstead/server/memory/EditPreferenceLearner") {}

export const makeEditPreferenceLearner = Effect.gen(function* () {
  const store = yield* MemoryHubStore.MemoryHubStore;

  const listProposals: EditPreferenceLearnerShape["listProposals"] = (status) =>
    store.listEditProposals(status);

  const recordEditSignal: EditPreferenceLearnerShape["recordEditSignal"] = (input) =>
    Effect.gen(function* () {
      const consentSettings = yield* store.getConsentSettings();
      if (consentSettings.editLearningEnabled === false) {
        return { proposal: null } satisfies MemoryHubRecordEditSignalResult;
      }

      const signal = analyzeEditPreferenceSignal(input);
      if (signal === null) {
        return { proposal: null } satisfies MemoryHubRecordEditSignalResult;
      }

      const existingProposals = yield* store.listEditProposals();
      const duplicateProposal = existingProposals.some(
        (existing) =>
          (existing.status === "pending" || existing.status === "accepted") &&
          existing.title.trim().toLowerCase() === signal.title.trim().toLowerCase(),
      );
      if (duplicateProposal) {
        return { proposal: null } satisfies MemoryHubRecordEditSignalResult;
      }

      const existingItems = yield* store.listItems({ approvedOnly: true });
      const duplicateMemory = existingItems.some(
        (item) => item.title.trim().toLowerCase() === signal.title.trim().toLowerCase(),
      );
      if (duplicateMemory) {
        return { proposal: null } satisfies MemoryHubRecordEditSignalResult;
      }

      const proposal = yield* store.insertEditProposal(signal);
      return { proposal } satisfies MemoryHubRecordEditSignalResult;
    });

  const resolveEditProposal: EditPreferenceLearnerShape["resolveEditProposal"] = (input) =>
    Effect.gen(function* () {
      const existing = yield* store.getEditProposal(input.id);
      if (existing === null) {
        return yield* new MemoryHubError({
          code: "edit_proposal_not_found",
          message: `Edit preference proposal "${input.id}" was not found.`,
        });
      }
      if (existing.status !== "pending") {
        return yield* new MemoryHubError({
          code: "edit_proposal_already_resolved",
          message: `Edit preference proposal "${input.id}" has already been ${existing.status}.`,
        });
      }

      const nextStatus = input.decision === "accept" ? "accepted" : "dismissed";
      const updated = yield* store.resolveEditProposal({
        id: input.id,
        status: nextStatus,
      });
      if (updated === null) {
        return yield* new MemoryHubError({
          code: "edit_proposal_not_found",
          message: `Edit preference proposal "${input.id}" could not be updated.`,
        });
      }

      if (input.decision === "dismiss") {
        return { proposal: updated } satisfies MemoryHubResolveEditProposalResult;
      }

      const title = input.title?.trim() || updated.title;
      const content = input.content ?? updated.content;
      const createdMemoryItem = yield* store.upsertItem({
        category: updated.category,
        title,
        content,
        sourceKind: "edit_learning",
        sourceRef: updated.id,
        approved: true,
        confidence: 0.85,
      });

      return {
        proposal: updated,
        createdMemoryItem,
      } satisfies MemoryHubResolveEditProposalResult;
    });

  return {
    listProposals,
    recordEditSignal,
    resolveEditProposal,
  } satisfies EditPreferenceLearnerShape;
});

export const layer = Layer.effect(EditPreferenceLearner, makeEditPreferenceLearner);
