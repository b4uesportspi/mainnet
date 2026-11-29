import pg from 'pg';

const DATABASE_URL = 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres';

async function main() {
  const pool = new pg.Pool({ 
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
  const client = await pool.connect();
  try {
    console.log("Creating pi_subscriptions table...");
    await client.query(`
      CREATE TABLE IF NOT EXISTS pi_subscriptions (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR NOT NULL REFERENCES app_users(id),
        package_id VARCHAR REFERENCES app_packages(id),
        sub_id TEXT NOT NULL UNIQUE,
        auto_renew BOOLEAN NOT NULL DEFAULT true,
        status TEXT NOT NULL DEFAULT 'active',
        expires_at TIMESTAMP NOT NULL,
        last_processed_at TIMESTAMP,
        user_name TEXT,
        user_email TEXT,
        user_phone TEXT,
        user_game_ign TEXT,
        user_game_uid TEXT,
        user_team_name TEXT,
        subscription_type TEXT,
        subscription_name TEXT,
        subscription_duration TEXT,
        amount_pi NUMERIC(18, 8),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log("✅ Table pi_subscriptions created successfully or already exists!");

  } catch (error) {
    console.error("❌ Error creating table:", error);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
