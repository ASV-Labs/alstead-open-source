/**
 * Keeps the computer awake while Use from your phone is on and it is plugged in, so the phone
 * app can still reach it after the user walks away. A closed laptop lid still sleeps unless the
 * Mac is in clamshell mode (power and an external display); no app can prevent that.
 */

export interface PhoneAccessKeepAwakeInput {
  /**
   * Use from your phone is on: this computer is linked through the relay with a managed tunnel.
   * This is the user's intent, not whether the tunnel is connected right now. A tunnel that is
   * reconnecting still needs the computer awake, or it could never come back.
   */
  readonly reachable: boolean;
  /** The "Keeps this Mac awake while plugged in" preference. */
  readonly keepAwake: boolean;
  /** On AC power. Battery always releases, so the laptop is not drained in a bag. */
  readonly onAC: boolean;
}

export function shouldKeepAwake(input: PhoneAccessKeepAwakeInput): boolean {
  return input.reachable && input.keepAwake && input.onAC;
}

/** The slice of Electron's `powerSaveBlocker` the controller needs. */
export interface PowerSaveBlockerApi {
  readonly start: (type: "prevent-app-suspension") => number;
  readonly stop: (id: number) => void;
  readonly isStarted: (id: number) => boolean;
}

export interface PhoneAccessKeepAwakeState {
  readonly reachable: boolean;
  readonly keepAwake: boolean;
  readonly onAC: boolean;
  readonly holding: boolean;
}

/**
 * Holds at most one `prevent-app-suspension` blocker and moves it to match the latest inputs.
 * The renderer reports `reachable` and `keepAwake`; the power monitor reports `onAC`. Until the
 * renderer reports, nothing is held.
 */
export function makePhoneAccessKeepAwake(blocker: PowerSaveBlockerApi, initialOnAC: boolean) {
  let input: PhoneAccessKeepAwakeInput = { reachable: false, keepAwake: true, onAC: initialOnAC };
  let blockerId: number | null = null;

  const isHolding = () => blockerId !== null && blocker.isStarted(blockerId);

  const apply = () => {
    if (shouldKeepAwake(input)) {
      if (!isHolding()) blockerId = blocker.start("prevent-app-suspension");
      return;
    }
    if (blockerId !== null) {
      if (blocker.isStarted(blockerId)) blocker.stop(blockerId);
      blockerId = null;
    }
  };

  const state = (): PhoneAccessKeepAwakeState => ({ ...input, holding: isHolding() });

  return {
    configure: (next: { readonly reachable: boolean; readonly keepAwake: boolean }) => {
      input = { ...input, reachable: next.reachable, keepAwake: next.keepAwake };
      apply();
      return state();
    },
    setOnAC: (onAC: boolean) => {
      input = { ...input, onAC };
      apply();
      return state();
    },
    /** On quit: let the computer sleep again whatever the inputs say. */
    release: () => {
      input = { ...input, reachable: false };
      apply();
    },
    state,
  };
}
