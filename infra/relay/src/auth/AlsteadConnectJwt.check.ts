import * as NodeCrypto from "node:crypto";

import {
  admissionFromAllowance,
  linksToRelease,
  parseAllowanceResponse,
} from "./AlsteadConnectAllowance.ts";
import {
  ALSTEAD_CONNECT_FRAME_SCOPE,
  ALSTEAD_CONNECT_MANAGE_SCOPE,
  normalizeAuthPublicUrl,
  verifyAlsteadConnectJwt,
  type AlsteadConnectKey,
} from "./AlsteadConnectJwt.ts";

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function tokenFor(input: {
  readonly privateKey: ReturnType<typeof NodeCrypto.generateKeyPairSync>["privateKey"];
  readonly kid: string;
  readonly payload: Record<string, unknown>;
  readonly header?: Record<string, unknown>;
}): string {
  const header = { alg: "EdDSA", typ: "JWT", kid: input.kid, ...input.header };
  const encodedHeader = b64url(Buffer.from(JSON.stringify(header)));
  const encodedPayload = b64url(Buffer.from(JSON.stringify(input.payload)));
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`);
  const signature = NodeCrypto.sign(null, signingInput, input.privateKey);
  return `${encodedHeader}.${encodedPayload}.${b64url(signature)}`;
}

function rawPublicKey(
  publicKey: ReturnType<typeof NodeCrypto.generateKeyPairSync>["publicKey"],
): Uint8Array {
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return new Uint8Array(Buffer.from(jwk.x, "base64url"));
}

const currentPair = NodeCrypto.generateKeyPairSync("ed25519");
const previousPair = NodeCrypto.generateKeyPairSync("ed25519");
const current: AlsteadConnectKey = {
  kid: "current",
  rawPublicKey: rawPublicKey(currentPair.publicKey),
};
const previous: AlsteadConnectKey = {
  kid: "previous",
  rawPublicKey: rawPublicKey(previousPair.publicKey),
};
const config = {
  issuer: "https://auth.example.test/",
  current,
  previous,
};
const now = 1_700_000_000;

function payload(lifetime: number, extra: Record<string, unknown> = {}) {
  return {
    iss: "https://auth.example.test",
    aud: "alstead-connect-relay",
    sub: "owner-1",
    wid: "workspace-1",
    sid: "session-1",
    scope: "connect:manage",
    jti: "jti-1",
    iat: now,
    exp: now + lifetime,
    plan: "personal",
    ...extra,
  };
}

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`pass ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`fail ${name}`, error instanceof Error ? error.message : error);
  }
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

await check("normalizes the issuer without a trailing slash", async () => {
  assert(
    normalizeAuthPublicUrl("https://auth.example.test/") === "https://auth.example.test",
    "slash",
  );
});

