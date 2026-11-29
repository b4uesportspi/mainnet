require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: "postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres",
  ssl: { rejectUnauthorized: false }
});

async function main() {
  try {
    const result = await pool.query(`
      WITH ranked_users AS (
         SELECT
           u.id,
           u.username,
           u.email,
           LOWER(TRIM(u.email)) AS normalized_email,
           COALESCE(u.last_login, u.created_at) AS last_seen_at,
           ROW_NUMBER() OVER (
             PARTITION BY LOWER(TRIM(u.email))
             ORDER BY COALESCE(u.last_login, u.created_at) DESC, u.created_at DESC, u.id DESC
           ) AS email_rank
         FROM app_users u
         WHERE u.email IS NOT NULL
           AND TRIM(u.email) <> ''
           AND COALESCE(u.last_login, u.created_at) <= NOW() - INTERVAL '7 days'
       )
       SELECT COUNT(*) as count FROM ranked_users WHERE email_rank = 1
    `);
    console.log("Eligible inactive users:", result.rows[0].count);

    const result2 = await pool.query(`
       WITH buyer_stats AS (
         SELECT
           u.id,
           u.username,
           u.email,
           LOWER(TRIM(u.email)) AS normalized_email,
           COUNT(t.id) AS completed_purchases,
           MAX(t.created_at) AS last_purchase_at,
           ROW_NUMBER() OVER (
             PARTITION BY LOWER(TRIM(u.email))
             ORDER BY COUNT(t.id) DESC, MAX(t.created_at) DESC, u.created_at DESC, u.id DESC
           ) AS email_rank
         FROM app_users u
         JOIN app_transactions t
           ON t.user_id = u.id
          AND t.status = 'completed'
         WHERE u.email IS NOT NULL
           AND TRIM(u.email) <> ''
         GROUP BY u.id, u.username, u.email, u.created_at
       )
       SELECT COUNT(*) as count FROM buyer_stats WHERE email_rank = 1
    `);
    console.log("Eligible monthly buyers:", result2.rows[0].count);
    
    // Check if the schemas were created successfully
    const result3 = await pool.query(`
      SELECT table_name FROM information_schema.tables WHERE table_name = 'marketing_email_sends'
    `);
    console.log("Does marketing_email_sends exist?", result3.rows.length > 0);
  } catch (error) {
    console.error(error);
  } finally {
    await pool.end();
  }
}
main();
