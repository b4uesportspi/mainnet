import pg from 'pg';

const DATABASE_URL = 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres';

async function main() {
  const pool = new pg.Pool({ 
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
  const client = await pool.connect();
  try {
    console.log("=== BACKFILLING SUBSCRIPTIONS FROM COMPLETED TRANSACTIONS ===");
    const txRes = await client.query(`
      SELECT t.id, t.user_id, t.package_id, t.payment_id, t.metadata, t.created_at, t.pi_amount
      FROM app_transactions t
      WHERE t.status = 'completed' AND (t.payment_type = 'SUBSCRIPTION' OR (t.metadata::jsonb)->>'type' = 'subscription')
      ORDER BY t.created_at ASC
    `);

    for (const tx of txRes.rows) {
      // Check if subscription already exists
      const subCheck = await client.query(
        "SELECT id FROM pi_subscriptions WHERE sub_id = $1",
        [tx.payment_id]
      );

      if (subCheck.rows.length > 0) {
        console.log(`Subscription for payment ${tx.payment_id} already exists. Skipping.`);
        continue;
      }

      console.log(`Backfilling subscription for payment: ${tx.payment_id}`);

      const metadata = tx.metadata || {};
      const subDetails = metadata.subscriptionDetails || {};
      
      const subType = subDetails.subscriptionType || metadata.subscriptionType || 'weekly';
      const durationDays = subType === 'monthly' ? 30 : 7;
      
      const createdAt = new Date(tx.created_at);
      const expiresAt = new Date(createdAt.getTime() + durationDays * 24 * 60 * 60 * 1000);

      const userName = subDetails.userName || metadata.userName || null;
      const userEmail = subDetails.userEmail || metadata.userEmail || null;
      const userPhone = subDetails.userPhone || metadata.userPhone || null;
      const userGameIgn = subDetails.userGameIgn || metadata.userGameIgn || null;
      const userGameUid = subDetails.userGameUid || metadata.userGameUid || null;
      const userTeamName = subDetails.userTeamName || metadata.userTeamName || null;
      const subscriptionName = subDetails.subscriptionName || metadata.subscriptionName || (subType === 'monthly' ? 'PUBG Monthly Tournament Pass' : 'PUBG Weekly Tournament Pass');
      const amountPi = tx.pi_amount || (subType === 'monthly' ? 30.0000 : 20.0000);

      await client.query(`
        INSERT INTO pi_subscriptions (
          user_id, package_id, sub_id, auto_renew, status, 
          expires_at, last_processed_at, user_name, user_email, user_phone, 
          user_game_ign, user_game_uid, user_team_name, subscription_type, 
          subscription_name, subscription_duration, amount_pi, created_at, updated_at
        ) VALUES (
          $1, $2, $3, false, 'active', 
          $4, $5, $6, $7, $8, 
          $9, $10, $11, $12, 
          $13, $14, $15, $16, $17
        )
      `, [
        tx.user_id, tx.package_id, tx.payment_id,
        expiresAt, createdAt, userName, userEmail, userPhone,
        userGameIgn, userGameUid, userTeamName, subType,
        subscriptionName, `${durationDays} days`, amountPi, createdAt, createdAt
      ]);

      console.log(`✅ Subscription created successfully for user ${tx.user_id} (${subType}) expires: ${expiresAt.toISOString()}`);
    }

  } catch (error) {
    console.error("Error backfilling subscriptions:", error);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
