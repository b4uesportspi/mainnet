import { Client } from 'pg';

const client = new Client({ 
  connectionString: 'postgresql://postgres.ukjbpaopceazkibmqztn:.s7%2CW%2BY-DC7KcZc@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres' 
});

async function run() {
  await client.connect();
  const res = await client.query("SELECT id, user_id, package_id, payment_id, status, payment_type FROM app_transactions WHERE payment_type = 'TOURNAMENT_ENTRY' ORDER BY created_at DESC LIMIT 5");
  console.log('Tournament entries:', res.rows);
  await client.end();
}

run().catch(console.error);
