import { pool } from "../db.js";

const PRESENCE_TTL = "45 seconds";

export interface ApproximateCoordinates {
  latitude: number;
  longitude: number;
}

export interface LivePresenceSnapshot {
  count: number;
  locations: ApproximateCoordinates[];
}

let tableReady: Promise<void> | null = null;

async function ensurePresenceTable(): Promise<void> {
  if (!tableReady) {
    tableReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS live_user_presence (
          user_id VARCHAR PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
          latitude NUMERIC(6, 3) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
          longitude NUMERIC(6, 3) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        ALTER TABLE live_user_presence
          ALTER COLUMN latitude TYPE NUMERIC(6, 3) USING latitude::NUMERIC(6, 3),
          ALTER COLUMN longitude TYPE NUMERIC(6, 3) USING longitude::NUMERIC(6, 3)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_live_user_presence_updated_at
        ON live_user_presence(updated_at)
      `);
    })();
  }

  try {
    await tableReady;
  } catch (error) {
    tableReady = null;
    throw error;
  }
}

export function normalizeApproximateCoordinates(
  latitude: unknown,
  longitude: unknown,
): ApproximateCoordinates | null {
  if (
    typeof latitude !== "number" ||
    !Number.isFinite(latitude) ||
    latitude < -90 ||
    latitude > 90 ||
    typeof longitude !== "number" ||
    !Number.isFinite(longitude) ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  const roundToApproximateLocation = (coordinate: number) =>
    Math.round(coordinate * 1000) / 1000;

  return {
    latitude: roundToApproximateLocation(latitude),
    longitude: roundToApproximateLocation(longitude),
  };
}

export async function saveLivePresence(
  userId: string,
  coordinates: ApproximateCoordinates,
): Promise<void> {
  await ensurePresenceTable();
  await pool.query(
    `INSERT INTO live_user_presence (user_id, latitude, longitude, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET latitude = EXCLUDED.latitude,
                   longitude = EXCLUDED.longitude,
                   updated_at = NOW()`,
    [userId, coordinates.latitude, coordinates.longitude],
  );
}

export async function removeLivePresence(userId: string): Promise<void> {
  await ensurePresenceTable();
  await pool.query(`DELETE FROM live_user_presence WHERE user_id = $1`, [userId]);
}

export async function getLivePresenceSnapshot(): Promise<LivePresenceSnapshot> {
  await ensurePresenceTable();
  await pool.query(
    `DELETE FROM live_user_presence WHERE updated_at < NOW() - INTERVAL '${PRESENCE_TTL}'`,
  );

  const result = await pool.query(
    `SELECT latitude, longitude, COUNT(*) OVER()::int AS count
     FROM live_user_presence
     WHERE updated_at >= NOW() - INTERVAL '${PRESENCE_TTL}'
     ORDER BY updated_at DESC
     LIMIT 500`,
  );

  return {
    count: Number(result.rows[0]?.count || 0),
    locations: result.rows.map((row: { latitude: number | string; longitude: number | string }) => ({
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
    })),
  };
}
