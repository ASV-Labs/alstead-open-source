import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import { InferenceServerId, ProviderDriverKind, ProviderInstanceId } from "@alstead/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as MemoryHubStore from "./MemoryHubStore.ts";
import * as OutboundConsentGate from "./OutboundConsentGate.ts";

const makeTestLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrationLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* SqlClient.SqlClient;
      yield* runMigrations();
    }),
  ).pipe(Layer.provideMerge(sqliteLayer));
  const storeLayer = MemoryHubStore.layer.pipe(Layer.provideMerge(migrationLayer));
  return OutboundConsentGate.layer.pipe(Layer.provideMerge(storeLayer));
};

it.effect("strips memories unconditionally under never_send_memories", () =>
  Effect.gen(function* () {
    const store = yield* MemoryHubStore.MemoryHubStore;
    const gate = yield* OutboundConsentGate.OutboundConsentGate;
    const item = yield* store.upsertItem({
      category: "identity",
      title: "Location",
      content: "Lives in San Francisco",
      sourceKind: "manual",
      approved: true,
    });

    yield* gate.setPolicy({ policy: "never_send_memories" });
    const check = yield* gate.checkOutboundPrompt({
      prompt: "Search the web for weather",
      destination: "web_search",
      providerLabel: "web_search",
      selectedItems: [item],
    });
    assert.strictEqual(check.status, "stripped");
    assert.deepStrictEqual(check.selectedMemoryIds, []);

    const enforced = yield* gate.enforceTurnOutbound({
      destination: "cloud_provider",
      providerLabel: "Anthropic",
      selectedItems: [item],
    });
    assert.strictEqual(enforced.status, "stripped");
    assert.deepStrictEqual(enforced.allowedMemoryIds, []);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "requires single-use bound consent under ask_always and fails closed on replay/mismatch",
  () =>
    Effect.gen(function* () {
      const store = yield* MemoryHubStore.MemoryHubStore;
      const gate = yield* OutboundConsentGate.OutboundConsentGate;
      const item1 = yield* store.upsertItem({
        category: "work",
        title: "Project",
        content: "Building Workshop",
        sourceKind: "manual",
        approved: true,
      });
      const item2 = yield* store.upsertItem({
        category: "preferences",
        title: "Format",
        content: "Use concise bullets",
        sourceKind: "manual",
        approved: true,
      });

      const missingConsent = yield* gate
        .enforceTurnOutbound({
          destination: "cloud_provider",
          providerLabel: "Claude",
          selectedItems: [item1],
        })
        .pipe(Effect.result);
      assert.strictEqual(missingConsent._tag, "Failure");
      if (missingConsent._tag === "Failure") {
        assert.strictEqual(missingConsent.failure.code, "consent_required");
      }

      const check = yield* gate.checkOutboundPrompt({
        prompt: "Review architecture",
        destination: "cloud_provider",
        providerLabel: "Claude",
        selectedItems: [item1],
      });
      assert.strictEqual(check.status, "needs_consent");
      assert.isDefined(check.consentRequest);
      const consentId = check.consentRequest!.consentId;

      const resolved = yield* gate.resolveConsent({
        consentId,
        decision: "send_once",
      });
      assert.strictEqual(resolved.approved, true);
      assert.strictEqual(resolved.includeMemories, true);
      assert.strictEqual(resolved.approvedConsentId, consentId);

      // Mismatched memoryIds fail closed before consumption
      const scopeMismatch = yield* gate
        .enforceTurnOutbound({
          destination: "cloud_provider",
          providerLabel: "Claude",
          selectedItems: [item1, item2],
          approvedConsentId: consentId,
        })
        .pipe(Effect.result);
      assert.strictEqual(scopeMismatch._tag, "Failure");
      if (scopeMismatch._tag === "Failure") {
        assert.strictEqual(scopeMismatch.failure.code, "consent_scope_mismatch");
      }

      // Mismatched provider fails closed
      const providerMismatch = yield* gate
        .enforceTurnOutbound({
          destination: "cloud_provider",
          providerLabel: "OpenAI",
          selectedItems: [item1],
          approvedConsentId: consentId,
        })
        .pipe(Effect.result);
      assert.strictEqual(providerMismatch._tag, "Failure");

      // Valid single-use consumption succeeds once
      const allowed = yield* gate.enforceTurnOutbound({
        destination: "cloud_provider",
        providerLabel: "Claude",
        selectedItems: [item1],
        approvedConsentId: consentId,
      });
      assert.strictEqual(allowed.status, "allowed");
      assert.deepStrictEqual(allowed.allowedMemoryIds, [item1.id]);

      // Replay fails closed
      const replay = yield* gate
        .enforceTurnOutbound({
          destination: "cloud_provider",
          providerLabel: "Claude",
          selectedItems: [item1],
          approvedConsentId: consentId,
        })
        .pipe(Effect.result);
      assert.strictEqual(replay._tag, "Failure");
      if (replay._tag === "Failure") {
        assert.strictEqual(replay.failure.code, "consent_already_consumed");
      }
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "always_allow_provider trusts the provider and updates policy to allow_trusted_search",
  () =>
    Effect.gen(function* () {
      const store = yield* MemoryHubStore.MemoryHubStore;
      const gate = yield* OutboundConsentGate.OutboundConsentGate;
      const item = yield* store.upsertItem({
        category: "identity",
        title: "Name",
        content: "Charles",
        sourceKind: "manual",
        approved: true,
      });

      const check = yield* gate.checkOutboundPrompt({
        prompt: "Search docs",
        destination: "web_search",
        providerLabel: "Perplexity",
        selectedItems: [item],
      });
      assert.strictEqual(check.status, "needs_consent");

      yield* gate.resolveConsent({
        consentId: check.consentRequest!.consentId,
        decision: "always_allow_provider",
      });

      const followUpCheck = yield* gate.checkOutboundPrompt({
        prompt: "Search again",
        destination: "web_search",
        providerLabel: "Perplexity",
        selectedItems: [item],
      });
      assert.strictEqual(followUpCheck.status, "allowed");

      const untrustedCheck = yield* gate.checkOutboundPrompt({
        prompt: "Ask another cloud model",
        destination: "cloud_provider",
        providerLabel: "SomeOtherProvider",
        selectedItems: [item],
      });
      assert.strictEqual(untrustedCheck.status, "needs_consent");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("classifyProviderOutboundTarget distinguishes local private inference from cloud", () =>
  Effect.sync(() => {
    const ollamaId = InferenceServerId.make("ollama_local");
    const localInstanceId = ProviderInstanceId.make("local_ollama");
    const cloudInstanceId = ProviderInstanceId.make("claudeAgent");

    const settings = {
      inferenceServers: {
        [ollamaId]: {
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "",
          enabled: true,
        },
      },
      providerInstances: {
        [localInstanceId]: {
          driver: ProviderDriverKind.make("opencode"),
          inference: "local" as const,
          inferenceServerId: ollamaId,
        },
        [cloudInstanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude",
        },
      },
    };

    const localTarget = OutboundConsentGate.classifyProviderOutboundTarget({
      modelSelection: { instanceId: localInstanceId, model: "qwen3:32b" },
      settings,
    });
    assert.isFalse(localTarget.isOutbound);

    const cloudTarget = OutboundConsentGate.classifyProviderOutboundTarget({
      modelSelection: { instanceId: cloudInstanceId, model: "claude-sonnet-4-6" },
      settings,
    });
    assert.isTrue(cloudTarget.isOutbound);
    assert.strictEqual(cloudTarget.destination, "cloud_provider");
    assert.strictEqual(cloudTarget.providerLabel, "Claude");
  }),
);

it.effect(
  "evaluateSwarmOutboundConsent rejects multi-provider swarms when consent only covers one cloud provider",
  () =>
    Effect.gen(function* () {
      const store = yield* MemoryHubStore.MemoryHubStore;
      const gate = yield* OutboundConsentGate.OutboundConsentGate;
      const item = yield* store.upsertItem({
        category: "work",
        title: "Secret stack",
        content: "Private Effect architecture notes",
        sourceKind: "manual",
        approved: true,
      });

      const claudeId = ProviderInstanceId.make("claudeAgent");
      const openAiId = ProviderInstanceId.make("codex");
      const settings = {
        inferenceServers: {},
        providerInstances: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
          },
          [openAiId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "OpenAI",
          },
        },
      };

      // Mint and approve a consent grant bound only to Claude
      const claudeCheck = yield* gate.checkOutboundPrompt({
        prompt: "Audit architecture",
        destination: "web_search",
        providerLabel: "Claude",
        selectedItems: [item],
      });
      assert.strictEqual(claudeCheck.status, "needs_consent");
      const claudeResolved = yield* gate.resolveConsent({
        consentId: claudeCheck.consentRequest!.consentId,
        decision: "send_once",
      });

      // Multi-provider swarm (Slot 1 = Claude, Slot 2 = OpenAI) MUST fail closed instead of leaking to OpenAI
      const mixedFailure = yield* OutboundConsentGate.evaluateSwarmOutboundConsent(gate, {
        prompt: "Audit architecture",
        agents: [
          { instanceId: claudeId, model: "claude-sonnet-4-6" },
          { instanceId: openAiId, model: "gpt-5.4" },
        ],
        contextPolicy: "tools_research",
        selectedItems: [item],
        formattedContext:
          "<personal_memory_context>Private Effect architecture notes</personal_memory_context>",
        settings,
        approvedConsentId: claudeResolved.approvedConsentId!,
      }).pipe(Effect.result);
      assert.strictEqual(mixedFailure._tag, "Failure");
      if (mixedFailure._tag === "Failure") {
        assert.strictEqual(mixedFailure.failure.code, "consent_target_mismatch");
      }

      // Because it failed before consuming, the single-provider Claude swarm can still consume it
      const singleProviderAllowed = yield* OutboundConsentGate.evaluateSwarmOutboundConsent(gate, {
        prompt: "Audit architecture",
        agents: [
          { instanceId: claudeId, model: "claude-sonnet-4-6" },
          { instanceId: claudeId, model: "claude-opus-4-6" },
        ],
        contextPolicy: "tools_research",
        selectedItems: [item],
        formattedContext:
          "<personal_memory_context>Private Effect architecture notes</personal_memory_context>",
        settings,
        approvedConsentId: claudeResolved.approvedConsentId!,
      });
      assert.strictEqual(singleProviderAllowed.status, "allowed");

      // Under allow_trusted_search with only Claude trusted, a [Claude, OpenAI] swarm still requires consent for OpenAI
      yield* gate.setPolicy({
        policy: "allow_trusted_search",
        trustedProviders: ["Claude"],
      });
      const untrustedSecondProvider = yield* OutboundConsentGate.evaluateSwarmOutboundConsent(
        gate,
        {
          prompt: "Audit architecture",
          agents: [
            { instanceId: claudeId, model: "claude-sonnet-4-6" },
            { instanceId: openAiId, model: "gpt-5.4" },
          ],
          contextPolicy: "tools_research",
          selectedItems: [item],
          formattedContext:
            "<personal_memory_context>Private Effect architecture notes</personal_memory_context>",
          settings,
        },
      );
      assert.strictEqual(untrustedSecondProvider.status, "needs_consent");
      if (untrustedSecondProvider.status === "needs_consent") {
        assert.strictEqual(untrustedSecondProvider.request.providerLabel, "OpenAI");
      }

      // Approving consent for OpenAI allows the [Claude (trusted), OpenAI (consented)] swarm
      const openAiResolved = yield* gate.resolveConsent({
        consentId:
          untrustedSecondProvider.status === "needs_consent"
            ? untrustedSecondProvider.request.consentId
            : "",
        decision: "send_once",
      });
      const trustedPlusConsented = yield* OutboundConsentGate.evaluateSwarmOutboundConsent(gate, {
        prompt: "Audit architecture",
        agents: [
          { instanceId: claudeId, model: "claude-sonnet-4-6" },
          { instanceId: openAiId, model: "gpt-5.4" },
        ],
        contextPolicy: "tools_research",
        selectedItems: [item],
        formattedContext:
          "<personal_memory_context>Private Effect architecture notes</personal_memory_context>",
        settings,
        approvedConsentId: openAiResolved.approvedConsentId!,
      });
      assert.strictEqual(trustedPlusConsented.status, "allowed");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "blocks untrusted cloud providers on web_search under allow_trusted_search and rejects forged or policy-downgrading resolveConsent",
  () =>
    Effect.gen(function* () {
      const store = yield* MemoryHubStore.MemoryHubStore;
      const gate = yield* OutboundConsentGate.OutboundConsentGate;
      const item = yield* store.upsertItem({
        category: "identity",
        title: "Secret",
        content: "Private API design",
        sourceKind: "manual",
        approved: true,
      });

      // Under allow_trusted_search with empty trustedProviders or only ["web_search"],
      // local web_search is allowed, but untrusted cloud providers on web_search still need consent.
      yield* gate.setPolicy({ policy: "allow_trusted_search", trustedProviders: ["web_search"] });
      const localWeb = yield* gate.checkOutboundPrompt({
        prompt: "Search the web",
        destination: "web_search",
        providerLabel: "web_search",
        selectedItems: [item],
      });
      assert.strictEqual(localWeb.status, "allowed");

      const untrustedCloudWeb = yield* gate.checkOutboundPrompt({
        prompt: "Search the web",
        destination: "web_search",
        providerLabel: "UntrustedCloud",
        selectedItems: [item],
      });
      assert.strictEqual(untrustedCloudWeb.status, "needs_consent");

      // Forged unknown consentId must fail closed.
      const forged = yield* gate
        .resolveConsent({
          consentId: "forged-consent-id",
          decision: "send_once",
          destination: "cloud_provider",
          providerLabel: "UntrustedCloud",
          memoryIds: [item.id],
        })
        .pipe(Effect.result);
      assert.strictEqual(forged._tag, "Failure");
      if (forged._tag === "Failure") {
        assert.strictEqual(forged.failure.code, "consent_invalid");
      }

      // always_allow_provider cannot downgrade never_send_memories.
      yield* gate.setPolicy({ policy: "never_send_memories" });
      const downgrade = yield* gate
        .resolveConsent({
          consentId: untrustedCloudWeb.consentRequest!.consentId,
          decision: "always_allow_provider",
        })
        .pipe(Effect.result);
      assert.strictEqual(downgrade._tag, "Failure");
      if (downgrade._tag === "Failure") {
        assert.strictEqual(downgrade.failure.code, "consent_policy_locked");
      }
      const afterPolicy = yield* gate.getPolicy();
      assert.strictEqual(afterPolicy.policy, "never_send_memories");
    }).pipe(Effect.provide(makeTestLayer())),
);
