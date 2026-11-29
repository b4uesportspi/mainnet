const { Client } = require('pg');

const DATABASE_URL = "postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres";

async function main() {
  const client = new Client({ 
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
  await client.connect();

  console.log("Fixing app_notifications foreign key...");
  
  await client.query(`
    -- Drop the constraint if it exists
    ALTER TABLE IF EXISTS app_notifications 
    DROP CONSTRAINT IF EXISTS app_notifications_user_id_fkey;

    -- Add the correct constraint
    ALTER TABLE IF EXISTS app_notifications
    ADD CONSTRAINT app_notifications_user_id_fkey 
    FOREIGN KEY (user_id) REFERENCES app_users(id) ON DELETE CASCADE;
  `);

  console.log("Fixed foreign key successfully.");
  await client.end();
}

main().catch(console.error);
