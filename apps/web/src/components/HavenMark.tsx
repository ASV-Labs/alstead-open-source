import type { SVGProps } from "react";

/** The Alstead symbol in one color, the right stroke dimmed as in the two-tone mark. */
export function HavenMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 72 60" xmlns="http://www.w3.org/2000/svg">
      <path d="M28 0H45L72 60H54Z" fill="currentColor" opacity={0.45} />
      <path d="M23 43H42L48 54H17ZM28 0H45L17 60H0Z" fill="currentColor" />
    </svg>
  );
}
