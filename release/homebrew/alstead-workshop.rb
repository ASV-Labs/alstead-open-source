cask "alstead-workshop" do
  arch arm: "arm64", intel: "x64"

  version "1.6.8"
  sha256 arm: "REPLACE_WITH_ARM64_DMG_SHA256",
         intel: "REPLACE_WITH_X64_DMG_SHA256"

  url "https://alstead.asv-labs.com/workshop-updates/Alstead-Workshop-#{version}-#{arch}.dmg",
      verified: "alstead.asv-labs.com/workshop-updates/"
  name "Alstead Workshop"
  desc "Local-first autonomous personal agent harness and AI workstation"
  homepage "https://alstead.asv-labs.com/"

  livecheck do
    url "https://alstead.asv-labs.com/workshop-updates/latest-mac.yml"
    strategy :electron_builder
  end

  auto_updates true
  depends_on macos: ">= :ventura"

  app "Alstead Workshop.app"

  zap trash: [
    "~/Library/Application Support/Alstead Workshop",
    "~/Library/Caches/com.asaltyvet.alstead.workshop",
    "~/Library/Preferences/com.asaltyvet.alstead.workshop.plist",
    "~/Library/Saved Application State/com.asaltyvet.alstead.workshop.savedState",
  ]
end
