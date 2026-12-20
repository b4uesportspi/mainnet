import { Client } from 'pg';

const srcConfig = {
  user: 'postgres.zbxgunwlnovetidhvkat',
  password: 'XszyW3IPfwpqT881',
  host: 'aws-1-ap-southeast-1.pooler.supabase.com',
  port: 6543,
  database: 'postgres',
  ssl: { rejectUnauthorized: false, servername: 'aws-1-ap-southeast-1.pooler.supabase.com' },
};

async function main() {
  const client = new Client(srcConfig);
  await client.connect();
  const res = await client.query("SELECT count(*) AS cnt FROM public.pi_price_history");
  console.log('pi_price_history count:', res.rows[0].cnt);
  await client.end();
}

main().catch(err => { console.error(err); process.exit(1); });
