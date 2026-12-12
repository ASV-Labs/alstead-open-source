# Alstead Workshop Relay (`infra/relay`)

> [!NOTE]
> Alstead Workshop is Apache-2.0 open-source and never requires a hosted relay. Deploy this Worker
> yourself on your own Cloudflare account, then connect from **Settings → Connections** (see
> [Connect setup](../../docs/operations/connect-setup.md)).

The relay is the optional remote-access control plane for Alstead Workshop. It helps clients discover and connect to
remote environments, manages the cloud-side records needed for those connections, and delivers
optional mobile notifications and Live Activities.

The relay is intentionally not in the hot path for normal Workshop traffic. After a client connects,
regular API and WebSocket traffic goes directly between that client and the selected environment.
See the [Connect architecture note](../../docs/internals/haven-connect.md) for the larger system
design.

## Responsibilities

The relay currently owns:

- Linking Alstead Workshop environments to a cloud account.
- Provisioning and tracking managed environment endpoints.
- Issuing short-lived credentials used to connect clients to linked environments.
- Listing linked environments and registered mobile devices for an account.
- Registering mobile notification preferences and APNs or FCM tokens.
- Receiving published agent activity and delivering notifications or Live Activity updates.
- Persisting relay state and exposing relay-specific traces for diagnostics.

The environment server and relay have separate credentials and trust boundaries. Read
[Environment Authentication Profile](../../docs/internals/environment-auth.md) before changing token,
credential, or authorization behavior.

## Code Map

- [`alchemy.run.ts`](./alchemy.run.ts) defines the deployed Alchemy stack.
- [`src/worker.ts`](./src/worker.ts) wires Cloudflare bindings, runtime layers, queues, and HTTP APIs.
- [`src/http/Api.ts`](./src/http/Api.ts) contains the relay HTTP handlers and authentication
  boundaries.
- [`src/environments`](./src/environments) contains environment linking, credentials, endpoint
  provisioning, and connection flows.
- [`src/agentActivity`](./src/agentActivity) contains mobile device registration, activity state,
  APNs and FCM delivery, and queue processing.
- [`src/auth`](./src/auth) contains relay token and DPoP proof handling, and Alstead Connect token
  checks, allowance calls and admission.
- [`src/persistence/schema.ts`](./src/persistence/schema.ts) defines persisted relay state. Keep
  schema and migration changes together.

Shared request and response schemas live in
[`packages/contracts/src/relay.ts`](../../packages/contracts/src/relay.ts). Shared client-side relay
calls live in
[`packages/client-runtime/src/relay/managedRelay.ts`](../../packages/client-runtime/src/relay/managedRelay.ts).

## Working Locally

Install dependencies from the repository root, then run relay-focused checks from this directory:

```sh
vp install
cd infra/relay
vp test run
vp run typecheck
```

To run a smaller test set while iterating:

```sh
vp test run src/environments/EnvironmentLinker.test.ts
```

Before considering a change complete, run the repository-wide checks from the root:

```sh
vp check
vp run typecheck
```

Backend changes should include tests. Prefer testing the real business logic with external
dependencies represented at their boundary rather than mocking internal behavior.

## Deployment

The relay deploys with the Alchemy CLI (`vp run --filter t3code-relay deploy` is `alchemy deploy`
in this directory):

```sh
vp run --filter t3code-relay deploy
```

The stack provisions the Cloudflare Worker and queues, managed endpoint resources, and database
connectivity. It exports no traces and needs no tracing account (see
[Relay Observability](../../docs/operations/relay-observability.md)). Copy [`infra/relay/.env.example`](./.env.example) to
`infra/relay/.env` and fill in the deployment-specific values before deploying. Alchemy loads that
file from the relay directory. Runtime secrets include Clerk (or, in Alstead mode, the relay service
key that signs allowance calls; see [Alstead Connect on the relay](./sql/alstead-connect.md)), APNs,
and optional FCM credentials. Set
`APNS_ENABLED=false` for an Android-only development deployment without Apple credentials. Production adopts
the configured API and tunnel DNS zones as retained Cloudflare resources. Personal stages reference
the production-owned zones.

The owner stage, `prod` unless `RELAY_OWNER_STAGE` names another, owns the retained PlanetScale
database and adopts the DNS zones. Every other stage references them and provisions an isolated
PlanetScale branch and runtime role for local development, so deploy the owner before creating
developer stages. `RELAY_DATABASE_NAME`, `RELAY_DATABASE_CLUSTER_SIZE` and `RELAY_DATABASE_REPLICAS`
set the database the owner creates (defaults `t3coderelay`, `PS_80`, `2`; create-only), and an
existing database of that name is adopted:

```sh
vp run --filter t3code-relay deploy -- --stage prod
vp run --filter t3code-relay deploy -- --env-file .env.local
```

Alchemy defaults personal deployments to the `dev_$USER` stage. Relay custom domains apply the same
DNS-safe sanitization as Alchemy physical resource names, so `prod` uses
`relay.<RELAY_API_ZONE_NAME>` and `dev_alice` uses
`relay-dev-alice.<RELAY_API_ZONE_NAME>`. Managed environment endpoints are provisioned below
`RELAY_TUNNEL_ZONE_NAME`, which may be a different Cloudflare zone. Production tunnel hostnames use
`prod-<digest>.<RELAY_TUNNEL_ZONE_NAME>`; personal stages use
`<stage>-<digest>.<RELAY_TUNNEL_ZONE_NAME>`. `RELAY_DOMAIN` remains available as an explicit API
domain override.

The stack's `PublishClientConfig` action ([`src/clientConfig.ts`](./src/clientConfig.ts)) writes the
deployed relay URL into the repository-root `.env` and removes any trace-export settings an earlier
deploy wrote there, so subsequent source builds point at the relay that was just deployed without
copying values manually. It runs only when one of those outputs changed, and `T3CODE_RELAY_CLIENT_CONFIG_ENV` redirects it to another file.

The account-scoped credentials (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
`PLANETSCALE_ORGANIZATION`, `PLANETSCALE_API_TOKEN_ID`, `PLANETSCALE_API_TOKEN`) are consumed by
Alchemy while provisioning and are not bound into the relay Worker. Runtime secrets (`CLERK_SECRET_KEY` or `ALSTEAD_CONNECT_RELAY_SERVICE_KEY`,
`APNS_PRIVATE_KEY`, and optionally `FCM_SERVICE_ACCOUNT`) are bound into the Worker. The relay's
database is always its own PlanetScale database; in Alstead mode it never connects to Alstead's, and a deploy
with the retired `ALSTEAD_HYPERDRIVE_ID` still set fails (see the
[cutover](./sql/alstead-connect.md#cutover-from-alsteads-database)). Nothing deploys automatically: run the commands
above from a checkout.

See:

- [Connect setup](../../docs/operations/connect-setup.md) for Clerk keys, JWT templates, and sign-up restrictions.
- [Relay Observability](../../docs/operations/relay-observability.md) for deployment tracing and diagnostics.
- [Connect architecture](../../docs/internals/haven-connect.md) for environment linking and trust boundaries.
