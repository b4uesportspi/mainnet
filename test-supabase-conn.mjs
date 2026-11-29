import { Client } from 'pg';

const tests = [
  {
    name: 'source',
    config: {
      user: 'postgres.zbxgunwlnovetidhvkat',
      password: 'XszyW3IPfwpqT881',
      host: 'aws-1-ap-southeast-1.pooler.supabase.com',
      port: 6543,
      database: 'postgres',
      ssl: { rejectUnauthorized: false, servername: 'aws-1-ap-southeast-1.pooler.supabase.com' },
      application_name: 'supabase-transfer-source',
    },
  },
  {
    name: 'target',
    config: {
      user: 'postgres.jpjsnglidvvdwpsnlvnq',
      password: 'qyLg?8G&a!fYY!F',
      host: 'aws-0-ap-northeast-1.pooler.supabase.com',
      port: 5432,
      database: 'postgres',
      ssl: { rejectUnauthorized: false, servername: 'aws-0-ap-northeast-1.pooler.supabase.com' },
    },
  },
];

for (const test of tests) {
  console.log(`Testing ${test.name}...`);
  const client = new Client(test.config);
  try {
    await client.connect();
    const res = await client.query('SELECT version()');
    console.log(`${test.name} connected:`, res.rows[0]);
  } catch (err) {
    console.error(`${test.name} failed:`, err.message || err);
  } finally {
    await client.end().catch(() => {});
  }
}
