import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // One row per inference gateway request: who asked, where it ran, and how it went, including why
  // the watchdog stopped it. Measurements only; prompts and responses are never stored. Rows older
  // than 30 days are pruned.
  yield* sql`
    CREATE TABLE IF NOT EXISTS inference_requests (
      request_id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      model TEXT NOT NULL,
      thread_id TEXT,
      run_id TEXT,
      parent_run_id TEXT,
      purpose TEXT NOT NULL,
      status TEXT NOT NULL,
      fallback_from TEXT,
      static_prefix_hash TEXT,
      received_at INTEGER NOT NULL,
      queue_wait_ms INTEGER,
      ttft_ms INTEGER,
      decode_ms INTEGER,
      duration_ms INTEGER,
      prompt_tokens INTEGER,
      cached_prompt_tokens INTEGER,
      completion_tokens INTEGER,
      stop_reason TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_inference_requests_received
    ON inference_requests(received_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_inference_requests_thread
    ON inference_requests(thread_id, received_at) WHERE thread_id IS NOT NULL
  `;
});
