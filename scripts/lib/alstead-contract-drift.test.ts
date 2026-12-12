// @effect-diagnostics nodeBuiltinImport:off - the drift scan reads the repository's own source files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  APPEARANCE_MESSAGE,
  APPEARANCE_READY_MESSAGE,
  CONNECT_ALLOWANCE_PATH,
  CONNECT_ALLOWANCE_SIGNATURE_CONTEXT,
  CONNECT_AUDIENCE,
  CONNECT_FRAME_SCOPE,
  CONNECT_MANAGE_SCOPE,
  CONNECT_RELAY_KID_HEADER,
  CONNECT_RELAY_SIGNATURE_HEADER,
  DESCRIPTOR_PATH,
  EMBED_PARAM,
  LEGACY_DESCRIPTOR_PATH,
  PAIRING_PATH,
  RELAY_LIST_ENVIRONMENTS_PATH,
  UPDATE_FEED_MAC_MANIFEST_PATH,
} from "@t3tools/contracts/alsteadContract";

/**
 * The Alstead workshop contract (packages/contracts/src/alsteadContract.ts, vendored) is the one
 * place its wire values are written. This test fails when Workshop source declares one of them
 * again instead of importing it.
 *
 * It matches declarations and uses, not comments: comments are stripped first. Tests, generated
 * files, and the vendored file itself are not scanned (tests may pin wire values on purpose).
 */

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const VENDORED = "packages/contracts/src/alsteadContract.ts";
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

export interface DriftRule {
  readonly name: string;
  readonly pattern: RegExp;
  /** Only files whose repo-relative path matches are scanned. */
  readonly files?: RegExp;
}

const QUOTE = "[\"'`]";

