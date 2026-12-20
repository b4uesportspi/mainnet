import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DETAILED_MAP_ALTITUDE_THRESHOLD,
  GLOBE_RETURN_MAP_ZOOM_THRESHOLD,
  shouldOpenDetailedMap,
  shouldReturnToGlobe,
} from "../client/src/lib/player-map-zoom.ts";

test("keeps the globe visible until the camera is close to the surface", () => {
  assert.equal(shouldOpenDetailedMap(DETAILED_MAP_ALTITUDE_THRESHOLD), true);
  assert.equal(shouldOpenDetailedMap(DETAILED_MAP_ALTITUDE_THRESHOLD + 0.01), false);
  assert.equal(shouldOpenDetailedMap(Number.NaN), false);
});

test("returns to the global view when zooming out to regional scale", () => {
  assert.equal(shouldReturnToGlobe(GLOBE_RETURN_MAP_ZOOM_THRESHOLD), true);
  assert.equal(shouldReturnToGlobe(GLOBE_RETURN_MAP_ZOOM_THRESHOLD + 0.1), false);
  assert.equal(shouldReturnToGlobe(Number.NaN), false);
});
