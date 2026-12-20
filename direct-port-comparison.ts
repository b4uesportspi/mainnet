import dotenv from 'dotenv';
import * as nodemailer from 'nodemailer';

// Load environment variables
dotenv.config();

console.log('Testing SMTP Configuration Directly with Port 587');

// Create transporter with port 587 configuration directly
// This mimics what would happen if we changed the .env file
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.hostinger.com',
  port: 587,
  secure: false, // STARTTLS for port 587
  auth: {
    user: process.env.SMTP_USER || 'info@b4uesports.com',
    pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
  },
  tls: {
    rejectUnauthorized: false
  }
});

async function testPort587Direct() {
  try {
    console.log('Verifying transporter configuration for port 587...');
    
    // Verify transporter
    await transporter.verify();
    console.log('✅ Port 587 transporter verification successful');
    
    console.log('Sending test email via port 587...');
    const info = await transporter.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || 'B4U Esports'}" <${process.env.SMTP_FROM || 'info@b4uesports.com'}>`,
      to: process.env.SMTP_FROM || 'info@b4uesports.com',
      subject: 'Direct Port 587 Test - B4U Esports',
      text: 'This is a direct test of port 587 configuration.',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #1e3a8a;">Direct Port 587 Test</h2>
          <p>This email confirms whether the SMTP configuration with port 587 works directly.</p>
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

// Also test port 465 for comparison
async function testPort465Direct() {
  try {
    console.log('\nVerifying transporter configuration for port 465...');
    
    const transporter465 = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.hostinger.com',
      port: 465,
      secure: true, // SSL for port 465
      auth: {
        user: process.env.SMTP_USER || 'info@b4uesports.com',
        pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
      },
      tls: {
        rejectUnauthorized: false
      }
    });
    
    // Verify transporter
    await transporter465.verify();
    console.log('✅ Port 465 transporter verification successful');
    
    console.log('Sending test email via port 465...');
    const info = await transporter465.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || 'B4U Esports'}" <${process.env.SMTP_FROM || 'info@b4uesports.com'}>`,
      to: process.env.SMTP_FROM || 'info@b4uesports.com',
      subject: 'Direct Port 465 Test - B4U Esports',
      text: 'This is a direct test of port 465 configuration.',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #1e3a8a;">Direct Port 465 Test</h2>
          <p>This email confirms whether the SMTP configuration with port 465 works directly.</p>
          <div style="background-color: #f0f8ff; padding: 15px; border-left: 4px solid #1e3a8a; margin: 20px 0;">
            <p><strong>Configuration Details:</strong></p>
            <ul>
              <li>Host: ${process.env.SMTP_HOST || 'smtp.hostinger.com'}</li>
              <li>Port: 465</li>
              <li>Secure: SSL/TLS (true)</li>
              <li>User: ${process.env.SMTP_USER || 'info@b4uesports.com'}</li>
            </ul>
          </div>
        </div>
      `
    });
    
    console.log('✅ Test email sent successfully via port 465');
    console.log('Message ID:', info.messageId);
    
    return true;
  } catch (error: any) {
    console.error('❌ Port 465 test failed:', {
      message: error.message,
      code: error.code,
      command: error.command,
      response: error.response
    });
    
    return false;
  }
}

// Run both tests
async function runTests() {
  console.log('=== Direct SMTP Port Comparison Test ===\n');
  
  console.log('Current .env Configuration:');
  console.log('- SMTP_HOST:', process.env.SMTP_HOST || 'smtp.hostinger.com');
  console.log('- SMTP_PORT:', process.env.SMTP_PORT || '465');
  console.log('- SMTP_SECURE:', process.env.SMTP_SECURE || 'true');
  console.log('- SMTP_USER:', process.env.SMTP_USER || 'info@b4uesports.com');
  
  console.log('\n--- Testing Port 465 (Current Configuration) ---');
  const port465Success = await testPort465Direct();
  
  console.log('\n--- Testing Port 587 (Requested Configuration) ---');
  const port587Success = await testPort587Direct();
  
  console.log('\n=== Test Results Summary ===');
  console.log(`Port 465: ${port465Success ? '✅ SUCCESS' : '❌ FAILED'}`);
  console.log(`Port 587: ${port587Success ? '✅ SUCCESS' : '❌ FAILED'}`);
  
  if (port587Success) {
    console.log('\n🎉 Port 587 configuration is working!');
    console.log('To use port 587 in production, update your .env file:');
    console.log('SMTP_PORT=587');
    console.log('SMTP_SECURE=false');
  } else if (port465Success) {
    console.log('\n⚠️  Port 587 configuration failed, but port 465 works.');
    console.log('Recommendation: Continue using port 465 (current working configuration).');
  } else {
    console.log('\n❌ Both port configurations failed.');
    console.log('Please check your SMTP credentials and network connectivity.');
  }
}

// Execute tests
runTests().catch(console.error);