export const DRIFT_RULES: ReadonlyArray<DriftRule> = [
  {
    name: "environment descriptor path (DESCRIPTOR_PATH, LEGACY_DESCRIPTOR_PATH)",
    pattern: /\/\.well-known\/(?:alstead-workshop|t3)\/environment/,
  },
  { name: "pairing path (PAIRING_PATH)", pattern: new RegExp(`${QUOTE}/pair${QUOTE}`) },
  {
    name: "pairing params (PAIRING_TOKEN_PARAM, PAIRING_HOST_PARAM, PAIRING_LABEL_PARAM)",
    pattern: new RegExp(
      `(?:searchParams|hashParams)\\s*\\.\\s*(?:get|set|has|delete|append)\\(\\s*${QUOTE}(?:token|host|label)${QUOTE}` +
        `|URLSearchParams\\(\\s*\\[\\s*\\[\\s*${QUOTE}token${QUOTE}`,
    ),
  },
  {
    name: "pairing code lifetime (PAIRING_CODE_TTL_MS)",
    // A declaration whose name says pairing/one-time-token TTL must be built from the contract.
    pattern: /(?:PAIRING|ONE_TIME_TOKEN)\w*TTL\w*\s*=\s*(?![^;\n]*PAIRING_CODE_TTL_MS)/,
  },
  {
    name: "embed param (EMBED_PARAM)",
    pattern: new RegExp(
      `(?:searchParams|params)\\s*\\.\\s*get\\(\\s*${QUOTE}embed${QUOTE}|\\bEMBED_PARAM\\s*=\\s*${QUOTE}`,
    ),
  },
  {
    name: "appearance message names (APPEARANCE_MESSAGE, APPEARANCE_READY_MESSAGE)",
    pattern: new RegExp(`${QUOTE}alstead:appearance(?:-ready)?${QUOTE}`),
  },
  {
    name: "Connect audience and scopes (CONNECT_AUDIENCE, CONNECT_MANAGE_SCOPE, CONNECT_FRAME_SCOPE)",
    pattern: new RegExp(`${QUOTE}(?:alstead-connect-relay|connect:manage|connect:frame)${QUOTE}`),
  },
  {
    name: "Connect token algorithm (CONNECT_TOKEN_ALG), in Alstead sign-in and Connect token code",
    // Workshop's own relay tokens (packages/shared/src/relayJwt.ts) also use EdDSA; they are not
    // Connect tokens and are not part of the contract.
    pattern: new RegExp(`${QUOTE}EdDSA${QUOTE}`),
    files: /Alstead/,
  },
  { name: "ENVIRONMENT_ID_PATTERN", pattern: /ENVIRONMENT_ID\w*\s*=\s*\// },
  {
    name: "relay paths (RELAY_LIST_ENVIRONMENTS_PATH, relayUnlinkEnvironmentPath)",
    pattern: new RegExp(
      `${QUOTE}/v1/environments${QUOTE}|/v1/client/environment-links/\\$\\{[^}]*\\}${QUOTE}`,
    ),
  },
  {
    name: "relay allowance call (CONNECT_ALLOWANCE_PATH, CONNECT_ALLOWANCE_SIGNATURE_CONTEXT, CONNECT_RELAY_KID_HEADER, CONNECT_RELAY_SIGNATURE_HEADER)",
    pattern: new RegExp(
      `(?:${QUOTE}|\\})/api/connect/allowance${QUOTE}` +
        `|${QUOTE}(?:alstead-connect-allowance-v1|Alstead-Relay-(?:Kid|Signature))${QUOTE}`,
      "i",
    ),
  },
  {
    name: "update-feed path (UPDATE_FEED_MAC_MANIFEST_PATH)",
    pattern: /\/workshop-updates\/latest-mac\.yml/,
  },
];

/** Removes block and line comments. `//` inside a URL (`https://`) is kept. */
export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

export function findDrift(
  relativePath: string,
  source: string,
  rules: ReadonlyArray<DriftRule> = DRIFT_RULES,
): ReadonlyArray<string> {
  const code = stripComments(source);
  return rules
    .filter((rule) => (rule.files ? rule.files.test(relativePath) : true))
    .filter((rule) => rule.pattern.test(code))
    .map((rule) => `${relativePath}: ${rule.name}`);
}

const SKIPPED_PATH =
  /(^|\/)(node_modules|\.repos|dist|dist-electron|\.generated|release|testkit|__tests__|test)\//;
const SKIPPED_FILE = /\.(?:test|spec|check|bench|gen|d)\.[cm]?[jt]sx?$/;

function listSourceFiles(): ReadonlyArray<string> {
  const output = NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: REPO_ROOT, maxBuffer: 256 * 1024 * 1024 },
  ).toString("utf8");
  return output
    .split("\0")
    .filter((file) => file.length > 0)
    .filter((file) => SOURCE_EXTENSIONS.has(NodePath.extname(file)))
    .filter((file) => file !== VENDORED && file !== "scripts/lib/alstead-contract-drift.test.ts")
    .filter((file) => !SKIPPED_PATH.test(file) && !SKIPPED_FILE.test(file))
    .filter((file) => !/^apps\/web\/src\/routes\//.test(file))
    .filter((file) => NodeFS.existsSync(NodePath.join(REPO_ROOT, file)));
}

