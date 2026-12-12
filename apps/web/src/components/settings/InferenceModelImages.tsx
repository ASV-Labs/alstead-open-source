import type { EnvironmentId, InferenceServerId, InferenceServerModel } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  describeInferenceModelImages,
  inferenceImageCheckOffered,
} from "@t3tools/client-runtime/state/inference-image-support";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

/**
 * Whether one model of a model server reads images, with a way to check by sending it test
 * images. It renders inline, for the end of the model's line in the server's model list. The
 * verdict arrives with the server's next snapshot; only a check that could not finish needs words.
 */
export function InferenceModelImages({
  environmentId,
  serverId,
  model,
  canCheck,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverId: InferenceServerId;
  readonly model: InferenceServerModel;
  /** The server is ready and the user may change settings on this computer. */
  readonly canCheck: boolean;
}) {
  const supported = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities.inferenceImageChecks;
  const permitted = useAtomValue(
    serverEnvironment.checkInferenceModelImages.permissionAtom(environmentId),
  );
  const check = useAtomCommand(serverEnvironment.checkInferenceModelImages, {
    label: "check images",
  });
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const nowMinute = useNowMinute();
  const image = model.capabilities?.image;
  const verdict = describeInferenceModelImages(image);
  const offered =
    canCheck &&
    permitted &&
    supported === true &&
    inferenceImageCheckOffered(image, Date.parse(`${nowMinute}Z`));

  const runCheck = async () => {
    setChecking(true);
    setNote(null);
    const result = await check({ environmentId, input: { serverId, model: model.id } });
    setChecking(false);
    if (result._tag === "Success" && result.value.outcome === "unknown") {
      setNote(result.value.detail);
    }
  };

  return (
    <>
      {verdict ? ` · ${verdict}` : null}
      {offered ? (
        <>
          {" "}
          <Button size="xs" variant="ghost" disabled={checking} onClick={() => void runCheck()}>
            {checking ? "Checking images" : image ? "Check images again" : "Check images"}
          </Button>
        </>
      ) : null}
      {note ? <span className="block text-warning">{note}</span> : null}
    </>
  );
}
