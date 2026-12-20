const { Pool } = require('pg');
const conn = 'postgresql://postgres.njjrfubudtoytvcjahjw:qyLg%3F8G%26a%21fYY%21F@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=disable';
(async () => {
  const pool = new Pool({ connectionString: conn, ssl: { rejectUnauthorized: false }, max: 1, idleTimeoutMillis: 1000 });
  const client = await pool.connect();
  try {
    const res = await client.query("select u.id, u.username, u.wallet_address, coalesce(sum(case when lower(t.status) in ('completed','approved') then 1 else 0 end),0)::int as completed_tx_count from app_users u left join app_transactions t on t.user_id = u.id where u.wallet_address is not null and trim(u.wallet_address) <> '' group by u.id, u.username, u.wallet_address order by u.username");
    console.log(JSON.stringify(res.rows, null, 2));
  } finally {
    client.release();
    await pool.end();
  }
})();
