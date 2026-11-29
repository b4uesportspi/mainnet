import { Client } from 'pg';

const client = new Client({ 
  connectionString: 'postgresql://postgres.ukjbpaopceazkibmqztn:.s7%2CW%2BY-DC7KcZc@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres' 
});

async function run() {
  await client.connect();
  const res = await client.query("UPDATE app_transactions SET status = 'completed' WHERE payment_type = 'TOURNAMENT_ENTRY' AND status = 'pending' RETURNING id, status");
  console.log('Fixed tournament entries:', res.rows.length);
  await client.end();
}

run().catch(console.error);
