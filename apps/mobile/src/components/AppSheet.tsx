import { useId, useState, type ReactNode } from "react";
import { Platform, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FormSheet, Screen, ScreenStack, ScreenStackHeaderConfig } from "react-native-screens";
import { useResolveClassNames, withUniwind } from "uniwind";

import { AndroidSheetHeader } from "./AndroidScreenHeader";
import { deriveBottomControlInsets, deriveTabletopSplit } from "../lib/reserved-regions";
import { useNativeLayoutMetrics } from "../native/native-layout-metrics";
import { nativeHeaderScrollEdgeEffects } from "../native/StackHeader";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);
const NativeScreen = withUniwind(Screen);
const NativeHeader = withUniwind(ScreenStackHeaderConfig, {
  color: { fromClassName: "tintColorClassName", styleProperty: "accentColor" },
  titleColor: { fromClassName: "titleColorClassName", styleProperty: "accentColor" },
});

/** Native presentation for local context whose owner supplies its dismissal callback. */
export function AppSheet(props: {
  readonly title: string;
  readonly children: ReactNode;
  readonly detents?: ReadonlyArray<number>;
  readonly onClose: () => void;
}) {
  const containerStyle = useResolveClassNames("bg-sheet");
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const nativeMetrics = useNativeLayoutMetrics();
  const controlInsets = deriveBottomControlInsets(nativeMetrics);
  const tabletopSplit = deriveTabletopSplit(nativeMetrics);
  const hingeSafeSheetInsets =
    Platform.OS === "android" &&
    nativeMetrics?.posture === "book" &&
    (controlInsets.left > 0 || controlInsets.right > 0)
      ? { marginLeft: controlInsets.left, marginRight: controlInsets.right }
      : undefined;
  const screenId = useId();
  const [isOpen, setIsOpen] = useState(true);
  const close = () => setIsOpen(false);
  const rawDetents = props.detents ? [...props.detents] : [0.5, 0.9];
  // In tabletop posture, keep sheets within the lower display below the horizontal fold crease.
  const tabletopMaxDetent =
    tabletopSplit && windowHeight > 0
      ? Math.max(0.32, Math.min(0.9, (tabletopSplit.lowerHeight - 12) / windowHeight))
      : null;
  const detents =
    tabletopMaxDetent !== null
      ? Array.from(
          new Set(rawDetents.map((value) => Number(Math.min(value, tabletopMaxDetent).toFixed(3)))),
        )
      : rawDetents;
  const maxDetent = detents.reduce((max, value) => Math.max(max, value), tabletopMaxDetent ?? 0.9);
  // Subtract bottom system nav bar (3-button or gesture) and sheet grabber chrome
  // so scroll view content never gets clipped behind Android navigation buttons.
  const androidSheetHeight = Math.max(
    320,
    Math.round(windowHeight * maxDetent) - Math.max(insets.bottom, 24) - 24,
  );

  return (
    <FormSheet
      isOpen={isOpen}
      detents={detents}
      prefersGrabberVisible
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <View
        collapsable={false}
        className="bg-sheet ios:flex-1"
        style={
          Platform.OS === "android"
            ? detents.length === 1
              ? {
                  height: androidSheetHeight,
                  paddingBottom: insets.bottom,
                  ...hingeSafeSheetInsets,
                }
              : {
                  maxHeight: androidSheetHeight,
                  flex: 1,
                  paddingBottom: insets.bottom,
                  ...hingeSafeSheetInsets,
                }
            : undefined
        }
      >
        {Platform.OS === "ios" ? (
          <ScreenStack style={{ flex: 1 }}>
            <NativeScreen
              activityState={2}
              enabled
              isNativeStack
              screenId={`app-sheet-${screenId}`}
              scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
              className="flex-1 bg-sheet"
            >
              {props.children}
              <NativeHeader
                backgroundColor="rgba(0,0,0,0)"
                tintColorClassName="accent-foreground"
                hideBackButton
                hideShadow={false}
                title={props.title}
                titleColorClassName="accent-foreground"
                titleFontSize={18}
                titleFontWeight="800"
                translucent
                headerRightBarButtonItems={[
                  {
                    type: "button",
                    title: "Done",
                    variant: "done",
                    accessibilityLabel: `Close ${props.title}`,
                    identifier: `app-sheet-done-${screenId}`,
                    onPress: close,
                  },
                ]}
              />
            </NativeScreen>
          </ScreenStack>
        ) : (
          <>
            <AndroidSheetHeader title={props.title} onBack={close} />
            {props.children}
          </>
        )}
      </View>
    </FormSheet>
  );
}
