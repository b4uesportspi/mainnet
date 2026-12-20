import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgres://test:test@127.0.0.1:5432/test";
process.env.VERCEL = "1";
(globalThis as { __schemaColumnsChecked?: boolean }).__schemaColumnsChecked = true;

const { normalizeApproximateCoordinates } = await import("../server/services/live-user-presence.js");

test("rounds valid coordinates to approximately 100-meter precision", () => {
  assert.deepEqual(
    normalizeApproximateCoordinates(27.988123, 86.925743),
    { latitude: 27.988, longitude: 86.926 },
  );
});

test("accepts geographic boundaries", () => {
  assert.deepEqual(
    normalizeApproximateCoordinates(-90, 180),
    { latitude: -90, longitude: 180 },
  );
});

test("rejects invalid coordinates", () => {
  assert.equal(normalizeApproximateCoordinates(90.001, 0), null);
  assert.equal(normalizeApproximateCoordinates(0, -180.001), null);
  assert.equal(normalizeApproximateCoordinates(Number.NaN, 0), null);
  assert.equal(normalizeApproximateCoordinates("27.9", 0), null);
});
