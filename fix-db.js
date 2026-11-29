import { Client } from 'pg';

const client = new Client({ 
  connectionString: 'postgresql://postgres.ukjbpaopceazkibmqztn:.s7%2CW%2BY-DC7KcZc@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres' 
});

async function run() {
  await client.connect();
  
  // Update precision of the column
  console.log('Altering app_users table total_spent column precision...');
  await client.query("ALTER TABLE app_users ALTER COLUMN total_spent TYPE numeric(18,8)");
  console.log('Column precision updated!');
  
  // Fix the pending transactions
  console.log('Updating pending transactions...');
  const res = await client.query("UPDATE app_transactions SET status = 'completed' WHERE payment_type = 'TOURNAMENT_ENTRY' AND status = 'pending' RETURNING id, status");
  console.log('Fixed tournament entries:', res.rows.length);
  
  await client.end();
}

run().catch(console.error);
