import { assert, describe, it } from "@effect/vitest";

import { isStagingAlsteadAuthUrl, STAGING_ALSTEAD_ORIGIN } from "./alsteadBuild.ts";

describe("isStagingAlsteadAuthUrl", () => {
  it("treats an empty, missing or unparseable auth URL as not staging", () => {
    assert.equal(isStagingAlsteadAuthUrl(undefined), false);
    assert.equal(isStagingAlsteadAuthUrl(""), false);
    assert.equal(isStagingAlsteadAuthUrl("   "), false);
    assert.equal(isStagingAlsteadAuthUrl("staging.alstead.asv-labs.com"), false);
  });

  it("never treats production as staging, however it is written", () => {
    for (const url of [
      "https://alstead.asv-labs.com",
      "https://alstead.asv-labs.com/",
      "HTTPS://Alstead.ASV-Labs.com",
      "https://alstead.asv-labs.com:443",
      "https://auth.alstead.asv-labs.com",
    ]) {
      assert.equal(isStagingAlsteadAuthUrl(url), false, url);
    }
  });

  it("recognises staging Alstead, trailing slash, case and default port included", () => {
    for (const url of [
      STAGING_ALSTEAD_ORIGIN,
      `${STAGING_ALSTEAD_ORIGIN}/`,
      `  ${STAGING_ALSTEAD_ORIGIN}  `,
      "https://Staging.Alstead.asv-labs.com:443",
    ]) {
      assert.equal(isStagingAlsteadAuthUrl(url), true, url);
    }
  });

  it("does not accept staging over plain http or on another port", () => {
    assert.equal(isStagingAlsteadAuthUrl("http://staging.alstead.asv-labs.com"), false);
    assert.equal(isStagingAlsteadAuthUrl("https://staging.alstead.asv-labs.com:8443"), false);
  });
});
