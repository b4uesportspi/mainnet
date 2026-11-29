import { Client } from 'pg';

const sourceConfig = {
  user: 'postgres.zbxgunwlnovetidhvkat',
  password: 'XszyW3IPfwpqT881',
  host: 'aws-1-ap-southeast-1.pooler.supabase.com',
  port: 6543,
  database: 'postgres',
  ssl: { rejectUnauthorized: false, servername: 'aws-1-ap-southeast-1.pooler.supabase.com' },
};

const targetConfig = {
  user: 'postgres.njjrfubudtoytvcjahjw',
  password: 'qyLg?8G&a!fYY!F',
  host: 'aws-0-ap-southeast-1.pooler.supabase.com',
  port: 5432,
  database: 'postgres',
  ssl: { rejectUnauthorized: false, servername: 'aws-0-ap-southeast-1.pooler.supabase.com' },
};

const src = new Client(sourceConfig);
const dst = new Client(targetConfig);

function quoteIdent(value) {
  return '"' + value.replace(/"/g, '""') + '"';
}

function formatColumnType(column) {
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
  if (dt === 'ARRAY' || dt === 'USER-DEFINED') {
    return column.udt_name;
  }
  return dt;
}

async function query(client, text, params = []) {
  const res = await client.query(text, params);
  return res.rows;
}

async function execute(client, text, params = []) {
  await client.query(text, params);
}

async function connectDatabases() {
  await src.connect();
  await dst.connect();
  console.log('Connected to source and target databases');
}

async function dropAndRecreatePublic() {
  console.log('Dropping and recreating public schema on target');
  try {
    await execute(dst, 'DROP SCHEMA IF EXISTS public CASCADE');
  } catch (e) {
    console.warn('Warning: DROP SCHEMA failed, continuing:', e.message || e);
  }
  try {
    await execute(dst, 'CREATE SCHEMA IF NOT EXISTS public');
    await execute(dst, 'GRANT USAGE ON SCHEMA public TO public');
    await execute(dst, 'GRANT CREATE ON SCHEMA public TO public');
  } catch (e) {
    console.warn('Warning: CREATE/GRANT on public failed, continuing:', e.message || e);
  }
}

async function copyExtensions() {
  const extensions = await query(src, "SELECT extname FROM pg_extension WHERE extname NOT IN ('plpgsql') ORDER BY extname");
  for (const { extname } of extensions) {
    console.log('Creating extension', extname);
    await execute(dst, `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(extname)}`);
  }
}

async function copySequences() {
  const sequences = await query(src, `
    SELECT sequence_name, start_value, minimum_value, maximum_value, increment, cycle_option
    FROM information_schema.sequences
    WHERE sequence_schema = 'public'
    ORDER BY sequence_name
  `);
  for (const seq of sequences) {
    const sql = `CREATE SEQUENCE public.${quoteIdent(seq.sequence_name)} START WITH ${seq.start_value} INCREMENT BY ${seq.increment} MINVALUE ${seq.minimum_value} MAXVALUE ${seq.maximum_value} ${seq.cycle_option === 'YES' ? 'CYCLE' : 'NO CYCLE'}`;
    console.log('Creating sequence', seq.sequence_name);
    await execute(dst, sql);
  }
}

async function createTables() {
  const tables = await query(src, `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
  for (const { tablename } of tables) {
    console.log('Creating table', tablename);
    const columns = await query(src, `
      SELECT column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length, numeric_precision, numeric_scale
      FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1
      ORDER BY ordinal_position
    `, [tablename]);
    const columnDefs = columns.map(col => {
      const type = formatColumnType(col);
      const nullable = col.is_nullable === 'NO' ? ' NOT NULL' : '';
      const defaultClause = col.column_default ? ` DEFAULT ${col.column_default}` : '';
      return `  ${quoteIdent(col.column_name)} ${type}${defaultClause}${nullable}`;
    });
    await execute(dst, `CREATE TABLE public.${quoteIdent(tablename)} (\n${columnDefs.join(',\n')}\n)`);
  }
  return tables.map(r => r.tablename);
}

async function copyData(tableNames) {
  const BATCH_SIZE = 1000;
  for (const tablename of tableNames) {
    console.log('Copying data for', tablename);
    const columns = await query(src, `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [tablename]);
    const columnNames = columns.map(c => quoteIdent(c.column_name));

    // Determine resume offset by checking target count
    const dstCountRes = await query(dst, `SELECT count(*) AS cnt FROM public.${quoteIdent(tablename)}`);
    let copied = Number(dstCountRes[0].cnt || 0);

    // Get ordering columns: primary key if available, otherwise ctid
    const pkCols = await query(src, `
      SELECT a.attname AS column_name
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary
      ORDER BY a.attnum
    `, [tablename]);
    const orderClause = pkCols.length > 0 ? pkCols.map(c => quoteIdent(c.column_name)).join(', ') : 'ctid';

    // Get total rows in source to report progress
    const srcCountRes = await query(src, `SELECT count(*) AS cnt FROM public.${quoteIdent(tablename)}`);
    const total = Number(srcCountRes[0].cnt || 0);
    if (total === 0) {
      console.log('  no rows');
      continue;
    }

    console.log(`  total rows in source: ${total}, starting at offset: ${copied}`);

    let offset = copied;
    while (offset < total) {
      const limit = Math.min(BATCH_SIZE, total - offset);
      const selectSql = `SELECT ${columnNames.join(', ')} FROM public.${quoteIdent(tablename)} ORDER BY ${orderClause} LIMIT ${limit} OFFSET ${offset}`;
      const rows = await query(src, selectSql);
      if (!rows.length) break;

      // Build multi-row insert
      const valuePlaceholders = [];
      const values = [];
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        const rowPlace = columnNames.map((_, ci) => `$${r * columnNames.length + ci + 1}`);
        valuePlaceholders.push(`(${rowPlace.join(', ')})`);
        for (const c of columns) values.push(row[c.column_name]);
      }
      const insertSql = `INSERT INTO public.${quoteIdent(tablename)} (${columnNames.join(', ')}) VALUES ${valuePlaceholders.join(', ')}`;

      // Insert in a transaction for safety
      await execute(dst, 'BEGIN');
      try {
        await execute(dst, insertSql, values);
        await execute(dst, 'COMMIT');
      } catch (e) {
        await execute(dst, 'ROLLBACK');
        throw e;
      }

      offset += rows.length;
      copied += rows.length;
      console.log(`  inserted ${rows.length} rows (total copied for ${tablename}: ${copied}/${total})`);
    }
  }
}

