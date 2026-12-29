import {
  MAX_APPEARANCE_CONTRAST,
  MIN_APPEARANCE_CONTRAST,
  type AppearanceContrast,
} from "@alstead/contracts/settings";

const DEFAULT_APPEARANCE_CONTRAST = 100;

export function applyAppearanceContrast(root: HTMLElement, contrast: AppearanceContrast): void {
  const safeContrast = Number.isFinite(contrast)
    ? Math.min(MAX_APPEARANCE_CONTRAST, Math.max(MIN_APPEARANCE_CONTRAST, contrast))
    : DEFAULT_APPEARANCE_CONTRAST;
  root.style.setProperty("--appearance-contrast-base", `${Math.min(safeContrast, 100)}%`);
  root.style.setProperty("--appearance-contrast-boost", `${Math.max(safeContrast - 100, 0)}%`);
  root.style.setProperty(
    "--appearance-contrast-border-boost",
    `${Math.max(safeContrast - 100, 0) / 4}%`,
  );
}
