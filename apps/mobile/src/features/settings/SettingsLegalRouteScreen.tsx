import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { SettingsLegalDocumentRouteScreen } from "./components/SettingsLegalDocumentRouteScreen";
import { LEGAL_URL } from "./lib/legal-document-url";

export function SettingsLegalRouteScreen() {
  if (!LEGAL_URL) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-8">
        <Text className="text-center text-sm leading-normal text-foreground-muted">
          No legal documents are configured for this build.
        </Text>
      </View>
    );
  }
  return <SettingsLegalDocumentRouteScreen documentName="Legal" documentUrl={LEGAL_URL} />;
}
