# Alstead Connect on the relay

Not applied. Do not run this against production, and do not provision keys from this repository.

Alstead mode is on when the Alstead settings in [`.env.example`](../.env.example) are set. All of them are then required; anything incomplete or invalid fails the deploy instead of falling back to Clerk.

## Database

The relay keeps its own PlanetScale database (D13), provisioned by the Alchemy stack exactly as in Clerk mode. It holds relay state only. The relay has no role, Hyperdrive binding or network path to Alstead's Postgres, and never calls `plane.connect_allowance` itself.

## Allowance call

How many computers an owner may link comes from Alstead over HTTPS: `POST ${ALSTEAD_AUTH_PUBLIC_URL}/api/connect/allowance`, signed with the relay service key. The wire format is section 9a of the vendored contract ([`alsteadContract.ts`](../../../packages/contracts/src/alsteadContract.ts)); the client is [`AlsteadConnectAllowance.ts`](../src/auth/AlsteadConnectAllowance.ts), and its test reproduces the contract's fixed vector.

- Every call has a fresh 16-byte nonce and the current `iat`, so the relay's clock must be within 60 seconds of Alstead's. Redirects are refused and a call gives up after 3 seconds.
- A well-formed 200 is cached per owner for `max_age`, at most 60 seconds (at most 10 seconds for an allowance of `0`, so an upgrade is seen quickly), in each Worker isolate. Failures are never cached. Admission may use a cached answer; the sweep never does (see below).
- Any non-200, timeout, network error or body other than exactly `{"allowance":0|1,"max_age":n}` denies a new link, connect or recovery (`allowance_unavailable`). Clients get a retryable 503, `RelayEnvironmentLinkUnavailableError` with reason `alstead_allowance_unavailable`, not the 401 `not_authorized` an allowance of `0` gets. It never releases an existing link.
- A failure of the relay's own database while admitting (the owner lock, the link count, or the transaction itself) gets the same retryable 503. The span carries `relay.alstead.admission_failure` (`allowance_unavailable`, `query_failed` or `sql_error`) to tell them apart.

## Relay service key

The relay signs with one Ed25519 private key, a Worker secret. Generate a pair outside this repository, for example:

```sh
node -e 'const k=require("node:crypto").generateKeyPairSync("ed25519").privateKey.export({format:"jwk"});console.log(JSON.stringify(k))'
```

- Relay: `ALSTEAD_CONNECT_RELAY_SERVICE_KEY` is that JWK, exactly `kty`, `crv`, `x` and `d`; `ALSTEAD_CONNECT_RELAY_SERVICE_KID` is its kid (1–64 letters, digits, `_` or `-`). The deploy checks that `d` derives `x`, refuses the RFC 8032 test key, and refuses a key whose `x` equals `ALSTEAD_CONNECT_KEY_CURRENT` or `ALSTEAD_CONNECT_KEY_PREVIOUS` (Alstead refuses that too).
- Alstead: `ALSTEAD_CONNECT_RELAY_SERVICE_KEYS` gets only `[{"kid":"…","x":"…"}]`. Never give Alstead `d`.

To rotate: add the new public key as Alstead's second entry and deploy Alstead, switch the relay's kid and key and deploy the relay, then make the new key Alstead's only entry. Requests are valid for 60 seconds, so the old key can go as soon as the relay has switched.

## Relay-side lock

The allowance is read before the owner's transaction opens, so a slow Alstead never holds a relay connection or the lock. Then, inside one transaction on the relay database:

```sql
SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0));
SELECT environment_id, created_at
FROM public.relay_environment_links
WHERE user_id = $1 AND revoked_at IS NULL
FOR UPDATE;
```

A new link, connect, or recovery is admitted only when the allowance is `1` and the locked count of the owner's other active links is below it.

The 5-minute sweep asks Alstead for each owner's allowance live, never from the cache, and skips the owner unless the answer is authoritative. Calls go out in a fresh random order, spaced by `ALSTEAD_SWEEP_OWNER_SPACING_MS` (250), and stop after `ALSTEAD_SWEEP_BUDGET_MS` (60000) so a large sweep never spends the rate limit admissions need; owners the pass does not reach keep their links until a later pass.

An owner at `0` is released only on a second `0` from a later pass at least a sweep interval after the first (pass starts at least 4 minutes 30 seconds apart, allowing for cron jitter). The first `0` is kept in the relay's own `relay_alstead_downgrade_pending` table (`user_id`, `first_zero_seen_at`); any answer of `1` forgets it, and so does the owner having no active link left. No answer, or a pass that does not reach the owner, keeps it. So a single bad answer from Alstead releases nothing, and a real downgrade loses its computers on the next pass, about five minutes later. An owner with more links than an allowance of `1` is released in the pass that reads it.

Before releasing anything the sweep counts the owners that would lose links. If that is more than `ALSTEAD_SWEEP_MAX_RELEASED_OWNERS` (5), or, once Alstead answered for at least `ALSTEAD_SWEEP_FRACTION_MIN_OWNERS` (20) owners, more than `ALSTEAD_SWEEP_MAX_RELEASED_FRACTION` (0.2) of them (from two owners up), the circuit breaker releases nothing in that pass and logs one error, `Alstead downgrade sweep tripped its circuit breaker and released nothing`, with `relay.alstead.sweep.breaker_tripped: true` and the counts (also set on the cron span). Below 20 answered owners only the absolute cap applies: in a small fleet two ordinary lapses are already a large fraction. Alert on that message. It keeps tripping every pass until Alstead's answers look normal again or the limits are raised for a real mass downgrade.