await check("accepts a 300 second browser token and ignores a plan claim", async () => {
  const verified = await verifyAlsteadConnectJwt({
    token: tokenFor({ privateKey: currentPair.privateKey, kid: "current", payload: payload(300) }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(verified.ok && verified.claims.sub === "owner-1", "subject");
});

await check("rejects a browser token longer than 300 seconds", async () => {
  const verified = await verifyAlsteadConnectJwt({
    token: tokenFor({ privateKey: currentPair.privateKey, kid: "current", payload: payload(301) }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!verified.ok && verified.reason === "lifetime", "lifetime");
});

await check("accepts a 900 second mobile token and the previous key", async () => {
  const verified = await verifyAlsteadConnectJwt({
    token: tokenFor({
      privateKey: previousPair.privateKey,
      kid: "previous",
      payload: payload(900),
    }),
    config,
    nowEpochSeconds: now,
    clientClass: "mobile",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(verified.ok && verified.claims.kid === "previous", "rotation");
});

await check("rejects a mobile token longer than 900 seconds", async () => {
  const verified = await verifyAlsteadConnectJwt({
    token: tokenFor({ privateKey: currentPair.privateKey, kid: "current", payload: payload(901) }),
    config,
    nowEpochSeconds: now,
    clientClass: "mobile",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!verified.ok && verified.reason === "lifetime", "lifetime");
});

await check("rejects a wrong issuer, audience, scope, algorithm, and jku", async () => {
  const badIssuer = await verifyAlsteadConnectJwt({
    token: tokenFor({
      privateKey: currentPair.privateKey,
      kid: "current",
      payload: payload(60, { iss: "https://other.example" }),
    }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!badIssuer.ok && badIssuer.reason === "issuer", "issuer");
  const badAudience = await verifyAlsteadConnectJwt({
    token: tokenFor({
      privateKey: currentPair.privateKey,
      kid: "current",
      payload: payload(60, { aud: "other" }),
    }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!badAudience.ok && badAudience.reason === "audience", "audience");
  const badScope = await verifyAlsteadConnectJwt({
    token: tokenFor({
      privateKey: currentPair.privateKey,
      kid: "current",
      payload: payload(60, { scope: "admin" }),
    }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!badScope.ok && badScope.reason === "scope", "scope");
  const badAlg = await verifyAlsteadConnectJwt({
    token: tokenFor({
      privateKey: currentPair.privateKey,
      kid: "current",
      payload: payload(60),
      header: { alg: "HS256" },
    }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!badAlg.ok && badAlg.reason === "alg", "alg");
  const badJku = await verifyAlsteadConnectJwt({
    token: tokenFor({
      privateKey: currentPair.privateKey,
      kid: "current",
      payload: payload(60),
      header: { jku: "https://evil.example/jwks" },
    }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!badJku.ok && badJku.reason === "jku", "jku");
});

await check("rejects an unknown kid and an expired token", async () => {
  const unknown = await verifyAlsteadConnectJwt({
    token: tokenFor({ privateKey: currentPair.privateKey, kid: "other", payload: payload(60) }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!unknown.ok && unknown.reason === "kid", "kid");
  const expired = await verifyAlsteadConnectJwt({
    token: tokenFor({ privateKey: currentPair.privateKey, kid: "current", payload: payload(60) }),
    config,
    nowEpochSeconds: now + 60,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!expired.ok && expired.reason === "expired", "expired");
  const slightSkew = await verifyAlsteadConnectJwt({
    token: tokenFor({
      privateKey: currentPair.privateKey,
      kid: "current",
      payload: { ...payload(60), iat: now + 1, exp: now + 61 },
    }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(slightSkew.ok, "1s forward iat skew accepted");
  const excessiveSkew = await verifyAlsteadConnectJwt({
    token: tokenFor({
      privateKey: currentPair.privateKey,
      kid: "current",
      payload: { ...payload(60), iat: now + 6, exp: now + 66 },
    }),
    config,
    nowEpochSeconds: now,
    clientClass: "browser",
    scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
  });
  assert(!excessiveSkew.ok && excessiveSkew.reason === "expired", "6s forward iat skew rejected");
});

await check("binds a frame token to its environment and caps it at 300 seconds", async () => {
  const both = [ALSTEAD_CONNECT_MANAGE_SCOPE, ALSTEAD_CONNECT_FRAME_SCOPE] as const;
  const frame = (lifetime: number, extra: Record<string, unknown> = {}) =>
    verifyAlsteadConnectJwt({
      token: tokenFor({
        privateKey: currentPair.privateKey,
        kid: "current",
        payload: payload(lifetime, { scope: "connect:frame", eid: "env-1", ...extra }),
      }),
      config,
      nowEpochSeconds: now,
      clientClass: "mobile",
      scopes: both,
    });
  const bound = await frame(300);
  assert(bound.ok && bound.claims.eid === "env-1", "eid");
  const long = await frame(301);
  assert(!long.ok && long.reason === "lifetime", "frame lifetime");
  const unbound = await frame(60, { eid: undefined });
  assert(!unbound.ok && unbound.reason === "claim", "missing eid");
  const odd = await frame(60, { eid: "env/../other" });
  assert(!odd.ok && odd.reason === "claim", "eid format");
});

await check(
  "refuses a frame token where only management is accepted, and the old scope",
  async () => {
    const frameOnManage = await verifyAlsteadConnectJwt({
      token: tokenFor({
        privateKey: currentPair.privateKey,
        kid: "current",
        payload: payload(60, { scope: "connect:frame", eid: "env-1" }),
      }),
      config,
      nowEpochSeconds: now,
      clientClass: "shared",
      scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
    });
    assert(!frameOnManage.ok && frameOnManage.reason === "scope", "frame on manage route");
    const legacy = await verifyAlsteadConnectJwt({
      token: tokenFor({
        privateKey: currentPair.privateKey,
        kid: "current",
        payload: payload(60, { scope: "connect" }),
      }),
      config,
      nowEpochSeconds: now,
      clientClass: "shared",
      scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE, ALSTEAD_CONNECT_FRAME_SCOPE],
    });
    assert(!legacy.ok && legacy.reason === "scope", "legacy scope");
    const manageWithEid = await verifyAlsteadConnectJwt({
      token: tokenFor({
        privateKey: currentPair.privateKey,
        kid: "current",
        payload: payload(60, { eid: "env-1" }),
      }),
      config,
      nowEpochSeconds: now,
      clientClass: "shared",
      scopes: [ALSTEAD_CONNECT_MANAGE_SCOPE],
    });
    assert(!manageWithEid.ok && manageWithEid.reason === "claim", "manage with eid");
  },
);

await check("admits only on an authoritative allowance of 1", async () => {
  const one = parseAllowanceResponse(200, '{"allowance":1,"max_age":60}');
  assert(admissionFromAllowance(one) === "admit", "admit");
  const zero = parseAllowanceResponse(200, '{"allowance":0,"max_age":60}');
  assert(admissionFromAllowance(zero) === "deny", "deny");
  const two = parseAllowanceResponse(200, '{"allowance":2,"max_age":60}');
  assert(two._tag === "Unavailable" && admissionFromAllowance(two) === "deny", "two");
  const failed = parseAllowanceResponse(503, '{"error":"connect_unavailable"}');
  assert(admissionFromAllowance(failed) === "deny", "failure");
});

await check("releases the oldest links first and keeps the allowance", async () => {
  const released = linksToRelease(
    [
      { environmentId: "new", createdAt: "2026-10-19T03:00:00Z" },
      { environmentId: "old", createdAt: "2026-10-19T01:00:00Z" },
      { environmentId: "mid", createdAt: "2026-10-19T02:00:00Z" },
    ],
    1,
  );
  assert(released.map((row) => row.environmentId).join(",") === "old,mid", "order");
  assert(
    linksToRelease([{ environmentId: "only", createdAt: "2026-10-19T01:00:00Z" }], 0).length === 1,
    "free",
  );
});

console.log(`tests ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
