import pg from 'pg';

const DATABASE_URL = 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres';

async function main() {
  const pool = new pg.Pool({ 
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
  const client = await pool.connect();
  try {
    console.log("Checking transactions table...");

    // Check if there are transactions where user_id IS NULL
    const nullUserTx = await client.query("SELECT id, payment_id, status, txid, created_at FROM app_transactions WHERE user_id IS NULL");
    console.log(`Transactions with NULL user_id:`, nullUserTx.rows);

    // Check if there are transactions where user_id is empty string
    const emptyUserTx = await client.query("SELECT id, payment_id, status, txid, created_at FROM app_transactions WHERE user_id = ''");
    console.log(`Transactions with empty user_id:`, emptyUserTx.rows);

  } catch (error) {
    console.error("Error running query:", error);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
