import { ArrowLeftIcon } from "lucide-react";

import { useNavigateBackToThreadList } from "../phoneNavigation";
import { Button } from "./ui/button";

/** Phone thread screens' way back to the thread list, which is their stack root. */
export function ThreadListBackButton() {
  const navigateBackToThreadList = useNavigateBackToThreadList();
  return (
    <Button
      aria-label="Back to threads"
      onClick={navigateBackToThreadList}
      size="icon"
      variant="ghost"
    >
      <ArrowLeftIcon />
    </Button>
  );
}
