import pg from 'pg';
const { Client } = pg;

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
  console.log('Connected to source and target databases.');
}

async function checkSchemaExists(client, schemaName) {
  const res = await query(client, `
    SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1
  `, [schemaName]);
  return res.length > 0;
}

async function terminateOtherConnections() {
  console.log('Terminating other active connections to target database to release locks...');
  try {
    const res = await query(dst, `
      SELECT pg_terminate_backend(pid) 
      FROM pg_stat_activity 
      WHERE datname = current_database() 
        AND pid <> pg_backend_pid()
    `);
    console.log(`Terminated ${res.length} active connection(s).`);
  } catch (e) {
    console.warn('Warning: Could not terminate other connections (this is normal if permissions are restricted):', e.message || e);
  }
}

async function dropAndRecreateSchema(schemaName) {
  if (schemaName === 'public') {
    await terminateOtherConnections();
  }
  
  console.log(`Dropping and recreating schema "${schemaName}" on target...`);
  try {
    await execute(dst, `DROP SCHEMA IF EXISTS ${quoteIdent(schemaName)} CASCADE`);
  } catch (e) {
    console.error(`ERROR: DROP SCHEMA "${schemaName}" failed:`, e.message || e);
    throw e;
  }
  try {
    await execute(dst, `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schemaName)}`);
    await execute(dst, `GRANT USAGE ON SCHEMA ${quoteIdent(schemaName)} TO public`);
    await execute(dst, `GRANT CREATE ON SCHEMA ${quoteIdent(schemaName)} TO public`);
    console.log(`Schema "${schemaName}" initialized.`);
  } catch (e) {
    console.error(`ERROR: CREATE/GRANT on "${schemaName}" failed:`, e.message || e);
    throw e;
  }
}

async function copyExtensions() {
  console.log('Syncing database extensions...');
  const extensions = await query(src, "SELECT extname FROM pg_extension WHERE extname NOT IN ('plpgsql') ORDER BY extname");
  for (const { extname } of extensions) {
    console.log(`- Enabling extension: ${extname}`);
    try {
      await execute(dst, `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(extname)}`);
    } catch (e) {
      console.warn(`Warning: Failed to create extension "${extname}":`, e.message || e);
    }
  }
}

async function copySequences(schemaName) {
  console.log(`Creating sequences for schema "${schemaName}"...`);
  const sequences = await query(src, `
    SELECT sequence_name, start_value, minimum_value, maximum_value, increment, cycle_option
    FROM information_schema.sequences
    WHERE sequence_schema = $1
    ORDER BY sequence_name
  `, [schemaName]);

  for (const seq of sequences) {
    const sql = `CREATE SEQUENCE ${quoteIdent(schemaName)}.${quoteIdent(seq.sequence_name)} START WITH ${seq.start_value} INCREMENT BY ${seq.increment} MINVALUE ${seq.minimum_value} MAXVALUE ${seq.maximum_value} ${seq.cycle_option === 'YES' ? 'CYCLE' : 'NO CYCLE'}`;
    console.log(`- Creating sequence: ${seq.sequence_name}`);
    await execute(dst, sql);
  }
}

async function createTables(schemaName) {
  console.log(`Creating table structures for schema "${schemaName}"...`);
  const tables = await query(src, `SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename`, [schemaName]);
  
  for (const { tablename } of tables) {
    console.log(`- Creating table: ${tablename}`);
    const columns = await query(src, `
      SELECT column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length, numeric_precision, numeric_scale
      FROM information_schema.columns
      WHERE table_schema=$1 AND table_name=$2
      ORDER BY ordinal_position
    `, [schemaName, tablename]);

    const columnDefs = columns.map(col => {
      const type = formatColumnType(col);
      const nullable = col.is_nullable === 'NO' ? ' NOT NULL' : '';
      const defaultClause = col.column_default ? ` DEFAULT ${col.column_default}` : '';
      return `  ${quoteIdent(col.column_name)} ${type}${defaultClause}${nullable}`;
    });

    await execute(dst, `CREATE TABLE ${quoteIdent(schemaName)}.${quoteIdent(tablename)} (\n${columnDefs.join(',\n')}\n)`);
  }
  return tables.map(r => r.tablename);
}

