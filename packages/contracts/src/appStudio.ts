import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const APP_STUDIO_WS_METHODS = {
  appStudioVerifyAndPublish: "appStudio.verifyAndPublish",
  appStudioSaveApp: "appStudio.saveApp",
  appStudioListApps: "appStudio.listApps",
  appStudioGetApp: "appStudio.getApp",
  appStudioUpdateAppText: "appStudio.updateAppText",
  appStudioUpdateAppTheme: "appStudio.updateAppTheme",
  appStudioRestoreVersion: "appStudio.restoreVersion",
} as const;

export const AppVerificationStatus = Schema.Literals([
  "passed",
  "failed",
  "unverified_browser_not_installed",
]);
export type AppVerificationStatus = typeof AppVerificationStatus.Type;

export const AppVerificationMessageLevel = Schema.Literals(["log", "info", "warning", "error"]);
export type AppVerificationMessageLevel = typeof AppVerificationMessageLevel.Type;

export const AppVerificationMessage = Schema.Struct({
  level: AppVerificationMessageLevel,
  text: Schema.String,
});
export type AppVerificationMessage = typeof AppVerificationMessage.Type;

export const AppVerificationReport = Schema.Struct({
  verifiedAt: IsoDateTime,
  status: AppVerificationStatus,
  passed: Schema.Boolean,
  consoleErrorCount: NonNegativeInt,
  runtimeErrorCount: NonNegativeInt,
  messages: Schema.Array(AppVerificationMessage),
  contentHeight: NonNegativeInt,
});
export type AppVerificationReport = typeof AppVerificationReport.Type;

export const SavedAppVersion = Schema.Struct({
  appId: TrimmedNonEmptyString,
  version: PositiveInt,
  title: TrimmedNonEmptyString,
  html: Schema.String,
  createdAt: IsoDateTime,
  verification: Schema.NullOr(AppVerificationReport),
  themeOverrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  changeSummary: Schema.optional(Schema.String),
});
export type SavedAppVersion = typeof SavedAppVersion.Type;

export const SavedAppRecord = Schema.Struct({
  appId: TrimmedNonEmptyString,
  threadId: Schema.optional(ThreadId),
  title: TrimmedNonEmptyString,
  currentVersion: PositiveInt,
  versions: Schema.Array(SavedAppVersion),
  updatedAt: IsoDateTime,
});
export type SavedAppRecord = typeof SavedAppRecord.Type;

export const AppStudioVerifyAndPublishInput = Schema.Struct({
  appId: Schema.optional(TrimmedNonEmptyString),
  threadId: Schema.optional(ThreadId),
  title: TrimmedNonEmptyString,
  html: Schema.String,
  height: Schema.optional(PositiveInt),
  autoFixAttempt: Schema.optional(NonNegativeInt),
});
export type AppStudioVerifyAndPublishInput = typeof AppStudioVerifyAndPublishInput.Type;

export const AppStudioVerifyAndPublishResult = Schema.Struct({
  report: AppVerificationReport,
  appId: Schema.optional(TrimmedNonEmptyString),
  selfHealPrompt: Schema.optional(Schema.String),
  savedVersion: Schema.optional(SavedAppVersion),
});
export type AppStudioVerifyAndPublishResult = typeof AppStudioVerifyAndPublishResult.Type;

export const AppStudioSaveAppInput = Schema.Struct({
  appId: Schema.optional(TrimmedNonEmptyString),
  threadId: Schema.optional(ThreadId),
  title: TrimmedNonEmptyString,
  html: Schema.String,
  verification: Schema.optional(Schema.NullOr(AppVerificationReport)),
  themeOverrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  changeSummary: Schema.optional(Schema.String),
});
export type AppStudioSaveAppInput = typeof AppStudioSaveAppInput.Type;

export const AppStudioListAppsInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  limit: Schema.optional(PositiveInt),
});
export type AppStudioListAppsInput = typeof AppStudioListAppsInput.Type;

