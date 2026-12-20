import { Pool } from 'pg';

const pool = new Pool({
  connectionString: 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres',
  ssl: { rejectUnauthorized: false }
});

const result = await pool.query('SELECT id, email, username, is_active FROM app_admins ORDER BY id;');
console.log('\nAll admins in database:\n');
result.rows.forEach(a => {
  console.log(`  - ${a.username}: ${a.email} (active: ${a.is_active})`);
});

await pool.end();
