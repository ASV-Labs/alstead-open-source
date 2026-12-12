import { AGENT_FACE_PATHS } from "@t3tools/client-runtime/agent-templates";
import type { AgentFace as AgentFaceValue } from "@t3tools/contracts";
import { Image, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";

import { useResolveClassNames } from "uniwind";

/**
 * Renders an agent's portrait: one of Alstead's four geometric SVG faces filled
 * in its chosen color, or its avatar image when configured.
 */
export function AgentFace(props: {
  readonly face: AgentFaceValue;
  readonly size?: number;
  readonly statusDotColor?: string | null;
  readonly accessibilityLabel?: string;
}) {
  const size = props.size ?? 32;
  const ringStyle = useResolveClassNames("bg-card");
  const eyeStyle = useResolveClassNames("text-foreground");
  const eyeColor = typeof eyeStyle.color === "string" ? eyeStyle.color : "rgba(17, 24, 39, 0.85)";
  const ringColor =
    typeof ringStyle.backgroundColor === "string" ? ringStyle.backgroundColor : undefined;
  const dotSize = Math.max(8, Math.round(size * 0.28));

  return (
    <View
      accessible={Boolean(props.accessibilityLabel)}
      accessibilityRole={props.accessibilityLabel ? "image" : undefined}
      accessibilityLabel={props.accessibilityLabel}
      style={{ width: size, height: size, flexShrink: 0, position: "relative" }}
    >
      {props.face.imageUrl ? (
        <Image
          source={{ uri: props.face.imageUrl }}
          style={{ width: size, height: size, borderRadius: size / 2 }}
          resizeMode="cover"
        />
      ) : (
        <Svg width={size} height={size} viewBox="0 0 48 48">
          <Path d={AGENT_FACE_PATHS[props.face.shape]} fill={props.face.color} />
          <Rect x="17" y="21" width="4" height="7" rx="2" fill={eyeColor} opacity={0.86} />
          <Rect x="27" y="21" width="4" height="7" rx="2" fill={eyeColor} opacity={0.86} />
        </Svg>
      )}
      {props.statusDotColor ? (
        <View
          style={{
            position: "absolute",
            right: -1,
            bottom: -1,
            width: dotSize,
            height: dotSize,
            borderRadius: 999,
            backgroundColor: props.statusDotColor,
            borderWidth: 2,
            ...(ringColor ? { borderColor: ringColor } : {}),
          }}
        />
      ) : null}
    </View>
  );
}
