import { Client } from 'pg';

const client = new Client({ 
  connectionString: 'postgresql://postgres.ukjbpaopceazkibmqztn:.s7%2CW%2BY-DC7KcZc@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres' 
});

async function run() {
  await client.connect();
  
  await client.query(`
    CREATE TABLE IF NOT EXISTS "pi_subscriptions" (
      "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      "user_id" varchar NOT NULL,
      "package_id" varchar NOT NULL,
      "sub_id" text NOT NULL UNIQUE,
      "auto_renew" boolean NOT NULL DEFAULT true,
      "status" text NOT NULL DEFAULT 'active',
      "expires_at" timestamp NOT NULL,
      "last_processed_at" timestamp,
      "created_at" timestamp DEFAULT now(),
      "updated_at" timestamp DEFAULT now()
    );
  `);

  console.log("pi_subscriptions table created successfully");
  await client.end();
}

run().catch(console.error);
