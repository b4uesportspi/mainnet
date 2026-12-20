import pg from 'pg';

const DATABASE_URL = 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres';

async function main() {
  const pool = new pg.Pool({ 
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
  const client = await pool.connect();
  try {
    console.log("=== CHECKING COMPLETED SUBSCRIPTION TRANSACTIONS ===");
    const txRes = await client.query(`
      SELECT t.id, t.user_id, u.username, t.package_id, p.name as package_name, t.payment_id, t.payment_type, t.metadata, t.created_at 
      FROM app_transactions t
      JOIN app_users u ON t.user_id = u.id
      LEFT JOIN app_packages p ON t.package_id = p.id
      WHERE t.status = 'completed' AND (t.payment_type = 'SUBSCRIPTION' OR (t.metadata::jsonb)->>'type' = 'subscription')
      ORDER BY t.created_at DESC
    `);
    console.log(`Found ${txRes.rows.length} completed subscription transactions.`);
    for (const row of txRes.rows) {
      console.log(`Transaction ID: ${row.id}`);
      console.log(`  User: ${row.username} (${row.user_id})`);
      console.log(`  Package: ${row.package_name} (${row.package_id})`);
      console.log(`  Payment ID: ${row.payment_id}, Type: ${row.payment_type}`);
      console.log(`  Metadata:`, row.metadata);
      console.log(`  Created At: ${row.created_at}`);

      // Check if they have a matching subscription in pi_subscriptions
      const subRes = await client.query(`
        SELECT id, sub_id, status, expires_at, last_processed_at, created_at 
        FROM pi_subscriptions 
        WHERE user_id = $1 AND (package_id = $2 OR sub_id = $3)
      `, [row.user_id, row.package_id, row.payment_id]);
      if (subRes.rows.length > 0) {
        console.log(`  ✅ Subscription found:`, subRes.rows[0]);
      } else {
        console.log(`  ❌ NO SUBSCRIPTION FOUND IN DATABASE!`);
      }
      console.log("-----------------------------------------");
    }

  } catch (error) {
    console.error("Error:", error);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