For each owner that passes, the sweep asks Alstead live once more and goes on only if the answer is still the same. Then:

1. Under the per-owner lock, in one short transaction, it picks the links over the allowance (oldest first) and claims each one's tunnel by bumping its allocation generation, as every managed-endpoint mutation does.
2. With the lock let go and no transaction open, it deletes the claimed tunnels at Cloudflare. A delete only happens while the allocation is still at the claimed generation, so a host that restarts or relinks after the claim keeps its tunnel.
3. Under the lock again, it re-reads the links and revokes a counted row only when its tunnel went and the link is still over:

```sql
UPDATE public.relay_environment_links
SET revoked_at = now(), updated_at = now()
WHERE user_id = $1 AND environment_id = $2 AND revoked_at IS NULL
RETURNING environment_id
```

A failed claim, a release throw, or a release outbid by a newer generation leaves the row active so the next sweep retries. A relink that drops the row back under the allowance is not revoked.

## Cutover from Alstead's database

Until 8 Nov 2026 an Alstead-mode relay kept its state in Alstead's own Postgres through an existing Hyperdrive binding chosen by `ALSTEAD_HYPERDRIVE_ID`. That path is gone, and a deploy with `ALSTEAD_HYPERDRIVE_ID` still set (non-blank) fails instead of quietly switching the stage to the relay's own database.

As far as is known, no relay stage was ever deployed in Alstead mode to production as of 8 Nov 2026. Do not rely on that: check every stage, production included, before the first Alstead-mode deploy of this version.

- **Deploy settings.** Look for `ALSTEAD_HYPERDRIVE_ID` or `ALSTEAD_AUTH_PUBLIC_URL` in each stage's deploy environment: the `.env` files and CI or shell environments `alchemy deploy` ran with. Neither present means the stage was never in Alstead mode.
- **Deployed Worker.** In the Cloudflare dashboard (Workers & Pages, the stage's relay Worker, Settings, Bindings and Variables), an `ALSTEAD_AUTH_PUBLIC_URL` variable means Alstead mode. Compare the id of the `RelayHyperdrive` binding with the Hyperdrive configuration the stack creates (the stack's `hyperdriveName` output, or `wrangler hyperdrive list`); a different id, or one whose origin is Alstead's database, means the stage used Alstead's database.
- **Alstead's database.** With a read-only role, `SELECT to_regclass('public.relay_environment_links')` returns null if no relay ever wrote there. If the table exists, `SELECT count(*) FROM public.relay_environment_links WHERE revoked_at IS NULL` and the same over `public.relay_managed_endpoint_allocations` show how much state would be stranded.

If a stage did run against Alstead's database, its links, environment credentials and tunnel allocations stay there and the relay's own database does not have them. Removing `ALSTEAD_HYPERDRIVE_ID` and deploying makes that state unreachable:

1. **Links must be re-made.** Before deploying, export the owners and computers from Alstead's `public.relay_environment_links` (`revoked_at IS NULL`) so they can be told. After the deploy each of those computers shows as not linked and its stored relay credential no longer authenticates; the owner turns remote access on again on that computer, which links it into the relay's own database (subject to the allowance as usual).
2. **Orphan tunnels must be cleaned by hand.** Tunnel names derive from the stage, owner and computer, so a computer that is relinked adopts its old tunnel by name. Tunnels of computers that are never relinked have no allocation row in the relay's database; the reaper counts them as `skippedOrphan` and never deletes them. Run `pnpm tunnels:census` (read-only) to see them per stage, match them against the exported `relay_managed_endpoint_allocations` rows (`tunnel_id`, `tunnel_name`, `dns_record_id`, `hostname`), and once the owner has had time to relink, delete each leftover tunnel and its CNAME in the managed-endpoint zone (Cloudflare dashboard, `cloudflared tunnel delete`, or the API).
3. Leave the relay tables in Alstead's database to Alstead's owner to drop once nothing above needs them.

## Token scopes

Alstead issues two scopes; the relay accepts no other, including the earlier single `connect` scope.

- `connect:manage` (native, desktop and CLI grants, and Alstead's own server-side calls) is the only scope the shared bearer routes accept: `GET /v1/environments`, `GET /v1/client/devices`, `GET /v2/client/devices`, `POST /v1/client/environment-links`, `POST /v1/client/environment-link-challenges`, `DELETE /v1/client/environment-links/:environmentId` and its `/tunnel` release. It can also be exchanged at `POST /v1/client/dpop-token` for unbound environment access, because native clients list the owner's linked computers and then connect to whichever one the user picks.
- `connect:frame` is the five-minute token Alstead hands to one tunnel-origin Workshop iframe. It must carry `eid`, the relay environment id it was minted for, and is refused on every shared bearer route. At `POST /v1/client/dpop-token` it may only request `environment:connect` and `environment:status`; the issued DPoP token carries the same `eid`, and `POST /v1/environments/:environmentId/connect` or `/status` for any other environment returns 401. A frame token longer than 300 seconds is refused wherever it is presented.

Clerk deployments (no Alstead settings) are unchanged: Clerk-derived DPoP tokens carry no environment binding.

## Routes that stay open for a Free owner

These existing authenticated routes do not ask for an allowance:

- `GET /v1/environments`
- `DELETE /v1/client/environment-links/:environmentId`

Shared bearer routes accept a trusted-issuer `connect:manage` token up to 900 seconds. Web and frame tokens remain 300 seconds at minting. Do not add a relay `/api/connect/computers` route.
