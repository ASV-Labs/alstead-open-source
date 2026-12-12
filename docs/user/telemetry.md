# Product usage data

Alstead Workshop has no product analytics. It records no usage events, keeps no installation
identifier for tracking, and sends nothing about how you use it to ASV Labs or anyone else.

Workshop does read your provider sign-in files, such as `~/.codex/auth.json` and
`~/.claude.json`, to run that provider and show its usage limits. That information goes only to
the provider that owns the account.

Workshop still connects to services it needs to work: the Alstead update server for update
checks (which, like any web server, sees your IP address and app version), Alstead if you sign in
with it, and the providers, Git hosts and connections you set up. Diagnostics go only where you
point them, as described below.

## Export diagnostics to your own receiver

To send traces, metrics, or logs to an OpenTelemetry receiver, open
**Settings > General > Diagnostics**, select a computer, and enter each signal's OTLP HTTP
endpoint under **OpenTelemetry export** (for example `http://localhost:4318/v1/traces`). Save, then
restart the Workshop server on that computer. The receiver must be reachable from the server's machine.
**Test** sends an empty export from the server to check an endpoint before or after you save it;
saved endpoints are checked when the section opens. Checks send authentication headers only to
the signal's currently running endpoint and do not follow redirects. To check a new endpoint
that requires authentication, save it and restart the server first.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` environment variables override the saved
settings. For endpoints saved here or set with `T3CODE_OTLP_*_URL`, set `T3CODE_OTLP_HEADERS` for
receivers that need authentication and `T3CODE_OTLP_PROTOCOL=http/protobuf` for receivers that do
not accept JSON. An endpoint set with `OTEL_EXPORTER_OTLP_*` takes its headers and protocol from
`OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_PROTOCOL` instead.
