import { Client } from 'pg';

const client = new Client({ 
  connectionString: 'postgresql://postgres.ukjbpaopceazkibmqztn:.s7%2CW%2BY-DC7KcZc@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres' 
});

async function run() {
  await client.connect();
  const res = await client.query(`SELECT game, name, is_active FROM app_packages WHERE game = 'PUBG_SUBSCRIPTION' OR game = 'pubg_subscription'`);
  console.log("Subscriptions packages:", res.rows);
  await client.end();
}

run().catch(console.error);
