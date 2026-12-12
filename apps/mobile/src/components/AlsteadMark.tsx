import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

/**
 * The Alstead symbol in one color, the right stroke dimmed as in the two-tone mark.
 * Width derives from the viewBox aspect ratio.
 */
export function AlsteadMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 72 / 60;
  return (
    <Svg
      accessibilityLabel="Alstead Workshop"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="0 0 72 60"
    >
      <ThemedPath
        d="M28 0H45L72 60H54Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
        opacity={0.45}
      />
      <ThemedPath
        d="M23 43H42L48 54H17ZM28 0H45L17 60H0Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