async function enableRLS(schemaName) {
  console.log(`Syncing Row Level Security (RLS) status for schema "${schemaName}"...`);
  const rlsStatus = await query(src, `
    SELECT tablename, rowsecurity 
    FROM pg_tables 
    JOIN pg_class ON pg_class.relname = pg_tables.tablename
    JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
    WHERE pg_namespace.nspname = $1
    ORDER BY tablename
  `, [schemaName]);

  for (const { tablename, rowsecurity } of rlsStatus) {
    if (rowsecurity) {
      console.log(`- Enabling RLS on table: ${tablename}`);
      await execute(dst, `ALTER TABLE ${quoteIdent(schemaName)}.${quoteIdent(tablename)} ENABLE ROW LEVEL SECURITY`);
    }
  }
}

async function copyData(schemaName, tableNames) {
  const BATCH_SIZE_LIMIT = 1000;
  const MAX_PARAMS_LIMIT = 60000;

  for (const tablename of tableNames) {
    console.log(`Copying data for table "${schemaName}.${tablename}"...`);
    const columns = await query(src, `SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position`, [schemaName, tablename]);
    const columnNames = columns.map(c => quoteIdent(c.column_name));

    // Get ordering columns: primary key if available, otherwise ctid
    let orderClause = 'ctid';
    try {
      const pkCols = await query(src, `
        SELECT a.attname AS column_name
        FROM pg_index i
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = ($1 || '.' || $2)::regclass AND i.indisprimary
        ORDER BY a.attnum
      `, [schemaName, tablename]);
      if (pkCols.length > 0) {
        orderClause = pkCols.map(c => quoteIdent(c.column_name)).join(', ');
      }
    } catch (err) {
      console.log(`  (Note: could not retrieve primary key for ordering, falling back to ctid: ${err.message})`);
    }

    // Start a repeatable read transaction on the source to get a consistent snapshot
    await execute(src, 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    try {
      const srcCountRes = await query(src, `SELECT count(*) AS cnt FROM ${quoteIdent(schemaName)}.${quoteIdent(tablename)}`);
      const total = Number(srcCountRes[0].cnt || 0);
      if (total === 0) {
        console.log('  0 rows to copy.');
        await execute(src, 'COMMIT');
        continue;
      }

      // Determine target count (for resume-ability)
      const dstCountRes = await query(dst, `SELECT count(*) AS cnt FROM ${quoteIdent(schemaName)}.${quoteIdent(tablename)}`);
      let copied = Number(dstCountRes[0].cnt || 0);

      console.log(`  Source rows: ${total}, starting at offset: ${copied}`);

      // Calculate dynamic batch size based on column count to avoid parameter limits
      const batchSize = Math.max(1, Math.min(BATCH_SIZE_LIMIT, Math.floor(MAX_PARAMS_LIMIT / columns.length)));
      let offset = copied;

      while (offset < total) {
        const limit = Math.min(batchSize, total - offset);
        const selectSql = `SELECT ${columnNames.join(', ')} FROM ${quoteIdent(schemaName)}.${quoteIdent(tablename)} ORDER BY ${orderClause} LIMIT ${limit} OFFSET ${offset}`;
        const rows = await query(src, selectSql);
        if (!rows.length) break;

        const valuePlaceholders = [];
        const values = [];
        for (let r = 0; r < rows.length; r++) {
          const row = rows[r];
          const rowPlace = columnNames.map((_, ci) => `$${r * columnNames.length + ci + 1}`);
          valuePlaceholders.push(`(${rowPlace.join(', ')})`);
          for (const c of columns) {
            values.push(row[c.column_name]);
          }
        }

        const insertSql = `INSERT INTO ${quoteIdent(schemaName)}.${quoteIdent(tablename)} (${columnNames.join(', ')}) VALUES ${valuePlaceholders.join(', ')}`;

        await execute(dst, 'BEGIN');
        try {
          await execute(dst, insertSql, values);
          await execute(dst, 'COMMIT');
        } catch (e) {
          await execute(dst, 'ROLLBACK');
          console.error(`  Failed on batch insert for ${tablename} at offset ${offset}:`, e.message || e);
          throw e;
        }

        offset += rows.length;
        copied += rows.length;
        if (offset % 10000 === 0 || offset >= total) {
          console.log(`  copied ${copied}/${total} rows`);
        }
      }
      await execute(src, 'COMMIT');
    } catch (err) {
      await execute(src, 'ROLLBACK').catch(() => {});
      console.error(`  Failed during repeatable read read-loop for ${tablename}:`, err.message || err);
      throw err;
    }
  }
}

async function copyConstraintsAndIndexes(schemaName) {
  console.log(`Creating constraints and indexes for schema "${schemaName}"...`);
  const tables = await query(src, `SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`, [schemaName]);
  
  // Phase 1: Recreate non-foreign-key constraints (Primary keys, Uniques, Checks)
  console.log('Phase 1: Recreating Primary Key, Unique, and Check constraints...');
  for (const { tablename } of tables) {
    const constraints = await query(src, `
      SELECT conname, pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname=$1 AND t.relname=$2 AND c.contype IN ('p', 'u', 'c')
      ORDER BY conname
    `, [schemaName, tablename]);

    for (const { conname, definition } of constraints) {
      console.log(`- Creating constraint ${conname} on ${tablename}`);
      await execute(dst, `ALTER TABLE ${quoteIdent(schemaName)}.${quoteIdent(tablename)} ADD CONSTRAINT ${quoteIdent(conname)} ${definition}`);
    }
  }

  // Phase 2: Recreate foreign key constraints
  console.log('Phase 2: Recreating Foreign Key constraints...');
  for (const { tablename } of tables) {
    const constraints = await query(src, `
      SELECT conname, pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname=$1 AND t.relname=$2 AND c.contype = 'f'
      ORDER BY conname
    `, [schemaName, tablename]);

    for (const { conname, definition } of constraints) {
      console.log(`- Creating foreign key ${conname} on ${tablename}`);
      await execute(dst, `ALTER TABLE ${quoteIdent(schemaName)}.${quoteIdent(tablename)} ADD CONSTRAINT ${quoteIdent(conname)} ${definition}`);
    }
  }

  // Phase 3: Recreate indexes
  console.log('Phase 3: Recreating Indexes...');
  for (const { tablename } of tables) {
    const indexes = await query(src, `SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename=$2 ORDER BY indexname`, [schemaName, tablename]);
    for (const { indexdef } of indexes) {
      console.log(`- Creating index on ${tablename}`);
      try {
        await execute(dst, indexdef);
      } catch (e) {
        // If it's a primary key index, it might already be created by the constraint
        if (e.message.includes('already exists')) {
          console.log(`  (Index already exists, skipped)`);
        } else {
          throw e;
        }
      }
    }
  }
}

async function copyViews(schemaName) {
  console.log(`Recreating views for schema "${schemaName}"...`);
  const views = await query(src, `SELECT table_name, view_definition FROM information_schema.views WHERE table_schema=$1 ORDER BY table_name`, [schemaName]);
  for (const { table_name, view_definition } of views) {
    console.log(`- Creating view: ${table_name}`);
    await execute(dst, `CREATE OR REPLACE VIEW ${quoteIdent(schemaName)}.${quoteIdent(table_name)} AS ${view_definition}`);
  }
}

async function copyFunctions(schemaName) {
  console.log(`Recreating custom functions for schema "${schemaName}"...`);
  const functions = await query(src, `
    SELECT pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p
    JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = $1
    ORDER BY p.proname
  `, [schemaName]);

  for (const { definition } of functions) {
    console.log('- Creating function...');
    await execute(dst, definition);
  }
}

async function copyTriggers(schemaName) {
  console.log(`Recreating triggers for schema "${schemaName}"...`);
  const triggers = await query(src, `
    SELECT tg.tgname, pg_get_triggerdef(tg.oid) as def
    FROM pg_trigger tg
    JOIN pg_class tab ON tg.tgrelid = tab.oid
    JOIN pg_namespace n ON tab.relnamespace = n.oid
    WHERE n.nspname = $1 AND NOT tg.tgisinternal
  `, [schemaName]);

  for (const { tgname, def } of triggers) {
    console.log(`- Creating trigger: ${tgname}`);
    await execute(dst, def);
  }
}

async function copyRLSPolicies(schemaName) {
  console.log(`Recreating Row Level Security (RLS) policies for schema "${schemaName}"...`);
  const policies = await query(src, `
    SELECT 
      schemaname, 
      tablename, 
      policyname, 
      permissive, 
      roles, 
      cmd, 
      qual, 
      with_check
    FROM pg_policies
    WHERE schemaname = $1
  `, [schemaName]);

  for (const pol of policies) {
    console.log(`- Creating policy "${pol.policyname}" on ${pol.tablename}`);
    
    const permissiveClause = pol.permissive === 'RESTRICTIVE' ? 'AS RESTRICTIVE' : 'AS PERMISSIVE';
    const cmdClause = pol.cmd && pol.cmd !== 'ALL' ? `FOR ${pol.cmd}` : 'FOR ALL';
    
    let rolesList = 'public';
    if (pol.roles) {
      let rolesArr = [];
      if (Array.isArray(pol.roles)) {
        rolesArr = pol.roles;
      } else if (typeof pol.roles === 'string') {
        rolesArr = pol.roles.replace(/[{}]/g, '').split(',');
      }
      rolesList = rolesArr.map(r => {
        const trimmed = r.trim();
        if (trimmed.toLowerCase() === 'public') return 'public';
        return quoteIdent(trimmed);
      }).join(', ');
    }
    
    const qualClause = pol.qual ? `USING (${pol.qual})` : '';
    const withCheckClause = pol.with_check ? `WITH CHECK (${pol.with_check})` : '';

    const sql = `CREATE POLICY ${quoteIdent(pol.policyname)} ON ${quoteIdent(schemaName)}.${quoteIdent(pol.tablename)} ${permissiveClause} ${cmdClause} TO ${rolesList} ${qualClause} ${withCheckClause}`;
    await execute(dst, sql);
  }
}

async function syncSequences(schemaName) {
  console.log(`Syncing current sequence values for schema "${schemaName}"...`);
  const sequences = await query(src, `
    SELECT sequence_name 
    FROM information_schema.sequences 
    WHERE sequence_schema=$1 
    ORDER BY sequence_name
  `, [schemaName]);

  for (const { sequence_name } of sequences) {
    const seqValueRes = await query(src, `SELECT last_value, is_called FROM ${quoteIdent(schemaName)}.${quoteIdent(sequence_name)}`);
    if (seqValueRes.length === 0) continue;
    const { last_value, is_called } = seqValueRes[0];
    console.log(`- Setting sequence "${sequence_name}" to ${last_value} (is_called: ${is_called})`);
    await execute(dst, `SELECT setval('${quoteIdent(schemaName)}.${quoteIdent(sequence_name)}', $1, ${is_called ? 'true' : 'false'})`, [last_value]);
  }
}

async function verifyCounts(schemaName) {
  console.log(`Verifying row counts for schema "${schemaName}"...`);
  const srcTables = await query(src, `SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename`, [schemaName]);
  const mismatches = [];
  
  for (const { tablename } of srcTables) {
    const srcCount = await query(src, `SELECT count(*) AS cnt FROM ${quoteIdent(schemaName)}.${quoteIdent(tablename)}`);
    const dstCount = await query(dst, `SELECT count(*) AS cnt FROM ${quoteIdent(schemaName)}.${quoteIdent(tablename)}`);
    const s = Number(srcCount[0].cnt);
    const d = Number(dstCount[0].cnt);
    if (s !== d) {
      mismatches.push({ tablename, source: s, target: d });
    }
    console.log(`- ${tablename}: source = ${s}, target = ${d}`);
  }
  
  if (mismatches.length === 0) {
    console.log(`All table row counts match for schema "${schemaName}"!`);
  } else {
    console.warn(`WARNING: Mismatches found in schema "${schemaName}" (this is normal if the source database is live and receiving new writes during the transfer):`, mismatches);
  }
}

async function transferSchema(schemaName) {
  console.log(`\n========================================`);
  console.log(`STARTING TRANSFER FOR SCHEMA: ${schemaName}`);
  console.log(`========================================`);

  await dropAndRecreateSchema(schemaName);
  await copySequences(schemaName);
  
  // Functions should be copied BEFORE tables if column defaults call them,
  // but definitely BEFORE triggers.
  await copyFunctions(schemaName);
  
  const tableNames = await createTables(schemaName);
  await enableRLS(schemaName);
  await copyData(schemaName, tableNames);
  await copyConstraintsAndIndexes(schemaName);
  await copyViews(schemaName);
  await copyTriggers(schemaName);
  await copyRLSPolicies(schemaName);
  await syncSequences(schemaName);
  await verifyCounts(schemaName);
  
  console.log(`\nSuccessfully transferred schema: ${schemaName}`);
}

async function main() {
  const start = Date.now();
  try {
    await connectDatabases();
    
    // Copy extensions first
    await copyExtensions();
    
    // Transfer public schema
    await transferSchema('public');
    
    // Check if drizzle schema exists in source, and copy if so
    const drizzleExists = await checkSchemaExists(src, 'drizzle');
    if (drizzleExists) {
      await transferSchema('drizzle');
    } else {
      console.log('\nDrizzle schema not found in source database, skipping.');
    }

    const duration = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`\n========================================`);
    console.log(`DATABASE TRANSFER COMPLETED SUCCESSFULLY in ${duration} seconds!`);
    console.log(`========================================`);
  } catch (error) {
    console.error('\n========================================');
    console.error('DATABASE TRANSFER FAILED:', error);
    console.error('========================================');
    process.exit(1);
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}

main();