describe("Alstead contract drift", () => {
  it("finds no contract value declared outside the vendored file", () => {
    const files = listSourceFiles();
    expect(files.length).toBeGreaterThan(1000);
    const findings = files.flatMap((file) =>
      findDrift(file, NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8")),
    );
    expect(findings).toEqual([]);
  });

  it("flags each guarded literal when it is written out again", () => {
    const samples: ReadonlyArray<readonly [string, string, string]> = [
      ["a.ts", `const p = "${DESCRIPTOR_PATH}";`, "environment descriptor path"],
      ["a.ts", `get("x", \`${LEGACY_DESCRIPTOR_PATH}\`)`, "environment descriptor path"],
      ["a.ts", `url.pathname = "${PAIRING_PATH}";`, "pairing path"],
      ["a.ts", `url.searchParams.delete("token");`, "pairing params"],
      ["a.ts", `new URLSearchParams([["token", t]])`, "pairing params"],
      ["a.ts", `const DEFAULT_PAIRING_TTL = Duration.minutes(5);`, "pairing code lifetime"],
      ["a.ts", `url.searchParams.get("${EMBED_PARAM[0]}")`, "embed param"],
      ["a.ts", `const EMBED_PARAM = "${EMBED_PARAM[0]}";`, "embed param"],
      ["a.ts", `post({ type: "${APPEARANCE_MESSAGE}" })`, "appearance message names"],
      ["a.ts", `type === '${APPEARANCE_READY_MESSAGE}'`, "appearance message names"],
      ["a.ts", `aud !== "${CONNECT_AUDIENCE}"`, "Connect audience and scopes"],
      ["a.ts", `scope: "${CONNECT_MANAGE_SCOPE}"`, "Connect audience and scopes"],
      ["a.ts", `scope: "${CONNECT_FRAME_SCOPE}"`, "Connect audience and scopes"],
      ["x/AlsteadAuth.ts", `header.alg !== "EdDSA"`, "Connect token algorithm"],
      [
        "a.ts",
        `const ENVIRONMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;`,
        "ENVIRONMENT_ID_PATTERN",
      ],
      ["a.ts", `get("${RELAY_LIST_ENVIRONMENTS_PATH}")`, "relay paths"],
      ["a.ts", "`${u}/v1/client/environment-links/${encodeURIComponent(id)}`", "relay paths"],
      ["a.ts", `fetch(\`\${issuer}${CONNECT_ALLOWANCE_PATH}\`)`, "relay allowance call"],
      ["a.ts", `const ctx = "${CONNECT_ALLOWANCE_SIGNATURE_CONTEXT}";`, "relay allowance call"],
      ["a.ts", `headers["${CONNECT_RELAY_KID_HEADER.toLowerCase()}"]`, "relay allowance call"],
      ["a.ts", `{ "${CONNECT_RELAY_SIGNATURE_HEADER}": sig }`, "relay allowance call"],
      ["a.ts", `const f = "${UPDATE_FEED_MAC_MANIFEST_PATH}";`, "update-feed path"],
    ];
    for (const [file, source, rule] of samples) {
      const findings = findDrift(file, source);
      expect(
        findings.some((finding) => finding.includes(rule)),
        `${rule}: ${source}`,
      ).toBe(true);
    }
  });

  it("ignores comments, contract imports, and unrelated EdDSA use", () => {
    const clean: ReadonlyArray<readonly [string, string]> = [
      ["a.ts", `// url.pathname = "/pair"; "connect:manage" /.well-known/t3/environment`],
      ["a.ts", `/* "alstead-connect-relay" */ const x = 1;`],
      ["a.ts", `url.pathname = PAIRING_PATH; url.searchParams.delete(PAIRING_TOKEN_PARAM);`],
      ["a.ts", `const DEFAULT_ONE_TIME_TOKEN_TTL = Duration.millis(PAIRING_CODE_TTL_MS);`],
      ["packages/shared/src/relayJwt.ts", `setProtectedHeader({ alg: "EdDSA" })`],
      ["a.ts", `fetch("https://example.com/pair")`],
      ["a.ts", `get("/v1/environments/abc/status")`],
    ];
    for (const [file, source] of clean) {
      expect(findDrift(file, source), source).toEqual([]);
    }
  });

  it("keeps the boot splash in index.html on the contract's embed parameter", () => {
    // index.html is a classic inline script and cannot import the contract. It mirrors the
    // detection, so assert it still reads the same parameter and value.
    const html = NodeFS.readFileSync(NodePath.join(REPO_ROOT, "apps/web/index.html"), "utf8");
    const [param, value] = EMBED_PARAM;
    expect(html).toContain(`.get("${param}")`);
    expect(html).toContain(`"${value}"`);
  });
});
