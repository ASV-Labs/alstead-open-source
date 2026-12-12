import { ArrowLeftIcon } from "lucide-react";

import { Button } from "./ui/button";
import { useNavigateToMainApp } from "./sidebar/mainAppLocation";

/**
 * Phone-only way out of Settings, Usage, and Pull Requests. The sidebar's Back
 * button lives in the drawer footer there; from `md` up the sidebar stays
 * visible and keeps that button in view.
 */
export function WorkspaceBackButton() {
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <Button
      aria-label="Back"
      className="shrink-0 md:hidden"
      onClick={() => void navigateToMainApp()}
      size="icon-sm"
      variant="ghost"
    >
      <ArrowLeftIcon />
    </Button>
  );
}
