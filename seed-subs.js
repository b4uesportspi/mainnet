import { Client } from 'pg';
import crypto from 'crypto';

const client = new Client({ 
  connectionString: 'postgresql://postgres.ukjbpaopceazkibmqztn:.s7%2CW%2BY-DC7KcZc@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres' 
});

async function run() {
  await client.connect();
  
  // Check if they exist first
  const res = await client.query(`SELECT id FROM app_packages WHERE game = 'PUBG_SUBSCRIPTION'`);
  if (res.rows.length === 0) {
    const weeklyId = crypto.randomUUID();
    const monthlyId = crypto.randomUUID();
    
    await client.query(`
      INSERT INTO app_packages (id, game, name, in_game_amount, usdt_value, image, is_active, created_at, updated_at) 
      VALUES 
      ($1, 'PUBG_SUBSCRIPTION', 'PUBG Weekly Tournament Pass', 1, 10.0000, 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp', true, NOW(), NOW()),
      ($2, 'PUBG_SUBSCRIPTION', 'PUBG Monthly Tournament Pass', 1, 12.0000, 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp', true, NOW(), NOW())
    `, [weeklyId, monthlyId]);
    
    console.log("PUBG_SUBSCRIPTION packages inserted successfully.");
  } else {
    console.log("PUBG_SUBSCRIPTION packages already exist.");
  }
  
  await client.end();
}

run().catch(console.error);
