// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as MemoryImporter from "./MemoryImporter.ts";

/**
 * Minimal single-entry uncompressed/deflated ZIP builder for testing zip-slip,
 * entry limits, and valid ChatGPT `conversations.json` archive imports.
 */
function buildZipBuffer(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly data: Buffer;
    readonly externalFileAttributes?: number;
    readonly overrideUncompressedSize?: number;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const deflated = NodeZlib.deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const advertisedSize = entry.overrideUncompressedSize ?? entry.data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(advertisedSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, deflated);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(deflated.length, 20);
    central.writeUInt32LE(advertisedSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(entry.externalFileAttributes ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + deflated.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

it.effect("extracts candidates from ChatGPT conversations.json without auto-committing", () =>
  Effect.gen(function* () {
    const payload = JSON.stringify([
      {
        title: "Workshop Architecture",
        mapping: {
          n1: {
            message: {
              author: { role: "user" },
              content: {
                parts: [
                  "I am a systems engineer based in Austin. I prefer concise bulleted TypeScript examples. We are building Workshop local AI tools.",
                ],
              },
            },
          },
        },
      },
    ]);

    const preview = yield* MemoryImporter.previewImport({
      format: "chatgpt",
      rawContent: payload,
    });
    assert.strictEqual(preview.format, "chatgpt");
    assert.strictEqual(preview.conversationCount, 1);
    assert.isTrue(preview.candidates.some((c) => c.category === "identity"));
    assert.isTrue(preview.candidates.some((c) => c.category === "preferences"));
    assert.isTrue(preview.candidates.some((c) => c.category === "work"));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("extracts candidates from Claude conversations.json and pasted text", () =>
  Effect.gen(function* () {
    const claudePayload = JSON.stringify([
      {
        name: "Team Sync",
        chat_messages: [
          {
            sender: "human",
            content: [
              {
                type: "text",
                text: "I work with Sarah on the compiler team. Please always run unit tests before committing.",
              },
            ],
          },
        ],
      },
    ]);
    const claudePreview = yield* MemoryImporter.previewImport({
      format: "claude",
      rawContent: claudePayload,
    });
    assert.strictEqual(claudePreview.conversationCount, 1);
    assert.isTrue(claudePreview.candidates.some((c) => c.category === "people"));
    assert.isTrue(claudePreview.candidates.some((c) => c.category === "preferences"));

    const textPreview = yield* MemoryImporter.previewImport({
      format: "text",
      rawContent: "I'm a product designer.\n\nI prefer Tailwind CSS and short diffs.",
    });
    assert.strictEqual(textPreview.format, "text");
    assert.isTrue(textPreview.candidates.length >= 2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("imports valid ChatGPT .zip exports and rejects zip-slip archives", () =>
  Effect.gen(function* () {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mem-imp-"));
    try {
      const validZipPath = NodePath.join(tempDir, "chatgpt-export.zip");
      const conversations = Buffer.from(
        JSON.stringify([
          {
            title: "Rust Migration",
            mapping: {
              n1: {
                message: {
                  author: { role: "user" },
                  content: { parts: ["I am building a local inference proxy in Rust."] },
                },
              },
            },
          },
        ]),
        "utf8",
      );
      NodeFS.writeFileSync(
        validZipPath,
        buildZipBuffer([{ name: "export/conversations.json", data: conversations }]),
      );

      const okPreview = yield* MemoryImporter.previewImport({
        format: "chatgpt",
        filePath: validZipPath,
      });
      assert.strictEqual(okPreview.conversationCount, 1);
      assert.isTrue(okPreview.candidates.length >= 1);

      const evilZipPath = NodePath.join(tempDir, "evil.zip");
      NodeFS.writeFileSync(
        evilZipPath,
        buildZipBuffer([{ name: "../../etc/passwd", data: Buffer.from("root:x:0:0", "utf8") }]),
      );
      const evilResult = yield* MemoryImporter.previewImport({
        format: "chatgpt",
        filePath: evilZipPath,
      }).pipe(Effect.result);
      assert.strictEqual(evilResult._tag, "Failure");
      if (evilResult._tag === "Failure") {
        assert.isTrue(
          evilResult.failure.code === "unsafe_zip_entry" ||
            evilResult.failure.code === "invalid_zip_archive",
        );
      }
      assert.isFalse(MemoryImporter.isSafeZipEntryName("../../etc/passwd"));
      assert.isFalse(MemoryImporter.isSafeZipEntryName("/etc/passwd"));
      assert.isFalse(MemoryImporter.isSafeZipEntryName("foo\\bar.json"));
      assert.isTrue(MemoryImporter.isSafeZipEntryName("export/conversations.json"));

      // Rejects Unix symlink entries inside zip archives
      const symlinkZipPath = NodePath.join(tempDir, "symlink.zip");
      NodeFS.writeFileSync(
        symlinkZipPath,
        buildZipBuffer([
          {
            name: "conversations.json",
            data: Buffer.from("/etc/passwd", "utf8"),
            externalFileAttributes: (0o120777 << 16) >>> 0,
          },
        ]),
      );
      const symlinkResult = yield* MemoryImporter.previewImport({
        format: "chatgpt",
        filePath: symlinkZipPath,
      }).pipe(Effect.result);
      assert.strictEqual(symlinkResult._tag, "Failure");
      if (symlinkResult._tag === "Failure") {
        assert.strictEqual(symlinkResult.failure.code, "unsafe_zip_entry");
      }

      // Rejects zip bombs even when central directory header lies about uncompressedSize
      const bombZipPath = NodePath.join(tempDir, "bomb.zip");
      const bombPayload = Buffer.alloc(MemoryImporter.MAX_IMPORT_JSON_BYTES + 4096, 0x20);
      NodeFS.writeFileSync(
        bombZipPath,
        buildZipBuffer([
          {
            name: "conversations.json",
            data: bombPayload,
            overrideUncompressedSize: 128,
          },
        ]),
      );
      const bombResult = yield* MemoryImporter.previewImport({
        format: "chatgpt",
        filePath: bombZipPath,
      }).pipe(Effect.result);
      assert.strictEqual(bombResult._tag, "Failure");
      if (bombResult._tag === "Failure") {
        assert.isTrue(
          bombResult.failure.code === "zip_read_failed" ||
            bombResult.failure.code === "zip_entry_too_large",
        );
      }
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
