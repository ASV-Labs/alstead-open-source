import { useState, type ReactNode } from "react";

import { useAlsteadAuth } from "../../cloud/AlsteadAuthContext";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { AccountComputersSection } from "./AccountComputersSection";
import { AccountMobileClientsSection } from "./AccountMobileClientsSection";

/**
 * The computers and phones registered to the signed-in Alstead account. Alstead's own
 * account page does not list relay registrations, so this dialog is where a computer is
 * deregistered to free its host space. `open` is null while signed out; the caller keeps
 * `dialog` rendered.
 */
export function useAccountDevicesDialog(): {
  readonly open: (() => void) | null;
  readonly dialog: ReactNode;
} {
  const { isSignedIn } = useAlsteadAuth();
  const [isOpen, setIsOpen] = useState(false);

  return {
    open: isSignedIn ? () => setIsOpen(true) : null,
    dialog: (
      <Dialog open={isOpen && isSignedIn} onOpenChange={setIsOpen}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Computers and mobile clients</DialogTitle>
            <DialogDescription>Registered to your Alstead account.</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {isOpen ? (
              <div className="flex flex-col gap-8">
                <AccountComputersSection />
                <AccountMobileClientsSection />
              </div>
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    ),
  };
}
