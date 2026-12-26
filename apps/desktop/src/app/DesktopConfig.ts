import {
  ALSTEAD_WORKSHOP_HOME_ENV,
  HAVEN_HOME_ENV,
  ALSTEAD_HOME_ENV,
} from "@alstead/shared/havenHome";
import { OtlpHeadersFromString, OtlpProtocol } from "@alstead/shared/observability";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

const optionalBoolean = (name: string) =>
  Config.Boolean(name).pipe(Config.option, Config.map(Option.getOrElse(() => false)));

const commaSeparatedStrings = (name: string) =>
  trimmedString(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: trimmedString("XDG_CONFIG_HOME"),
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  // ALSTEAD_WORKSHOP_HOME, then HAVEN_HOME, then ALSTEAD_HOME (dev-runner and
  // older setups), matching the server.
  t3Home: Config.all({
    workshop: trimmedString(ALSTEAD_WORKSHOP_HOME_ENV),
    haven: trimmedString(HAVEN_HOME_ENV),
    legacy: trimmedString(ALSTEAD_HOME_ENV),
  }).pipe(
    Config.map(({ workshop, haven, legacy }) =>
      Option.orElse(
        Option.orElse(workshop, () => haven),
        () => legacy,
      ),
    ),
  ),
  devServerUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option),
  appUserModelIdOverride: trimmedString("ALSTEAD_DESKTOP_APP_USER_MODEL_ID"),
  devRemoteT3ServerEntryPath: trimmedString("ALSTEAD_DEV_REMOTE_SERVER_ENTRY_PATH"),
  configuredBackendPort: Config.Port("ALSTEAD_PORT").pipe(Config.option),
  commitHashOverride: trimmedString("ALSTEAD_COMMIT_HASH"),
  desktopLanHostOverride: trimmedString("ALSTEAD_DESKTOP_LAN_HOST"),
  desktopHttpsEndpointUrls: commaSeparatedStrings("ALSTEAD_DESKTOP_HTTPS_ENDPOINTS"),
  otlpTracesUrl: trimmedString("ALSTEAD_OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedString("ALSTEAD_OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedString("ALSTEAD_OTLP_LOGS_URL"),
  otlpExportIntervalMs: Config.Int("ALSTEAD_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "ALSTEAD_OTLP_HEADERS").pipe(Config.option),
  otlpProtocol: Config.schema(OtlpProtocol, "ALSTEAD_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  appImagePath: trimmedString("APPIMAGE"),
  disableAutoUpdate: optionalBoolean("ALSTEAD_DISABLE_AUTO_UPDATE"),
  mockUpdates: optionalBoolean("ALSTEAD_DESKTOP_MOCK_UPDATES"),
  mockUpdateServerPort: Config.Port("ALSTEAD_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(
    Config.withDefault(3000),
  ),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
