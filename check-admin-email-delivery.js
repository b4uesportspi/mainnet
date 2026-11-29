import { Pool } from 'pg';

const DATABASE_URL = 'postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres';

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  }
});

async function checkEmailDelivery() {
  try {
    console.log('🔍 Checking admin email delivery status...\n');

    // Query 1: Active admins
    console.log('=== ACTIVE ADMINS ===');
    const adminsResult = await pool.query(
      'SELECT id, email, is_active FROM app_admins WHERE is_active = true ORDER BY id;'
    );
    console.log(`Found ${adminsResult.rows.length} active admins:`);
    adminsResult.rows.forEach(admin => {
      console.log(`  - ID: ${admin.id}, Email: ${admin.email}, Active: ${admin.is_active}`);
    });

    // Query 2: Recent completed transactions with email_sent status
    console.log('\n=== RECENT COMPLETED TRANSACTIONS (last 20) ===');
    const transactionsResult = await pool.query(`
      SELECT 
        t.id,
        t.payment_id,
        t.txid,
        t.status,
        t.pi_amount,
        t.usd_amount,
        t.email_sent,
        u.email AS user_email,
        u.username,
        p.name AS package_name,
        p.game,
        t.created_at
      FROM app_transactions t
      JOIN app_users u ON t.user_id = u.id
      JOIN app_packages p ON t.package_id = p.id
      WHERE t.status = 'completed'
      ORDER BY t.created_at DESC
      LIMIT 20;
    `);

    console.log(`Found ${transactionsResult.rows.length} recent completed transactions:\n`);
    
    let emailSentCount = 0;
    let emailNotSentCount = 0;

    transactionsResult.rows.forEach((tx, idx) => {
      const emailStatus = tx.email_sent ? '✅ SENT' : '❌ NOT SENT';
      if (tx.email_sent) emailSentCount++;
      else emailNotSentCount++;

      console.log(`${idx + 1}. Transaction ${tx.id}`);
      console.log(`   User: ${tx.username} (${tx.user_email})`);
      console.log(`   Package: ${tx.package_name} (${tx.game})`);
      console.log(`   Amount: ${tx.pi_amount}π / ${tx.usd_amount}USD`);
      console.log(`   Status: ${tx.status} | Email Sent: ${emailStatus}`);
      console.log(`   Created: ${new Date(tx.created_at).toLocaleString()}`);
      console.log(`   Payment ID: ${tx.payment_id} | TXID: ${tx.txid}`);
      console.log();
    });

    // Summary
    console.log('=== EMAIL DELIVERY SUMMARY ===');
    console.log(`Total completed transactions: ${transactionsResult.rows.length}`);
    console.log(`User emails SENT: ${emailSentCount}`);
    console.log(`User emails NOT SENT: ${emailNotSentCount}`);
    console.log(`Delivery rate: ${((emailSentCount / transactionsResult.rows.length) * 100).toFixed(1)}%`);

    if (emailNotSentCount > 0) {
      console.log(`\n⚠️  WARNING: ${emailNotSentCount} transactions are missing user email confirmations`);
    }

    // Note about admin emails
    console.log('\n📧 Admin Email Status:');
    console.log('   NOTE: Admin emails are NOT tracked in database columns.');
    console.log('   Admin notifications are sent to all active admin emails above.');
    console.log('   Check application logs for admin email delivery status.');

  } catch (error) {
    console.error('❌ Error:', error.message);
  } finally {
    await pool.end();
  }
}

checkEmailDelivery();
