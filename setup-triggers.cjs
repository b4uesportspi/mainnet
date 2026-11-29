const { Client } = require('pg');

const DATABASE_URL = "postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres";

async function main() {
  const client = new Client({ 
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
  await client.connect();

  console.log("Connected to DB. Creating table if not exists...");
  
  await client.query(`
    CREATE TABLE IF NOT EXISTS app_notifications (
      id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id VARCHAR NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'info',
      status TEXT NOT NULL DEFAULT 'unread',
      metadata JSONB DEFAULT '{}'::jsonb,
      read_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);

  console.log("Setting up triggers...");

  const sql = `
    -- 1. Function to handle transaction updates
    CREATE OR REPLACE FUNCTION notify_transaction_change()
    RETURNS TRIGGER AS $$
    BEGIN
      IF OLD.status IS DISTINCT FROM NEW.status THEN
        INSERT INTO app_notifications (user_id, title, message, type)
        VALUES (
          NEW.user_id, 
          'Payment ' || INITCAP(NEW.status), 
          'Your payment for ' || COALESCE(NEW.package_id, 'a service') || ' was ' || NEW.status || '.',
          'purchase'
        );
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_notify_transaction ON app_transactions;
    CREATE TRIGGER trg_notify_transaction
    AFTER UPDATE ON app_transactions
    FOR EACH ROW EXECUTE FUNCTION notify_transaction_change();
  `;

  await client.query(sql);
  console.log("Triggers setup successfully.");
  await client.end();
}

main().catch(console.error);
