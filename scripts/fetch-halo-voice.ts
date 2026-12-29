#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off globalDate:off globalTimers:off - Standalone Node download script for bundled Kokoro voice assets.
// Downloads and SHA-256-verifies the bundled Kokoro-82M v1.0 ONNX neural TTS model and
// curated studio voices for Alstead Workshop H.A.L.O. into native/halo-voice/build/ (or --out).
//
// Usage:
//   node scripts/fetch-halo-voice.ts
//   node scripts/fetch-halo-voice.ts --out /path/to/halo-voice

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeURL from "node:url";

const REPO_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const REVISION = "1939ad2a8e416c0acfeecc08a694d14ef25f2231";
const BASE_URL = `https://huggingface.co/${REPO_ID}/resolve/${REVISION}`;

export interface HaloVoiceAssetSpec {
  readonly remotePath: string;
  readonly localPath: string;
  readonly size: number;
  readonly sha256: string;
}

export const HALO_VOICE_ASSETS: readonly HaloVoiceAssetSpec[] = [
  {
    remotePath: "tokenizer.json",
    localPath: "tokenizer.json",
    size: 3497,
    sha256: "77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34",
  },
  {
    remotePath: "onnx/model_quantized.onnx",
    localPath: "model_quantized.onnx",
    size: 92361116,
    sha256: "fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478",
  },
  {
    remotePath: "voices/af_heart.bin",
    localPath: "voices/af_heart.bin",
    size: 522240,
    sha256: "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
  },
  {
    remotePath: "voices/af_bella.bin",
    localPath: "voices/af_bella.bin",
    size: 522240,
    sha256: "f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b",
  },
  {
    remotePath: "voices/af_nova.bin",
    localPath: "voices/af_nova.bin",
    size: 522240,
    sha256: "18778272caa0d0eebaea251c35fd635f038434f9eee5e691d02a174bd328414f",
  },
  {
    remotePath: "voices/af_sky.bin",
    localPath: "voices/af_sky.bin",
    size: 522240,
    sha256: "4435255c9744f3f31659e0d714ab7689bf65d9e77ec1cce060f083912614f0b9",
  },
  {
    remotePath: "voices/am_michael.bin",
    localPath: "voices/am_michael.bin",
    size: 522240,
    sha256: "1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1",
  },
  {
    remotePath: "voices/am_fenrir.bin",
    localPath: "voices/am_fenrir.bin",
    size: 522240,
    sha256: "c27989f741f7ee34d273a39d8a595cc0837d35f5ced9a29b7cc162614616df43",
  },
  {
    remotePath: "voices/bf_emma.bin",
    localPath: "voices/bf_emma.bin",
    size: 522240,
    sha256: "669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73",
  },
  {
    remotePath: "voices/bm_george.bin",
    localPath: "voices/bm_george.bin",
    size: 522240,
    sha256: "c4b235a4c1f2cd3b939fed08b899ce9385638b763f7b73a59616c4fc9bd6c9bc",
  },
];

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const defaultCacheDir = NodePath.join(repoRoot, "native", "halo-voice", "build");

async function sha256File(filePath: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  await NodeStreamPromises.pipeline(NodeFS.createReadStream(filePath), hash);
  return hash.digest("hex");
}

async function isValidAsset(filePath: string, spec: HaloVoiceAssetSpec): Promise<boolean> {
  try {
    const stat = await NodeFSP.stat(filePath);
    if (!stat.isFile() || stat.size !== spec.size) return false;
    return (await sha256File(filePath)) === spec.sha256;
  } catch {
    return false;
  }
}

async function downloadAsset(targetPath: string, spec: HaloVoiceAssetSpec): Promise<void> {
  const url = `${BASE_URL}/${spec.remotePath}`;
  await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.part`;
  try {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const response = await fetch(url, { redirect: "follow" });
        if (!response.ok || !response.body) {
          throw new Error(`HTTP ${response.status} fetching ${url}`);
        }
        const hash = NodeCrypto.createHash("sha256");
        let received = 0;
        const out = NodeFS.createWriteStream(tmpPath);
        const bodyStream = NodeStream.Readable.fromWeb(
          response.body as Parameters<typeof NodeStream.Readable.fromWeb>[0],
        );
        bodyStream.on("data", (chunk: Buffer) => {
          received += chunk.length;
          hash.update(chunk);
        });
        await NodeStreamPromises.pipeline(bodyStream, out);
        if (received !== spec.size) {
          throw new Error(
            `Size mismatch for ${spec.localPath}: expected ${spec.size}, got ${received}`,
          );
        }
        const digest = hash.digest("hex");
        if (digest !== spec.sha256) {
          throw new Error(
            `SHA-256 mismatch for ${spec.localPath}: expected ${spec.sha256}, got ${digest}`,
          );
        }
        await NodeFSP.rename(tmpPath, targetPath);
        return;
      } catch (error) {
        lastError = error;
        await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
        }
      }
    }
    throw lastError;
  } finally {
    await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

export async function ensureHaloVoiceBundle(outDir: string): Promise<void> {
  const cacheDir = defaultCacheDir;
  await NodeFSP.mkdir(cacheDir, { recursive: true });
  await NodeFSP.mkdir(outDir, { recursive: true });

  let downloadedCount = 0;
  let cachedCount = 0;

  for (const spec of HALO_VOICE_ASSETS) {
    const cacheFile = NodePath.join(cacheDir, spec.localPath);
    if (!(await isValidAsset(cacheFile, spec))) {
      console.log(
        `[fetch-halo-voice] downloading ${spec.localPath} (${(spec.size / 1e6).toFixed(2)} MB)…`,
      );
      await downloadAsset(cacheFile, spec);
      downloadedCount += 1;
    } else {
      cachedCount += 1;
    }

    const destFile = NodePath.join(outDir, spec.localPath);
    if (NodePath.resolve(destFile) !== NodePath.resolve(cacheFile)) {
      await NodeFSP.mkdir(NodePath.dirname(destFile), { recursive: true });
      if (!(await isValidAsset(destFile, spec))) {
        await NodeFSP.copyFile(cacheFile, destFile);
      }
    }
  }

  const manifest = {
    modelId: REPO_ID,
    revision: REVISION,
    modelFile: "model_quantized.onnx",
    tokenizerFile: "tokenizer.json",
    sampleRate: 24000,
    voices: HALO_VOICE_ASSETS.filter((asset) => asset.localPath.startsWith("voices/")).map(
      (asset) => NodePath.basename(asset.localPath, ".bin"),
    ),
  };
  await NodeFSP.writeFile(
    NodePath.join(outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  console.log(
    `[fetch-halo-voice] ready at ${outDir} (${cachedCount} cached, ${downloadedCount} downloaded, ${HALO_VOICE_ASSETS.length} verified files)`,
  );
}

function parseOutArg(argv: readonly string[]): string {
  const idx = argv.indexOf("--out");
  if (idx >= 0) {
    const val = argv[idx + 1];
    if (!val) throw new Error("--out requires a directory path");
    return NodePath.resolve(val);
  }
  return defaultCacheDir;
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  const outDir = parseOutArg(process.argv.slice(2));
  ensureHaloVoiceBundle(outDir).catch((error) => {
    console.error(
      `[fetch-halo-voice] failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
