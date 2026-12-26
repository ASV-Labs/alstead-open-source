import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import {
  deriveTabletopSplit,
  type NativeLayoutMetrics,
  type TabletopSplit,
} from "../../lib/reserved-regions";
import { NativeLayoutObserver } from "../../native/NativeLayoutObserver";
import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";

/**
 * Returns the active tabletop upper/lower split when the foldable is half-opened
 * horizontally (Flex / Tabletop posture), or null in flat/book postures.
 * Prefers column-local metrics when hosted inside UIKit split columns (iPhone Duo).
 */
export function useTabletopSplit(
  overrideMetrics?: NativeLayoutMetrics | null,
): TabletopSplit | null {
  const columnMetrics = useNativeColumnLayoutMetrics();
  const globalMetrics = useNativeLayoutMetrics();
  return deriveTabletopSplit(overrideMetrics ?? columnMetrics ?? globalMetrics);
}

/**
 * Splits a screen along a foldable's physical horizontal hinge in Tabletop / Flex
 * posture: live observation viewport above the crease, tactile Command Deck below.
 *
 * Mounts its own `NativeLayoutObserver` so the horizontal fold Y is measured
 * directly in this container's local coordinate space (avoiding hardcoded header
 * offsets and bottom overflow under the gesture bar).
 */
export function TabletopSplitLayout(props: {
  readonly split: TabletopSplit;
  readonly deckLabel?: string;
  readonly upper: ReactNode;
  readonly lower: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const [localMetrics, setLocalMetrics] = useState<NativeLayoutMetrics | null>(null);
  const effectiveSplit = deriveTabletopSplit(localMetrics) ?? props.split;
  const upperHeight = Math.max(120, effectiveSplit.upperHeight);
  const seamHeight = Math.max(effectiveSplit.hingeHeight, 2);

  return (
    <View testID="tabletop-split-layout" className="flex-1 bg-screen">
      <NativeLayoutObserver onChange={setLocalMetrics} />

      {/* Upper display: live reading / terminal / preview viewport */}
      <View
        testID="tabletop-upper-pane"
        className="w-full overflow-hidden"
        style={{ height: upperHeight }}
      >
        {props.upper}
      </View>

      {/* Physical crease band */}
      <View
        testID="tabletop-hinge-band"
        className="w-full items-center justify-center bg-header"
        style={{ height: seamHeight }}
      >
        {seamHeight >= 20 && props.deckLabel ? (
          <Text className="text-3xs font-t3-bold uppercase tracking-widest text-foreground-muted">
            {props.deckLabel}
          </Text>
        ) : (
          <View className="h-[1px] w-full bg-border" />
        )}
      </View>

      {/* Lower display: ergonomic thumb-zone Command Deck */}
      <View
        testID="tabletop-lower-deck"
        className="flex-1 border-t border-border bg-card"
        style={{
          paddingBottom: Math.max(insets.bottom, 12),
        }}
      >
        {props.deckLabel && seamHeight < 20 ? (
          <View className="flex-row items-center justify-between border-b border-border-subtle px-4 py-1.5">
            <Text className="text-3xs font-t3-bold uppercase tracking-widest text-foreground-muted">
              {props.deckLabel}
            </Text>
          </View>
        ) : null}
        <View className="flex-1">{props.lower}</View>
      </View>
    </View>
  );
}
