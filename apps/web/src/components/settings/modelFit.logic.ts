import type { ComputerHardware, ModelFitEstimate, ModelFitVerdict } from "@t3tools/contracts";

export const MODEL_FIT_LABELS = {
  fits: "Fits",
  tight: "Tight",
  "too-big": "Too big for this computer",
} as const satisfies Record<ModelFitVerdict, string>;

export const MODEL_FIT_BADGE_VARIANTS = {
  fits: "success",
  tight: "warning",
  "too-big": "error",
} as const satisfies Record<ModelFitVerdict, string>;

const roundGigabytes = (gigabytes: number) =>
  gigabytes < 10 ? Number(gigabytes.toFixed(1)) : Math.round(gigabytes);

/** Download and disk sizes in decimal gigabytes, as ollama.com and disks size them: "5.2 GB". */
export function formatDownloadSize(bytes: number): string {
  return `${roundGigabytes(bytes / 1e9)} GB`;
}

/** Memory in binary gigabytes, as memory is sold, so a 36 GB Mac reads "36 GB". */
export function formatMemory(bytes: number): string {
  return `${roundGigabytes(bytes / 1024 ** 3)} GB`;
}

function formatContext(tokens: number): string {
  return tokens >= 1024 && tokens % 1024 === 0 ? `${tokens / 1024}K` : tokens.toLocaleString();
}

/** What the computer has for a model, in words. */
function describeBudget(estimate: ModelFitEstimate, hardware: ComputerHardware): string {
  const { budget } = estimate;
  const total = formatMemory(hardware.totalMemoryBytes);
  if (hardware.unifiedMemory) {
    return `its GPU can use about ${formatMemory(budget.gpuBytes)} of its ${total} memory`;
  }
  if (budget.hasGpu) {
    const spill =
      estimate.verdict === "tight" && estimate.neededBytes > budget.gpuBytes
        ? "; the rest would run from system memory, more slowly"
        : "";
    return `its graphics memory is ${formatMemory(budget.gpuBytes)}${spill}`;
  }
  return `about ${formatMemory(budget.gpuBytes)} of its ${total} memory can go to a model`;
}

/** Why a model got its label, for the label's tooltip. Every figure is an estimate. */
export function describeModelFit(estimate: ModelFitEstimate, hardware: ComputerHardware): string {
  const needs =
    estimate.contextTokens === undefined
      ? `Its weights alone need about ${formatMemory(estimate.neededBytes)}`
      : `Needs about ${formatMemory(estimate.neededBytes)} at ${formatContext(estimate.contextTokens)} context`;
  return `${needs}; ${describeBudget(estimate, hardware)}. Sizes are estimates.`;
}
