// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { QRCodeSvg } from "../ui/qr-code";

describe("QRCodeSvg", () => {
  it("renders an SVG for URLs within QR capacity", () => {
    const html = renderToStaticMarkup(
      <QRCodeSvg value="https://example.com/pair#token=SHORT" level="M" title="Pairing QR" />,
    );
    expect(html).toContain("<svg");
    expect(html).toContain("Pairing QR");
  });

  it("renders a graceful fallback instead of throwing RangeError when value exceeds QR capacity", () => {
    const oversized = `https://h.example/pair#token=${"x".repeat(2331)}`;
    const html = renderToStaticMarkup(<QRCodeSvg value={oversized} level="M" title="Pairing QR" />);
    expect(html).not.toContain("<svg");
    expect(html).toContain('role="status"');
    expect(html).toContain("QR code unavailable");
  });
});
