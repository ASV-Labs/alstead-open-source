import type { AgentFace as AgentFaceValue } from "@t3tools/contracts";

import { FACE_PATHS } from "./boardView.logic";

/** An agent's face: one of Alstead's own shapes in its colour, or its picture. */
export function AgentFace({
  face,
  size = 32,
  label,
}: {
  readonly face: AgentFaceValue;
  readonly size?: number;
  readonly label?: string;
}) {
  if (face.imageUrl) {
    return (
      <img
        src={face.imageUrl}
        alt={label ?? ""}
        width={size}
        height={size}
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      className="shrink-0"
      {...(label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
    >
      <path d={FACE_PATHS[face.shape]} fill={face.color} />
      <rect x="17" y="21" width="4" height="7" rx="2" className="fill-foreground/85" />
      <rect x="27" y="21" width="4" height="7" rx="2" className="fill-foreground/85" />
    </svg>
  );
}
