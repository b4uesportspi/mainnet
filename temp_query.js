import pg from 'pg';
const { Client } = pg;
const client = new Client({
  connectionString: 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres',
  ssl: { rejectUnauthorized: false }
});

async function run() {
  try {
    await client.connect();
    
    // Check app_users columns
    const columnsRes = await client.query(`
      SELECT column_name 
      FROM information_schema.columns 
      WHERE table_name = 'app_users';
    `);
    
    if (columnsRes.rows.length === 0) {
      console.log("No table app_users found.");
      return;
    }

    const query = `
      SELECT username, wallet_address, pi_uid, last_login, updated_at
      FROM app_users
      ORDER BY COALESCE(last_login, updated_at) DESC
      LIMIT 10;
    `;
    const res = await client.query(query);
    console.log(JSON.stringify(res.rows, null, 2));

  } catch (err) {
    console.error(err);
  } finally {
    await client.end();
  }
}
run();
