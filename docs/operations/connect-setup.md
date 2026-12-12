# Managed remote access setup

Managed remote access is off in a source build. Remote access works without it over a LAN,
Tailscale, or SSH. This runbook is for turning it on: Sign in with Alstead for identity and a relay
you deploy from `infra/relay`. Sign in with Alstead works on its own: a build with the
`T3CODE_ALSTEAD_*` values and no `T3CODE_RELAY_URL` offers sign-in in the app and
`alstead connect login` / `logout` in the CLI, without any remote-access feature. The [architecture note](../internals/haven-connect.md) explains the
trust boundaries; the [relay README](../../infra/relay/README.md#deployment) owns relay
provisioning, and [Alstead Connect on the relay](../../infra/relay/sql/alstead-connect.md)
covers the relay's Alstead settings, its allowance signing key, and token scopes.

## Public application configuration

Set these values in the repository-root `.env` or `.env.local` (start from `.env.example`):

```dotenv
T3CODE_ALSTEAD_AUTH_URL=https://alstead.example.com
T3CODE_ALSTEAD_WEB_CLIENT_ID=<web client ID>
T3CODE_ALSTEAD_DESKTOP_CLIENT_ID=<desktop client ID>
T3CODE_ALSTEAD_CLI_CLIENT_ID=<CLI client ID>
T3CODE_ALSTEAD_MOBILE_CLIENT_ID=workshop-mobile
T3CODE_RELAY_URL=https://relay.example.com
```

Process variables take precedence over `.env.local`, then `.env`. Use these canonical names; the
build loader supplies framework-specific aliases. They are public identifiers: no client secret
exists for any of these clients.

Web, desktop, mobile and bundled-server builds embed the values, so set them before building. A build
without `T3CODE_ALSTEAD_AUTH_URL` and `T3CODE_RELAY_URL` has no cloud sign-in at all. The macOS
release workflow pins the Alstead values per channel (production or staging) instead of taking them
from the runner's environment. The server also reads `T3CODE_ALSTEAD_AUTH_URL`,
`T3CODE_ALSTEAD_CLI_CLIENT_ID` and `T3CODE_RELAY_URL` at runtime, and those override the built-in
values.

`T3CODE_PHONE_APP_URL` (optional, https) is the one link **Use from your phone** shows as a QR code
for getting the phone app, such as a page that sends each phone to its store. Unset, the desktop
app gives text-only instructions.

Copy `infra/relay/.env.example` to `infra/relay/.env` for relay deployment settings. One stage, the
owner (`RELAY_OWNER_STAGE`, `prod` by default), creates the retained database and adopts the DNS
zones; every other stage references them, so deploy the owner first. A deployment with no
production relay yet, such as Alstead's staging relay, sets `RELAY_OWNER_STAGE` to its own stage and
sizes the database with `RELAY_DATABASE_NAME`, `RELAY_DATABASE_CLUSTER_SIZE` and
`RELAY_DATABASE_REPLICAS` (for example `alstead-relay`, `PS_5`, `0`). A database already created
under that name is adopted. The stack's `PublishClientConfig` action writes the resulting relay URL
back to the root `.env`.

The relay, the phone app and relay clients export no traces, so a relay needs no tracing account
(see [Relay Observability](relay-observability.md)).

## Alstead OAuth clients

Register one public PKCE client per surface on the Alstead side. Each signs in through Alstead's
`/connect/authorize` page and exchanges codes at `/api/connect/token`:

| Client  | Flow                                                                                                                |
| ------- | ------------------------------------------------------------------------------------------------------------------- |
| Web     | Device code (`/api/connect/device`); the user approves at `/connect/device`. No redirect URI.                       |
| Desktop | Authorization code with a loopback redirect `http://127.0.0.1:<random port>/callback`.                              |
| CLI     | Authorization code with `http://127.0.0.1:34338/callback`, and device code for SSH and headless hosts.              |
| Mobile  | Authorization code with the app's own scheme redirect, or a verified https redirect; see [Mobile app](#mobile-app). |

`alstead connect login` signs a server in through the CLI client. The desktop app keeps its refresh
token encrypted with the operating system's credential store and refuses to sign in without one.

## Mobile app

The phone app (iOS and Android) signs in with Alstead only. It needs `T3CODE_ALSTEAD_AUTH_URL` and
`T3CODE_ALSTEAD_MOBILE_CLIENT_ID`; with either unset it has no sign-in and works as a pairing-only
client. With both set it offers Sign in with Alstead; the account's computer list, linking and push
also need `T3CODE_RELAY_URL`. For EAS builds set them as EAS environment variables (see the
[mobile README](../../apps/mobile/README.md#eas-builds)).

Sign-in is an authorization-code grant with PKCE (S256) in the system browser
(`ASWebAuthenticationSession` on iOS, a Custom Tab on Android). The redirect is the variant's own
URL scheme, which Expo registers on iOS and as an Android intent filter from `scheme` in
`apps/mobile/app.config.ts`, unless the build sets a [verified https redirect](#verified-https-redirect).
Register one public client, `workshop-mobile`, on the Alstead side:

| Setting                    | Value                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Client ID                  | `workshop-mobile` (any `[A-Za-z0-9_-]{1,80}` works; match the build value)                                                                                               |
| Client type                | Public. No client secret; token endpoint auth method `none`.                                                                                                             |
| Grant types                | `authorization_code` (PKCE `S256` required) and `refresh_token`.                                                                                                         |
| Redirect URIs, exact match | `alstead://auth/callback` (production)                                                                                                                                   |
|                            | `alstead-preview://auth/callback` (preview)                                                                                                                              |
|                            | `alstead-dev://auth/callback` (development)                                                                                                                              |
| Scope granted              | `connect:manage`, audience `alstead-connect-relay`. The app sends no `scope`.                                                                                            |
| Authorize request          | `/connect/authorize` with `client_id`, `redirect_uri`, `response_type=code`, `code_challenge`, `code_challenge_method=S256` and `state`; the redirect must echo `state`. |
| Access token lifetime      | 900 seconds (the relay's maximum for `connect:manage`).                                                                                                                  |
| Refresh token              | Returned with every token response, refreshes included (rotated or the same). Long-lived: the app stays signed in until sign-out.                                        |
| Revocation                 | `POST /api/connect/revoke` with JSON `{ client_id, token }` for this client.                                                                                             |

The app checks that the access token's `iss` is the configured Alstead origin and its `aud` is
`alstead-connect-relay`, and treats the access token as good for at most 900 seconds whatever
`expires_in` says. It keeps only the refresh token and the account id, in the device keychain or
keystore (`expo-secure-store`, this device only), restores the session from them on launch, and
revokes the refresh token on sign-out. Only a token endpoint answer of 400 (such as
`invalid_grant`) or 401 signs the app out; a network failure, timeout or 5xx keeps the session and
retries with backoff.

One client can serve all three variants because each redirect URI is registered exactly; a
separate client per variant also works if the build sets the matching
`T3CODE_ALSTEAD_MOBILE_CLIENT_ID`.

### Verified https redirect

Any app can register `alstead://`, so a malicious app could run its own authorize request with the
public client ID and receive the code after the user approves (RFC 8252 section 8.6). A build can
instead sign in through an https redirect that only this app can receive. Set, per build (for EAS,
per profile):

```dotenv
T3CODE_ALSTEAD_MOBILE_REDIRECT_URL=https://alstead.example.com/connect/callback/mobile
```

It must be on the `T3CODE_ALSTEAD_AUTH_URL` origin, with a plain path and no query; anything else
fails the build. The build then adds an Android App Link intent filter (`autoVerify`) for exactly
that host and path, and the iOS associated domains `applinks:<host>` and `webcredentials:<host>`
(`ASWebAuthenticationSession` completes an https callback only with both). Android and iOS 17.4 or later
sign in through it; iOS before 17.4 cannot complete an https callback and keeps using the scheme.
Personal-team iOS builds cannot carry associated domains, so they ignore the setting. Unset, nothing
changes. Use a different path per variant (for example `/connect/callback/mobile`,
`/connect/callback/mobile-preview`, `/connect/callback/mobile-dev`) so variants installed side by side
do not claim the same link.

Alstead must serve, from the issuer origin, over https with status 200, `Content-Type:
application/json` and no redirect:

`/.well-known/assetlinks.json`, one entry per Android package that uses a verified redirect:

```json
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "com.asaltyvet.alstead",
      "sha256_cert_fingerprints": ["<SHA-256 of the release signing certificate>"]
    }
  }
]
```

Add the same entry for `com.asaltyvet.alstead.preview` and `com.asaltyvet.alstead.dev` with the
certificate each is signed with. The fingerprint is the SHA-256 of the certificate that signs what
users install: with Play App Signing, the app signing key under Play Console, App integrity (not the
upload key); for EAS-managed keystores, `eas credentials`. It is not known until the store signing
key exists, so the file, and the build setting, wait for it. Android verifies the file when the app
is installed; until it verifies, the link opens in the browser instead of the app.

`/.well-known/apple-app-site-association` (no file extension):

```json
{
  "applinks": {
    "details": [
      {
        "appIDs": ["<TEAM_ID>.com.asaltyvet.alstead"],
        "components": [{ "/": "/connect/callback/mobile" }]
      }
    ]
  },
  "webcredentials": {
    "apps": ["<TEAM_ID>.com.asaltyvet.alstead"]
  }
}
```

`<TEAM_ID>` is the Apple team that signs the build (`T3CODE_APPLE_TEAM_ID`). Add a `details` entry
per variant bundle ID (`com.asaltyvet.alstead.preview`, `com.asaltyvet.alstead.dev`) with its own
path, and list the same app IDs under `webcredentials.apps`; without that entry iOS will not hand
the https callback back to the sign-in session.

Deploy in this order: Alstead serves `assetlinks.json` (and `apple-app-site-association`) with the
production fingerprints first, and only then does a build with
`T3CODE_ALSTEAD_MOBILE_REDIRECT_URL` reach users. Android checks the file once, at install; a build
installed before the file was right keeps opening the callback in the browser until it is
reinstalled or re-verified (`adb shell pm verify-app-links --re-verify <package>`).

When an Android sign-in on the https redirect ends without a result (the user closed the browser
tab, for example on the "return to the app" page because App Links did not verify or Chrome kept the
navigation), the app retries once with the scheme redirect and uses the scheme for the rest of that
run. So the client must keep the scheme redirect registered for every Android variant.

Register each https redirect as an additional exact redirect URI on the `workshop-mobile` client,
next to the scheme redirects. Keep the scheme redirects while any supported build still uses them
(builds without the setting, iOS before 17.4, and the Android fallback above). Alstead
should also answer a plain GET of each callback path with a short page telling the user to return to
the app, for a browser that shows the link instead of handing it to the app.

## Desktop passkeys

In-app browser passkeys on macOS need a signed app with a provisioning profile for the bundle ID
`com.asaltyvet.alstead.workshop`:

1. Create an explicit macOS App ID in the Apple Developer portal.
2. Create a provisioning profile for that App ID and your signing certificate. The profile decides
   which passkey entitlements the build claims: the Touch ID keychain group and Apple's managed
   browser passkey entitlement are each granted only when the profile carries them.
3. Build with `--signed` (see [Signing and passkeys](./development.md#signing-and-passkeys)).

Local signed builds additionally use:

```dotenv
T3CODE_APPLE_TEAM_ID=ABC1234567
T3CODE_MACOS_PROVISIONING_PROFILE=/absolute/path/to/alstead.provisionprofile
```

The ordinary `dev:desktop` launcher is unsigned and cannot exercise macOS passkeys. For renderer
HMR, install a signed build, start `vp run dev:web`, and launch the installed executable with the
actual web and server ports. For example, with the default ports:

```sh
VITE_DEV_SERVER_URL=http://127.0.0.1:5733 \
T3CODE_PORT=13773 \
  "/Applications/Alstead Workshop (Alpha).app/Contents/MacOS/Alstead Workshop (Alpha)"
```

Rebuild the signed app after native dependency, main-process, preload, entitlement, provisioning,
or signing changes. Renderer edits can reuse it. Verify the installed bundle before testing:

```sh
codesign --verify --deep --strict "/Applications/Alstead Workshop (Alpha).app"
codesign -d --entitlements :- "/Applications/Alstead Workshop (Alpha).app"
```

## Restricting sign-ups

Who can sign in, and how many computers each account may register, is decided on the Alstead side.
The relay asks Alstead for each account's allowance over a signed HTTPS call, so Alstead must pin the
relay's public service key (`ALSTEAD_CONNECT_RELAY_SERVICE_KEYS`) before any link is admitted.
Nothing in Workshop restricts sign-ups.
