import pg from 'pg';
const { Client } = pg;
const client = new Client({
  connectionString: 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres',
  ssl: { rejectUnauthorized: false }
});

async function run() {
  try {
    await client.connect();
    console.log("Connected to database...");

    const ddl = `
      CREATE TABLE IF NOT EXISTS "system_settings" (
        "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        "key" varchar(100) NOT NULL UNIQUE,
        "value" text NOT NULL,
        "description" text,
        "updated_at" timestamp DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS "token_transactions" (
        "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        "user_id" varchar NOT NULL REFERENCES "app_users"("id"),
        "amount" integer NOT NULL,
        "type" varchar(50) NOT NULL,
        "description" text,
        "reference_id" varchar,
        "created_at" timestamp DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS "redemption_requests" (
        "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        "user_id" varchar NOT NULL REFERENCES "app_users"("id"),
        "b4ut_amount" integer NOT NULL,
        "pi_amount" numeric(10, 4) NOT NULL,
        "status" varchar(20) NOT NULL DEFAULT 'pending',
        "wallet_address" text NOT NULL,
        "txid" text,
        "admin_notes" text,
        "created_at" timestamp DEFAULT now(),
        "updated_at" timestamp DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS "treasury_logs" (
        "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        "wallet_type" varchar(50) NOT NULL,
        "action" varchar(50) NOT NULL,
        "amount" numeric(10, 4) NOT NULL,
        "balance_after" numeric(10, 4) NOT NULL,
        "txid" text,
        "reference_id" varchar,
        "created_at" timestamp DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS "fraud_flags" (
        "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        "user_id" varchar NOT NULL REFERENCES "app_users"("id"),
        "reason" text NOT NULL,
        "severity" varchar(20) NOT NULL DEFAULT 'medium',
        "status" varchar(20) NOT NULL DEFAULT 'open',
        "metadata" jsonb DEFAULT '{}'::jsonb,
        "created_at" timestamp DEFAULT now(),
        "resolved_at" timestamp
      );

      CREATE TABLE IF NOT EXISTS "withdrawal_limits" (
        "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        "tier" varchar(50) NOT NULL DEFAULT 'standard',
        "daily_limit_b4ut" integer NOT NULL DEFAULT 5000,
        "monthly_limit_b4ut" integer NOT NULL DEFAULT 50000,
        "cooldown_hours" integer NOT NULL DEFAULT 24,
        "requires_manual_approval_above" integer NOT NULL DEFAULT 1000,
        "created_at" timestamp DEFAULT now()
      );
    `;

    await client.query(ddl);
    console.log("Migration executed successfully.");
  } catch (err) {
    console.error(err);
  } finally {
    await client.end();
  }
}

run();
