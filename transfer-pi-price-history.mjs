import { Client } from 'pg';

const srcCfg = {
  user: 'postgres.zbxgunwlnovetidhvkat',
  password: 'XszyW3IPfwpqT881',
  host: 'aws-1-ap-southeast-1.pooler.supabase.com',
  port: 6543,
  database: 'postgres',
  ssl: { rejectUnauthorized: false, servername: 'aws-1-ap-southeast-1.pooler.supabase.com' },
};
const dstCfg = {
  user: 'postgres.njjrfubudtoytvcjahjw',
  password: 'qyLg?8G&a!fYY!F',
  host: 'aws-0-ap-southeast-1.pooler.supabase.com',
  port: 5432,
  database: 'postgres',
  ssl: { rejectUnauthorized: false, servername: 'aws-0-ap-southeast-1.pooler.supabase.com' },
};

const BATCH = 2000;
const TABLE = 'pi_price_history';

function quoteIdent(v){ return '"'+v.replace(/"/g,'""')+'"'; }

async function main(){
  const src = new Client(srcCfg);
  const dst = new Client(dstCfg);
  await src.connect(); await dst.connect();
  console.log('Connected to source and target');

  const colsRes = await src.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position", [TABLE]);
  const columns = colsRes.rows.map(r=>r.column_name);
  if(columns.length===0){ console.log('No columns found for',TABLE); process.exit(1); }
  const colQuoted = columns.map(c=>quoteIdent(c)).join(', ');

  const srcCountRes = await src.query(`SELECT count(*) AS cnt FROM public.${quoteIdent(TABLE)}`);
  const total = Number(srcCountRes.rows[0].cnt || 0);
  const dstCountRes = await dst.query(`SELECT count(*) AS cnt FROM public.${quoteIdent(TABLE)}`);
  let copied = Number(dstCountRes.rows[0].cnt || 0);
  console.log(`Total source rows: ${total}, already copied: ${copied}`);

  let offset = copied;
  while(offset < total){
    const limit = Math.min(BATCH, total - offset);
    const res = await src.query(`SELECT ${colQuoted} FROM public.${quoteIdent(TABLE)} ORDER BY ctid LIMIT $1 OFFSET $2`, [limit, offset]);
    if(res.rows.length===0) break;
    // build multi insert
    const placeholders = [];
    const vals = [];
    for(let r=0;r<res.rows.length;r++){
      const row = res.rows[r];
      const rowPlace = columns.map((_,ci)=>`$${r*columns.length + ci + 1}`);
      placeholders.push(`(${rowPlace.join(',')})`);
      for(const c of columns) vals.push(row[c]);
    }
    const insertSql = `INSERT INTO public.${quoteIdent(TABLE)} (${colQuoted}) VALUES ${placeholders.join(',')}`;
    try{
      await dst.query('BEGIN');
      await dst.query(insertSql, vals);
      await dst.query('COMMIT');
    }catch(e){
      await dst.query('ROLLBACK').catch(()=>{});
      console.error('Insert failed:', e.message);
      throw e;
    }
    offset += res.rows.length;
    copied += res.rows.length;
    console.log(`Inserted ${res.rows.length} rows; copied ${copied}/${total}`);
  }
  console.log('Done copying', TABLE);
  await src.end(); await dst.end();
}

main().catch(e=>{ console.error('Fatal:', e.message); process.exit(1); });
