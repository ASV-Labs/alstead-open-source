import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import {
  OFFLINE_GUIDES,
  OFFLINE_GUIDE_CATEGORIES,
  OFFLINE_GUIDE_CATEGORY_LABELS,
  searchOfflineGuides,
  type OfflineGuideCategory,
  type OfflineGuideEntry,
} from "@alstead/shared/offlineGuides";
import Constants from "expo-constants";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, ScrollView as RNScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { cn } from "../../lib/cn";
import {
  type AppUpdateCheckState,
  isAppUpdateCheckAvailable,
  registerHiddenUpdateTap,
  runAppUpdateCheck,
} from "../updates/app-updates";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title="About Alstead">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <AppSettingsSection />
        <OfflineGuidesSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function AppSettingsSection() {
  const [updateState, setUpdateState] = useState<AppUpdateCheckState>("idle");
  const updateInFlight = useRef(false);
  const hiddenUpdateTapCount = useRef(0);

  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Fall back to "production" to match resolveAppVariant in app.config.ts, so a
  // missing variant never mislabels a production build as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const buildStamp = Constants.expoConfig?.extra?.buildStamp as
    | { readonly gitSha?: string; readonly dirty?: boolean }
    | undefined;
  const buildStampLabel =
    buildStamp?.gitSha && buildStamp.gitSha !== "unknown"
      ? `${buildStamp.gitSha}${buildStamp.dirty ? "-dirty" : ""}`
      : null;
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  const versionLabel = variantLabel ? `${version} · ${variantLabel}` : version;
  const updateCheckAvailable = isAppUpdateCheckAvailable();
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  // "Up to date" is a transient acknowledgement, not a state worth persisting —
  // return the version row to its normal, deliberately quiet state.
  useEffect(() => {
    if (updateState !== "current") return;
    const timer = setTimeout(() => setUpdateState("idle"), 3000);
    return () => clearTimeout(timer);
  }, [updateState]);

  const checkForUpdate = useCallback(async () => {
    // `disabled={busy}` only takes effect on the next render, so two taps in the
    // same frame would both get through. The ref closes that window.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    try {
      // The user asked for this restart by tapping the version row, so it may
      // apply immediately instead of prompting.
      await runAppUpdateCheck({
        applyMode: "immediate",
        onFailure: (message) => Alert.alert("Update failed", message),
        onStateChange: setUpdateState,
      });
    } finally {
      updateInFlight.current = false;
    }
  }, []);

  const handleVersionPress = useCallback(() => {
    if (!updateCheckAvailable || updateInFlight.current) return;
    const tap = registerHiddenUpdateTap(hiddenUpdateTapCount.current);
    hiddenUpdateTapCount.current = tap.nextCount;
    if (tap.shouldCheck) {
      void checkForUpdate();
    }
  }, [checkForUpdate, updateCheckAvailable]);

  const statusLabel =
    updateState === "checking"
      ? "Checking…"
      : updateState === "downloading"
        ? "Downloading…"
        : // "ready" appears only when this check joined an in-flight background-mode
          // check; that download installs at the next backgrounding.
          updateState === "ready"
          ? "Update ready"
          : updateState === "restarting"
            ? "Restarting…"
            : updateState === "current"
              ? "Up to date"
              : null;

  const versionRow = (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="info.circle"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">Version</Text>
      <View className="items-end">
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
        {buildStampLabel ? (
          <Text className="font-mono text-2xs text-foreground-muted/70">
            Build {buildStampLabel}
          </Text>
        ) : null}
        {statusLabel ? (
          <Text className="text-xs text-foreground-muted/70">{statusLabel}</Text>
        ) : null}
      </View>
    </View>
  );

  return (
    <SettingsSection title="App">
      <SettingsRow icon="internaldrive" label="Client Storage" target="SettingsClientStorage" />
      <SettingsRow icon="stethoscope" label="Diagnostics" target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label="Open source licenses"
        target="SettingsOpenSourceLicenses"
      />
      {updateCheckAvailable ? (
        <Pressable
          accessibilityLabel={`Version ${versionLabel}`}
          accessibilityRole="text"
          disabled={busy}
          onPress={handleVersionPress}
        >
          {versionRow}
        </Pressable>
      ) : (
        versionRow
      )}
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

type CategoryFilter = OfflineGuideCategory | "all";

function OfflineGuideAccordionRow(props: {
  readonly guide: OfflineGuideEntry;
  readonly expanded: boolean;
  readonly isLast: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <View className={cn(!props.isLast && "border-b border-border")}>
      <Pressable
        accessibilityHint={props.expanded ? "Collapses guide steps" : "Expands guide steps"}
        accessibilityLabel={`${props.guide.title}, ${OFFLINE_GUIDE_CATEGORY_LABELS[props.guide.category]}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: props.expanded }}
        className="px-4 py-3.5 active:bg-card-alt"
        onPress={props.onToggle}
      >
        <View className="flex-row items-start gap-3">
          <View className="min-w-0 flex-1 gap-1">
            <View className="flex-row flex-wrap items-center gap-2">
              <Text className="text-base font-t3-medium text-foreground">{props.guide.title}</Text>
            </View>
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {OFFLINE_GUIDE_CATEGORY_LABELS[props.guide.category]}
            </Text>
            <Text className="text-sm leading-normal text-foreground-muted">
              {props.guide.summary}
            </Text>
          </View>
          <View className="pt-1">
            <SymbolView
              name={props.expanded ? "chevron.down" : "chevron.right"}
              size={15}
              tintColorClassName="accent-chevron"
              type="monochrome"
              weight="semibold"
            />
          </View>
        </View>
      </Pressable>

      {props.expanded ? (
        <View className="gap-3 border-t border-border/60 bg-subtle/40 px-4 pt-3 pb-4">
          <View className="gap-2">
            {props.guide.steps.map((step, index) => (
              <View key={`${props.guide.id}-step-${String(index)}`} className="flex-row gap-2.5">
                <View className="mt-0.5 size-5 shrink-0 items-center justify-center rounded-full bg-subtle-strong">
                  <Text className="text-xs font-t3-bold text-foreground-muted">{index + 1}</Text>
                </View>
                <Text className="min-w-0 flex-1 text-sm leading-normal text-foreground">
                  {step}
                </Text>
              </View>
            ))}
          </View>

          {props.guide.tips && props.guide.tips.length > 0 ? (
            <View className="gap-1.5 rounded-2xl bg-card px-3.5 py-2.5">
              <Text className="text-xs font-t3-bold text-foreground-muted">Tips</Text>
              {props.guide.tips.map((tip, index) => (
                <Text
                  key={`${props.guide.id}-tip-${String(index)}`}
                  className="text-xs leading-normal text-foreground-muted"
                >
                  • {tip}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function OfflineGuidesSettingsSection() {
  const [query, setQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<CategoryFilter>("all");
  const [expandedGuideId, setExpandedGuideId] = useState<string | null>(null);

  const filteredGuides = useMemo(
    () => searchOfflineGuides(query, selectedCategory),
    [query, selectedCategory],
  );

  const isFiltered = query.trim().length > 0 || selectedCategory !== "all";
  const countLabel = isFiltered
    ? `${String(filteredGuides.length)} of ${String(OFFLINE_GUIDES.length)} guides`
    : `${String(OFFLINE_GUIDES.length)} guides · offline`;

  const handleResetFilters = useCallback(() => {
    setQuery("");
    setSelectedCategory("all");
  }, []);

  return (
    <SettingsSection
      title="Offline Guides"
      titleIcon={
        <SymbolView
          name="wifi.slash"
          size={14}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="medium"
        />
      }
      trailing={<Text className="px-2 text-xs text-foreground-muted">{countLabel}</Text>}
      footer="Built directly into Workshop — searchable manuals, shortcuts, and troubleshooting with zero internet required."
    >
      <View className="gap-3 border-b border-border px-4 py-3.5">
        <View className="flex-row items-center gap-2 rounded-2xl border border-input-border bg-input px-3">
          <SymbolView
            name="magnifyingglass"
            size={16}
            tintColorClassName="accent-icon"
            type="monochrome"
            weight="medium"
          />
          <TextInput
            accessibilityLabel="Search offline guides"
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-11 flex-1 border-0 bg-transparent px-0 py-2 text-base"
            onChangeText={setQuery}
            placeholder="Search offline guides, VRAM, security…"
            returnKeyType="search"
            value={query}
          />
          {query.length > 0 ? (
            <Pressable
              accessibilityLabel="Clear guide search"
              accessibilityRole="button"
              className="size-8 items-center justify-center active:opacity-60"
              onPress={() => setQuery("")}
            >
              <SymbolView
                name="xmark.circle.fill"
                size={16}
                tintColorClassName="accent-icon"
                type="monochrome"
                weight="regular"
              />
            </Pressable>
          ) : null}
        </View>

        <RNScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerClassName="gap-2"
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: selectedCategory === "all" }}
            className={cn(
              "min-h-9 justify-center rounded-full px-3.5 py-1.5 active:opacity-75",
              selectedCategory === "all" ? "bg-primary" : "bg-subtle",
            )}
            onPress={() => setSelectedCategory("all")}
          >
            <Text
              className={cn(
                "text-xs font-t3-medium",
                selectedCategory === "all" ? "text-primary-foreground" : "text-foreground-muted",
              )}
            >
              All ({OFFLINE_GUIDES.length})
            </Text>
          </Pressable>
          {OFFLINE_GUIDE_CATEGORIES.map((category) => {
            const active = selectedCategory === category.id;
            return (
              <Pressable
                key={category.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                className={cn(
                  "min-h-9 justify-center rounded-full px-3.5 py-1.5 active:opacity-75",
                  active ? "bg-primary" : "bg-subtle",
                )}
                onPress={() => setSelectedCategory(category.id)}
              >
                <Text
                  className={cn(
                    "text-xs font-t3-medium",
                    active ? "text-primary-foreground" : "text-foreground-muted",
                  )}
                >
                  {category.label}
                </Text>
              </Pressable>
            );
          })}
        </RNScrollView>
      </View>

      {filteredGuides.length > 0 ? (
        filteredGuides.map((guide, index) => (
          <OfflineGuideAccordionRow
            key={guide.id}
            guide={guide}
            expanded={expandedGuideId === guide.id}
            isLast={index === filteredGuides.length - 1}
            onToggle={() =>
              setExpandedGuideId((previous) => (previous === guide.id ? null : guide.id))
            }
          />
        ))
      ) : (
        <View className="items-start gap-2.5 px-4 py-5">
          <Text className="text-base font-t3-medium text-foreground">
            No matching offline guides
          </Text>
          <Text className="text-sm text-foreground-muted">
            Try another keyword or clear your category filter.
          </Text>
          <Pressable
            accessibilityRole="button"
            className="min-h-9 justify-center rounded-full bg-subtle px-4 py-2 active:opacity-70"
            onPress={handleResetFilters}
          >
            <Text className="text-xs font-t3-medium text-foreground">Reset filters</Text>
          </Pressable>
        </View>
      )}
    </SettingsSection>
  );
}