export const AppStudioListAppsResult = Schema.Struct({
  apps: Schema.Array(SavedAppRecord),
});
export type AppStudioListAppsResult = typeof AppStudioListAppsResult.Type;

export const AppStudioGetAppInput = Schema.Struct({
  appId: TrimmedNonEmptyString,
});
export type AppStudioGetAppInput = typeof AppStudioGetAppInput.Type;

export const AppStudioTextPatch = Schema.Struct({
  textPath: TrimmedNonEmptyString,
  newText: Schema.String,
});
export type AppStudioTextPatch = typeof AppStudioTextPatch.Type;

export const AppStudioUpdateAppTextInput = Schema.Struct({
  appId: TrimmedNonEmptyString,
  patches: Schema.Array(AppStudioTextPatch),
  changeSummary: Schema.optional(Schema.String),
});
export type AppStudioUpdateAppTextInput = typeof AppStudioUpdateAppTextInput.Type;

export const AppStudioUpdateAppThemeInput = Schema.Struct({
  appId: TrimmedNonEmptyString,
  themeOverrides: Schema.Record(Schema.String, Schema.String),
  changeSummary: Schema.optional(Schema.String),
});
export type AppStudioUpdateAppThemeInput = typeof AppStudioUpdateAppThemeInput.Type;

export const AppStudioRestoreVersionInput = Schema.Struct({
  appId: TrimmedNonEmptyString,
  version: PositiveInt,
});
export type AppStudioRestoreVersionInput = typeof AppStudioRestoreVersionInput.Type;

export class AppStudioError extends Schema.TaggedError<AppStudioError>()("AppStudioError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export const WsAppStudioVerifyAndPublishRpc = Rpc.make(
  APP_STUDIO_WS_METHODS.appStudioVerifyAndPublish,
  {
    payload: AppStudioVerifyAndPublishInput,
    success: AppStudioVerifyAndPublishResult,
    error: Schema.Union([AppStudioError, EnvironmentAuthorizationError]),
  },
);

export const WsAppStudioSaveAppRpc = Rpc.make(APP_STUDIO_WS_METHODS.appStudioSaveApp, {
  payload: AppStudioSaveAppInput,
  success: SavedAppRecord,
  error: Schema.Union([AppStudioError, EnvironmentAuthorizationError]),
});

export const WsAppStudioListAppsRpc = Rpc.make(APP_STUDIO_WS_METHODS.appStudioListApps, {
  payload: AppStudioListAppsInput,
  success: AppStudioListAppsResult,
  error: Schema.Union([AppStudioError, EnvironmentAuthorizationError]),
});

export const WsAppStudioGetAppRpc = Rpc.make(APP_STUDIO_WS_METHODS.appStudioGetApp, {
  payload: AppStudioGetAppInput,
  success: SavedAppRecord,
  error: Schema.Union([AppStudioError, EnvironmentAuthorizationError]),
});

export const WsAppStudioUpdateAppTextRpc = Rpc.make(APP_STUDIO_WS_METHODS.appStudioUpdateAppText, {
  payload: AppStudioUpdateAppTextInput,
  success: SavedAppRecord,
  error: Schema.Union([AppStudioError, EnvironmentAuthorizationError]),
});

export const WsAppStudioUpdateAppThemeRpc = Rpc.make(
  APP_STUDIO_WS_METHODS.appStudioUpdateAppTheme,
  {
    payload: AppStudioUpdateAppThemeInput,
    success: SavedAppRecord,
    error: Schema.Union([AppStudioError, EnvironmentAuthorizationError]),
  },
);

export const WsAppStudioRestoreVersionRpc = Rpc.make(
  APP_STUDIO_WS_METHODS.appStudioRestoreVersion,
  {
    payload: AppStudioRestoreVersionInput,
    success: SavedAppRecord,
    error: Schema.Union([AppStudioError, EnvironmentAuthorizationError]),
  },
);
