import { useAtomValue } from "@effect/atom-react";
import { inferenceStopNotice, inferenceStopRunKey } from "@t3tools/client-runtime/state/inference";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { threadInferenceStopAtom } from "../../state/inference";

const NO_STOP = Atom.make(AsyncResult.initial<{ readonly stop: null }>());

export function InferenceStopNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly thread: EnvironmentThreadShell;
  readonly serverConfig: ServerConfig | null;
  readonly maxWidth: number | undefined;
  readonly onContinue: () => void;
  readonly onChooseModel: () => void;
}) {
  const latestRun = props.thread.latestRun;
  const supported = props.serverConfig?.environment.capabilities.inferenceWatchdog === true;
  const runKey = inferenceStopRunKey(latestRun, props.serverConfig?.inferenceServers);
  const result = useAtomValue(
    !supported || runKey === null
      ? NO_STOP
      : threadInferenceStopAtom({
          environmentId: props.environmentId,
          threadId: props.thread.id,
          runKey,
        }),
  );
  const notice = inferenceStopNotice({
    stop: AsyncResult.getOrElse(result, () => null)?.stop ?? null,
    latestRun,
    servers: props.serverConfig?.inferenceServers,
  });
  if (notice === null) return null;

  return (
    <View
      accessibilityRole="alert"
      className="mb-2 w-full gap-2 self-center rounded-xl border border-warning-foreground/25 bg-screen p-3"
      style={{ maxWidth: props.maxWidth }}
    >
      <View className="gap-1">
        <Text className="text-sm font-medium text-warning-foreground">{notice.title}</Text>
        <Text className="text-sm text-foreground-muted">{notice.description}</Text>
      </View>
      <View className="flex-row flex-wrap gap-2">
        <NoticeButton label="Continue" primary onPress={props.onContinue} />
        <NoticeButton label="Choose model" onPress={props.onChooseModel} />
      </View>
    </View>
  );
}

function NoticeButton(props: { label: string; primary?: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className={
        props.primary
          ? "self-start rounded-lg bg-primary px-3 py-2 active:opacity-70"
          : "self-start rounded-lg bg-subtle px-3 py-2 active:opacity-70"
      }
    >
      <Text
        className={props.primary ? "text-sm text-primary-foreground" : "text-sm text-foreground"}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
