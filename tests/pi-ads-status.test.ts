import assert from "node:assert/strict";
import { test } from "node:test";
import { getAdNetworkStatus } from "../client/src/lib/pi-ads-status.ts";

test("distinguishes browser ad support from SDK availability", () => {
  assert.equal(getAdNetworkStatus(false, ["ad_network"]), "unavailable");
  assert.equal(getAdNetworkStatus(true, null), "unavailable");
  assert.equal(getAdNetworkStatus(true, []), "unsupported");
  assert.equal(getAdNetworkStatus(true, ["ad_network"]), "supported");
});
