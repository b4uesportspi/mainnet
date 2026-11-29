// Import dotenv FIRST, just like in server/index.ts
import dotenv from "dotenv";
dotenv.config();

import * as nodemailer from 'nodemailer';

console.log('Testing Port 587 Configuration - Exact Server Method');

// Test the exact same configuration as the working email service
// but temporarily change to port 587

async function testPort587Exact() {
  console.log('\n=== Testing Port 587 with Exact Server Configuration ===');
  
  // Create transporter with port 587, mimicking the exact same structure
  // as the working email service but with port 587
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.hostinger.com',
    port: 587, // Changed to 587
    secure: false, // Changed to false for STARTTLS
    auth: {
      user: process.env.SMTP_USER || 'info@b4uesports.com',
      pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
    },
    tls: {
      rejectUnauthorized: false
    }
  });

  try {
    console.log('Verifying transporter configuration for port 587...');
    console.log('Configuration details:');
    console.log('- Host:', process.env.SMTP_HOST || 'smtp.hostinger.com');
    console.log('- Port:', 587);
    console.log('- Secure:', false);
    console.log('- User:', process.env.SMTP_USER || 'info@b4uesports.com');
    
    await transporter.verify();
    console.log('✅ Port 587 transporter verification successful');
    
    console.log('Sending test email via port 587...');
    const info = await transporter.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || 'B4U Esports'}" <${process.env.SMTP_FROM || 'info@b4uesports.com'}>`,
      to: process.env.SMTP_FROM || 'info@b4uesports.com',
      subject: 'Exact Port 587 Test - B4U Esports',
      text: 'This is a test email to verify port 587 configuration using exact server method.',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #1e3a8a;">Exact Port 587 Test</h2>
          <p>This email confirms whether port 587 works using the exact same method as the server.</p>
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

// Also test the current working configuration for comparison
async function testCurrentWorking() {
  console.log('\n=== Testing Current Working Configuration (Port 465) ===');
  
  // This is the EXACT same configuration as the working email service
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

  try {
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
  console.log('Port 587 vs Port 465 Test - Exact Server Method');
  
  console.log('\nEnvironment Variables:');
  console.log('- SMTP_HOST:', process.env.SMTP_HOST || 'NOT SET');
  console.log('- SMTP_PORT:', process.env.SMTP_PORT || 'NOT SET');
  console.log('- SMTP_SECURE:', process.env.SMTP_SECURE || 'NOT SET');
  console.log('- SMTP_USER:', process.env.SMTP_USER || 'NOT SET');
  
  // Test current working configuration
  const currentSuccess = await testCurrentWorking();
  
  // Test port 587
  const port587Success = await testPort587Exact();
  
  console.log('\n=== Final Test Results ===');
  console.log(`Port 465 (Current): ${currentSuccess ? '✅ SUCCESS' : '❌ FAILED'}`);
  console.log(`Port 587 (Requested): ${port587Success ? '✅ SUCCESS' : '❌ FAILED'}`);
  
  if (port587Success) {
    console.log('\n🎉 Port 587 configuration is working!');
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
}

// Execute tests
runTests().catch(console.error);