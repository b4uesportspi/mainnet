const { Pool } = require('pg');
const conn = 'postgresql://postgres.njjrfubudtoytvcjahjw:qyLg%3F8G%26a%21fYY%21F@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=disable';
(async () => {
  const pool = new Pool({ connectionString: conn, ssl: { rejectUnauthorized: false }, max: 1 });
  const client = await pool.connect();
  try {
    const res = await client.query("select tablename from pg_tables where schemaname='public' order by tablename");
    console.log(JSON.stringify(res.rows, null, 2));
  } finally {
    client.release();
    await pool.end();
  }
})();
