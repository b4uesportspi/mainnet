import * as dotenv from 'dotenv';
import * as nodemailer from 'nodemailer';

// Load environment variables
dotenv.config();

console.log('Testing SMTP Configuration with Port 587');

// Override environment variables for port 587 testing
process.env.SMTP_PORT = '587';
process.env.SMTP_SECURE = 'false';

// Create transporter with port 587 configuration (STARTTLS)
const transporter587 = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.hostinger.com',
  port: parseInt(process.env.SMTP_PORT || '587', 10),
  secure: (process.env.SMTP_SECURE || 'false') === 'true', // false for STARTTLS on port 587
  auth: {
    user: process.env.SMTP_USER || 'info@b4uesports.com',
    pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
  },
  tls: {
    rejectUnauthorized: false
  }
});

// Test email options
const mailOptions = {
  from: `"${process.env.SMTP_FROM_NAME || 'B4U Esports'}" <${process.env.SMTP_FROM || 'info@b4uesports.com'}>`,
  to: process.env.SMTP_FROM || 'info@b4uesports.com', // Send to self for testing
  subject: 'SMTP Port 587 Test - B4U Esports',
  text: 'This is a test email to verify that port 587 is working correctly.',
  html: `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1e3a8a;">SMTP Port 587 Test</h2>
      <p>This email confirms that the SMTP configuration with port 587 is working correctly.</p>
      <div style="background-color: #f0f8ff; padding: 15px; border-left: 4px solid #1e3a8a; margin: 20px 0;">
        <p><strong>Configuration Details:</strong></p>
        <ul>
          <li>Host: ${process.env.SMTP_HOST || 'smtp.hostinger.com'}</li>
          <li>Port: ${process.env.SMTP_PORT || '587'}</li>
          <li>Secure: ${process.env.SMTP_SECURE === 'true' ? 'SSL/TLS' : 'STARTTLS'}</li>
          <li>User: ${process.env.SMTP_USER || 'info@b4uesports.com'}</li>
        </ul>
      </div>
      <p>If you received this email, the port 587 configuration is working.</p>
    </div>
  `
};

async function testPort587() {
  try {
    console.log('Verifying transporter configuration for port 587...');
    
    // Verify transporter
    await transporter587.verify();
    console.log('✅ Port 587 transporter verification successful');
    
    console.log('Sending test email via port 587...');
    const info = await transporter587.sendMail(mailOptions);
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

// Run the test
async function runTest() {
  console.log('=== SMTP Port 587 Test ===\n');
  
  console.log('Configuration for Port 587:');
  console.log('- Host:', process.env.SMTP_HOST || 'smtp.hostinger.com');
  console.log('- Port:', process.env.SMTP_PORT || '587');
  console.log('- Secure:', process.env.SMTP_SECURE === 'true' ? 'SSL/TLS' : 'STARTTLS');
  console.log('- User:', process.env.SMTP_USER || 'info@b4uesports.com');
  
  const port587Success = await testPort587();
  
  console.log('\n=== Test Results Summary ===');
  console.log(`Port 587: ${port587Success ? '✅ SUCCESS' : '❌ FAILED'}`);
  
  if (port587Success) {
    console.log('\n🎉 Port 587 configuration is working!');
    console.log('To use port 587 in production, update your .env file:');
    console.log('SMTP_PORT=587');
    console.log('SMTP_SECURE=false');
  } else {
    console.log('\n⚠️  Port 587 configuration failed.');
    console.log('Continuing with port 465 (current working configuration) is recommended.');
  }
}

// Execute test
runTest().catch(console.error);