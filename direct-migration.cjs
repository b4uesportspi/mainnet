#!/usr/bin/env node

// Direct migration script with connection string
const { Client } = require('pg');

const connectionString = 'postgresql://postgres.ukjbpaopceazkibmqztn:.s7%2CW%2BY-DC7KcZc@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres';

async function applyPaymentTypeMigration() {
  const client = new Client({
    connectionString: connectionString,
    ssl: { rejectUnauthorized: false }
  });

  try {
    await client.connect();
    console.log('✅ Connected to database');

    // Step 1: Make package_id nullable
    console.log('📝 Step 1: Making package_id nullable...');
    try {
      await client.query(`
        ALTER TABLE app_transactions
        ALTER COLUMN package_id DROP NOT NULL;
      `);
      console.log('✅ package_id is now nullable');
    } catch (err) {
      if (err.message.includes('already')) {
        console.log('ℹ️  package_id is already nullable');
      } else {
        throw err;
      }
    }

    // Step 2: Add payment_type column
    console.log('📝 Step 2: Adding payment_type column...');
    try {
      await client.query(`
        ALTER TABLE app_transactions
        ADD COLUMN payment_type VARCHAR(50) DEFAULT 'TOKEN_PURCHASE';
      `);
      console.log('✅ payment_type column added');
    } catch (err) {
      if (err.message.includes('already exists')) {
        console.log('ℹ️  payment_type column already exists');
      } else {
        throw err;
      }
    }

    // Step 3: Add tournament_id column
    console.log('📝 Step 3: Adding tournament_id column...');
    try {
      await client.query(`
        ALTER TABLE app_transactions
        ADD COLUMN tournament_id TEXT;
      `);
      console.log('✅ tournament_id column added');
    } catch (err) {
      if (err.message.includes('already exists')) {
        console.log('ℹ️  tournament_id column already exists');
      } else {
        throw err;
      }
    }

    // Step 4: Add indexes
    console.log('📝 Step 4: Adding performance indexes...');
    try {
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_transactions_payment_type ON app_transactions(payment_type);
      `);
      console.log('✅ payment_type index created');
    } catch (err) {
      console.log('ℹ️  payment_type index already exists');
    }

    try {
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_transactions_tournament_id ON app_transactions(tournament_id);
      `);
      console.log('✅ tournament_id index created');
    } catch (err) {
      console.log('ℹ️  tournament_id index already exists');
    }

    // Step 5: Verify the schema
    console.log('🔍 Verifying schema changes...');
    const result = await client.query(`
      SELECT column_name, is_nullable, data_type
      FROM information_schema.columns
      WHERE table_name = 'app_transactions'
      AND column_name IN ('package_id', 'payment_type', 'tournament_id')
      ORDER BY column_name
    `);

    console.log('\n✅ Migration completed successfully!');
    console.log('📋 Final schema:');
    result.rows.forEach(row => {
      console.log(`  • ${row.column_name}: ${row.data_type} (nullable: ${row.is_nullable})`);
    });

    await client.end();
    console.log('\n🎉 Database migration finished! Your tournament payments are ready to go.\n');

  } catch (error) {
    console.error('\n❌ Migration failed:', error.message);
    await client.end();
    process.exit(1);
  }
}

applyPaymentTypeMigration();