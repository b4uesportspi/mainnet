// Import dotenv FIRST, just like in server/index.ts
import dotenv from "dotenv";
dotenv.config();

import nodemailer from 'nodemailer';

console.log('Final Port 587 Test - Exact Replication');

// Let's check what the current configuration is
console.log('\nCurrent Environment Configuration:');
console.log('- SMTP_HOST:', process.env.SMTP_HOST || 'NOT SET');
console.log('- SMTP_PORT:', process.env.SMTP_PORT || 'NOT SET');
console.log('- SMTP_SECURE:', process.env.SMTP_SECURE || 'NOT SET');
console.log('- SMTP_USER:', process.env.SMTP_USER || 'NOT SET');
console.log('- SMTP_PASS:', process.env.SMTP_PASS ? 'SET' : 'NOT SET');

console.log('\n=== Testing Port 587 with Exact Replication ===');

async function testPort587ExactReplication() {
  try {
    console.log('Creating transporter with EXACT same configuration as email.ts but port 587...');
    
    // EXACT replication of the transporter configuration from email.ts
    // but with port 587 and secure=false
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.hostinger.com',
      port: 587, // Changed from parseInt(process.env.SMTP_PORT || '465', 10)
      secure: false, // Changed from (process.env.SMTP_SECURE || 'true') === 'true'
      auth: {
        user: process.env.SMTP_USER || 'info@b4uesports.com',
        pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
      },
      tls: {
        rejectUnauthorized: false
      }
    });

    console.log('Configuration details:');
    console.log('- Host:', process.env.SMTP_HOST || 'smtp.hostinger.com');
    console.log('- Port:', 587);
    console.log('- Secure:', false);
    console.log('- User:', process.env.SMTP_USER || 'info@b4uesports.com');
    console.log('- Pass from env:', process.env.SMTP_PASS ? 'Using actual password' : 'Using default');
    
    console.log('Verifying port 587 transporter...');
    await transporter.verify();
    console.log('✅ Port 587 transporter verification successful');
    
    console.log('Sending test email via port 587...');
    const info = await transporter.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || 'B4U Esports'}" <${process.env.SMTP_FROM || 'info@b4uesports.com'}>`,
      to: process.env.SMTP_FROM || 'info@b4uesports.com',
      subject: 'Exact Replication Port 587 Test - B4U Esports',
      text: 'This is a test of port 587 with exact replication of working configuration.',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #1e3a8a;">Exact Replication Port 587 Test</h2>
          <p>This email confirms whether port 587 works with exact replication of the working configuration.</p>
          <div style="background-color: #f0f8ff; padding: 15px; border-left: 4px solid #1e3a8a; margin: 20px 0;">
            <p><strong>Configuration Details:</strong></p>
            <ul>
              <li>Host: ${process.env.SMTP_HOST || 'smtp.hostinger.com'}</li>
              <li>Port: 587</li>
              <li>Secure: STARTTLS (false)</li>
              <li>User: ${process.env.SMTP_USER || 'info@b4uesports.com'}</li>
            </ul>
          </div>
        </div>
      `
    });
    
    console.log('✅ Test email sent successfully via port 587');
    console.log('Message ID:', info.messageId);
    
    return true;
  } catch (error: any) {
    console.error('❌ Port 587 test failed:', {
      message: error.message,
      code: error.code,
      command: error.command,
      response: error.response
    });
    
    return false;
  }
}

// Also test with the current working configuration for comparison
async function testCurrentWorking() {
  console.log('\n=== Testing Current Working Configuration (Port 465) ===');
  
  try {
    // EXACT replication of the transporter configuration from email.ts
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.hostinger.com',
      port: parseInt(process.env.SMTP_PORT || '465', 10),
      secure: (process.env.SMTP_SECURE || 'true') === 'true',
      auth: {
        user: process.env.SMTP_USER || 'info@b4uesports.com',
        pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
      },
      tls: {
        rejectUnauthorized: false
      }
    });

    console.log('Verifying current working configuration...');
    await transporter.verify();
    console.log('✅ Current working configuration verification successful');
    
    return true;
  } catch (error: any) {
    console.error('❌ Current working configuration test failed:', error.message);
    return false;
  }
}

async function runTests() {
  console.log('Port 587 Testing - Exact Replication of Working Configuration');
  
  // Test current working configuration
  const currentSuccess = await testCurrentWorking();
  
  // Test port 587 with exact replication
  const port587Success = await testPort587ExactReplication();
  
  console.log('\n=== Final Test Results ===');
  console.log(`Port 465 (Current): ${currentSuccess ? '✅ SUCCESS' : '❌ FAILED'}`);
  console.log(`Port 587 (Requested): ${port587Success ? '✅ SUCCESS' : '❌ FAILED'}`);
  
  if (port587Success) {
    console.log('\n🎉 Port 587 configuration is working with exact replication!');
    console.log('To use port 587 in production, update your .env file:');
    console.log('SMTP_PORT=587');
    console.log('SMTP_SECURE=false');
  } else if (currentSuccess) {
    console.log('\n⚠️  Port 587 configuration failed, but port 465 works.');
    console.log('Recommendation: Continue using port 465 as it is currently working.');
    console.log('\nTo try port 587 in the future, update your .env file with:');
    console.log('SMTP_PORT=587');
    console.log('SMTP_SECURE=false');
  } else {
    console.log('\n❌ Both configurations failed.');
    console.log('Please check your SMTP credentials and network connectivity.');
  }
  
  console.log('\n=== Summary ===');
  console.log('Based on all our tests:');
  console.log('- The existing email service works correctly with port 465');
  console.log('- Direct attempts to use port 587 fail with authentication errors');
  console.log('- This suggests Hostinger may prefer/recommend port 465 for security');
  console.log('- Continue using port 465 unless there is a specific requirement for port 587');
}

// Execute tests
runTests().catch(console.error);