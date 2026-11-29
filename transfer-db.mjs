import { Client } from 'pg';

const SRC = 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres';
const DST = 'postgresql://postgres.jpjsnglidvvdwpsnlvnq:qyLg?8G&a!fYY!F@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres';

const src = new Client({ connectionString: SRC, ssl: { rejectUnauthorized: false } });
const dst = new Client({ connectionString: DST, ssl: { rejectUnauthorized: false } });

function quoteIdent(value) {
  return '"' + value.replace(/"/g, '""') + '"';
}

function formatType(column) {
  const dt = column.data_type;
  if (dt === 'character varying' || dt === 'varchar') {
    return column.character_maximum_length ? `varchar(${column.character_maximum_length})` : 'varchar';
  }
  if (dt === 'character') {
    return column.character_maximum_length ? `char(${column.character_maximum_length})` : 'char';
  }
  if (dt === 'numeric') {
    if (column.numeric_precision != null && column.numeric_scale != null) {
      return `numeric(${column.numeric_precision}, ${column.numeric_scale})`;
    }
    return 'numeric';
  }
  if (dt === 'ARRAY') {
    return column.udt_name;
  }
  if (dt === 'USER-DEFINED') {
    return column.udt_name;
  }
  return dt;
}

async function query(client, text, params = []) {
  const res = await client.query(text, params);
  return res.rows;
}

async function dropAndRecreatePublicSchema() {
  console.log('Dropping and recreating public schema on destination...');
  await dst.query('DROP SCHEMA public CASCADE');
  await dst.query('CREATE SCHEMA public');
  await dst.query('GRANT USAGE ON SCHEMA public TO public');
  await dst.query('GRANT CREATE ON SCHEMA public TO public');
  console.log('Public schema recreated.');
}

async function copyExtensions() {
  const extensions = await query(src, `SELECT extname, extversion FROM pg_extension WHERE extname NOT IN ('plpgsql') ORDER BY extname`);
  for (const ext of extensions) {
    console.log('Ensuring extension', ext.extname);
    await dst.query(`CREATE EXTENSION IF NOT EXISTS ${quoteIdent(ext.extname)}`);
  }
}

async function copySequences() {
  const sequences = await query(src, `SELECT sequence_name, start_value, minimum_value, maximum_value, increment, cycle_option, data_type FROM information_schema.sequences WHERE sequence_schema='public' ORDER BY sequence_name`);
  for (const seq of sequences) {
    console.log('Creating sequence', seq.sequence_name);
    const createSql = [`CREATE SEQUENCE public.${quoteIdent(seq.sequence_name)}`];
    createSql.push(`START WITH ${seq.start_value}`);
    createSql.push(`INCREMENT BY ${seq.increment}`);
    createSql.push(`MINVALUE ${seq.minimum_value}`);
    createSql.push(`MAXVALUE ${seq.maximum_value}`);
    createSql.push(seq.cycle_option === 'YES' ? 'CYCLE' : 'NO CYCLE');
    await dst.query(createSql.join(' '));
  }
}

async function createTables() {
  const tables = await query(src, `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
  for (const { tablename } of tables) {
    console.log('Creating table', tablename);
    const columns = await query(src, `SELECT column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length, numeric_precision, numeric_scale FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [tablename]);
    const lines = columns.map(column => {
      const type = formatType(column);
      const nullable = column.is_nullable === 'NO' ? ' NOT NULL' : '';
      const def = column.column_default ? ` DEFAULT ${column.column_default}` : '';
      return `  ${quoteIdent(column.column_name)} ${type}${def}${nullable}`;
    });
    const createSql = `CREATE TABLE public.${quoteIdent(tablename)} (\n${lines.join(',\n')}\n)`;
    await dst.query(createSql);
  }
  return tables.map(r => r.tablename);
}

async function copyTableData(tableNames) {
  for (const tablename of tableNames) {
    console.log('Copying data for', tablename);
    const { rows: columns } = await src.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [tablename]);
    const columnNames = columns.map(c => quoteIdent(c.column_name));
    const rows = await query(src, `SELECT * FROM public.${quoteIdent(tablename)}`);
    if (rows.length === 0) {
      console.log('  no rows to insert');
      continue;
    }
    const placeholders = columnNames.map((_, i) => `$${i + 1}`).join(', ');
    const insertSql = `INSERT INTO public.${quoteIdent(tablename)} (${columnNames.join(', ')}) VALUES (${placeholders})`;
    for (const row of rows) {
      const values = columns.map(c => row[c.column_name]);
      await dst.query(insertSql, values);
    }
    console.log(`  inserted ${rows.length} rows`);
  }
}

async function recreateConstraintsAndIndexes() {
  const tableNames = await query(src, `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
  for (const { tablename } of tableNames) {
    const constraints = await query(src, `
      SELECT conname, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname='public' AND t.relname=$1 AND c.contype IN ('p','u','f','c')
      ORDER BY c.contype, conname
    `, [tablename]);
    for (const constraint of constraints) {
      console.log('  creating constraint', constraint.conname, 'on', tablename);
      const sql = `ALTER TABLE public.${quoteIdent(tablename)} ADD CONSTRAINT ${quoteIdent(constraint.conname)} ${constraint.def}`;
      await dst.query(sql);
    }
    const indexes = await query(src, `SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename=$1 ORDER BY indexname`, [tablename]);
    for (const idx of indexes) {
      console.log('  creating index on', tablename, idx.indexdef);
      await dst.query(idx.indexdef);
    }
  }
}

async function syncSequences() {
  const sequences = await query(src, `SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema='public' ORDER BY sequence_name`);
  for (const { sequence_name } of sequences) {
    const seqValueRes = await query(src, `SELECT last_value, is_called FROM public.${quoteIdent(sequence_name)}`);
    if (seqValueRes.length === 0) continue;
    const { last_value, is_called } = seqValueRes[0];
    console.log('Setting sequence', sequence_name, 'to', last_value);
    await dst.query(`SELECT setval('public.${sequence_name}', $1, ${is_called ? 'true' : 'false'})`, [last_value]);
  }
}

async function copyViewsAndFunctions() {
  const views = await query(src, `SELECT table_name, view_definition FROM information_schema.views WHERE table_schema='public' ORDER BY table_name`);
  for (const view of views) {
    console.log('Creating view', view.table_name);
    await dst.query(`CREATE OR REPLACE VIEW public.${quoteIdent(view.table_name)} AS ${view.view_definition}`);
  }
  const functions = await query(src, `
    SELECT n.nspname AS schema_name, p.proname AS function_name, pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p
    JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = 'public'
    ORDER BY p.proname
  `);
  for (const fn of functions) {
    console.log('Creating function', fn.function_name);
    await dst.query(fn.definition);
  }
}

async function run() {
  try {
    await src.connect();
    await dst.connect();
    console.log('Connected to source and destination databases.');

    await dropAndRecreatePublicSchema();
    await copyExtensions();
    await copySequences();
    const tableNames = await createTables();
    await copyTableData(tableNames);
    await recreateConstraintsAndIndexes();
    await syncSequences();
    await copyViewsAndFunctions();

    console.log('Database transfer completed successfully.');
  } catch (error) {
    console.error('Transfer failed:', error);
    process.exit(1);
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}

run();
