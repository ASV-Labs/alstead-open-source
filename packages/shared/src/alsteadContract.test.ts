// @effect-diagnostics nodeBuiltinImport:off - the hash test reads and hashes the vendored source file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import {
  contractCompatibility,
  ENVIRONMENT_ID_PATTERN,
  WORKSHOP_CONTRACT_VERSION,
} from "@t3tools/contracts/alsteadContract";

/**
 * sha256 of the upstream `packages/workshop-contract/src/index.ts`
 * (ASV-Labs/asv-agent-operations). To re-vendor: copy the new file over
 * packages/contracts/src/alsteadContract.ts, keep the header line, and change this one constant
 * (and the short hash in the header).
 */
const UPSTREAM_CONTRACT_SHA256 = "2ce73de8191807e6aafde8325a4efa01ce7d924016450f9db3d8fe1ecd66d2a3";

const HEADER_PREFIX =
  "// Vendored from ASV-Labs/asv-agent-operations packages/workshop-contract/src/index.ts, sha256 ";

function readVendored(): { readonly header: string; readonly body: string } {
  const text = NodeFS.readFileSync(
    new URL("../../contracts/src/alsteadContract.ts", import.meta.url),
    "utf8",
  );
  const newline = text.indexOf("\n");
  return { header: text.slice(0, newline), body: text.slice(newline + 1) };
}

describe("vendored Alstead contract", () => {
  it("is byte-identical to the upstream file (hash excludes the header line)", () => {
    const { header, body } = readVendored();
    expect(header.startsWith(HEADER_PREFIX)).toBe(true);
    expect(header.endsWith("; do not edit here, edit upstream and re-vendor.")).toBe(true);
    expect(NodeCrypto.createHash("sha256").update(body).digest("hex")).toBe(
      UPSTREAM_CONTRACT_SHA256,
    );
  });

  it("names the pinned hash in its header", () => {
    const { header } = readVendored();
    expect(header).toContain(`sha256 ${UPSTREAM_CONTRACT_SHA256.slice(0, 8)}…`);
  });

  it("has no runtime dependencies", () => {
    expect(readVendored().body).not.toMatch(/^\s*import\s/m);
  });

  it("exposes contract v1 and its handshake", () => {
    expect(WORKSHOP_CONTRACT_VERSION).toBe(1);
    expect(contractCompatibility(undefined)).toBe("compatible");
    expect(contractCompatibility(2)).toBe("alstead-too-old");
    expect(ENVIRONMENT_ID_PATTERN.test("env_1-A")).toBe(true);
    expect(ENVIRONMENT_ID_PATTERN.test("a b")).toBe(false);
  });
});