async function copyConstraintsAndIndexes() {
  const tables = await query(src, `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
  for (const { tablename } of tables) {
    const constraints = await query(src, `
      SELECT conname, pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname='public' AND t.relname=$1 AND c.contype IN ('p', 'u', 'f', 'c')
      ORDER BY c.contype, conname
    `, [tablename]);
    for (const { conname, definition } of constraints) {
      console.log('Creating constraint', conname, 'on', tablename);
      await execute(dst, `ALTER TABLE public.${quoteIdent(tablename)} ADD CONSTRAINT ${quoteIdent(conname)} ${definition}`);
    }
    const indexes = await query(src, `SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename=$1 ORDER BY indexname`, [tablename]);
    for (const { indexdef } of indexes) {
      console.log('Creating index for', tablename);
      await execute(dst, indexdef);
    }
  }
}

async function copyViewsAndFunctions() {
  const views = await query(src, `SELECT table_name, view_definition FROM information_schema.views WHERE table_schema='public' ORDER BY table_name`);
  for (const { table_name, view_definition } of views) {
    console.log('Creating view', table_name);
    await execute(dst, `CREATE OR REPLACE VIEW public.${quoteIdent(table_name)} AS ${view_definition}`);
  }
  const functions = await query(src, `
    SELECT pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p
    JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = 'public'
    ORDER BY p.proname
  `);
  for (const { definition } of functions) {
    console.log('Creating function');
    await execute(dst, definition);
  }
}

async function verifyCounts() {
  const srcTables = await query(src, `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
  const mismatches = [];
  for (const { tablename } of srcTables) {
    const srcCount = await query(src, `SELECT count(*) AS cnt FROM public.${quoteIdent(tablename)}`);
    const dstCount = await query(dst, `SELECT count(*) AS cnt FROM public.${quoteIdent(tablename)}`);
    const s = Number(srcCount[0].cnt);
    const d = Number(dstCount[0].cnt);
    if (s !== d) {
      mismatches.push({ tablename, source: s, target: d });
    }
    console.log(tablename, s, d);
  }
  if (mismatches.length === 0) {
    console.log('All table row counts match');
  } else {
    console.warn('Count mismatches found:', mismatches);
  }
}

async function main() {
  try {
    await connectDatabases();
    await dropAndRecreatePublic();
    await copyExtensions();
    await copySequences();
    const tableNames = await createTables();
    await copyData(tableNames);
    await copyConstraintsAndIndexes();
    await copyViewsAndFunctions();
    await verifyCounts();
    console.log('Transfer complete');
  } catch (error) {
    console.error('Transfer failed:', error);
    process.exit(1);
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}

main();
