import dotenv from 'dotenv';
import nodemailer from 'nodemailer';

// Load environment variables
dotenv.config();

async function testSMTPPort587() {
  console.log('Testing SMTP configuration with port 587 (STARTTLS)...\n');
  
  // Show current SMTP configuration
  console.log('Current SMTP Configuration:');
  console.log('SMTP_HOST:', process.env.SMTP_HOST || 'smtp.hostinger.com');
  console.log('SMTP_PORT:', process.env.SMTP_PORT || '465');
  console.log('SMTP_USER:', process.env.SMTP_USER || 'info@b4uesports.com');
  console.log('SMTP_FROM:', process.env.SMTP_FROM || 'info@b4uesports.com');
  console.log('SMTP_FROM_NAME:', process.env.SMTP_FROM_NAME || 'B4U Esports');
  
  // Create transporter with port 587 and STARTTLS
  console.log('\n--- Testing with Port 587 (STARTTLS) ---');
  const transporter587 = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.hostinger.com',
    port: 587,
    secure: false, // STARTTLS
    auth: {
      user: process.env.SMTP_USER || 'info@b4uesports.com',
      pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
    },
    tls: {
      rejectUnauthorized: false
    }
  });

  // Verify transporter configuration
  try {
    await transporter587.verify();
    console.log('✅ SMTP transporter with port 587 verified successfully');
  } catch (error) {
    console.error('❌ SMTP transporter verification failed with port 587:', error);
    return;
  }

  // Test sending an email
  try {
    const info = await transporter587.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || 'B4U Esports'}" <${process.env.SMTP_FROM || 'info@b4uesports.com'}>`,
      to: process.env.ADMIN_EMAIL || process.env.SMTP_USER || 'info@b4uesports.com',
      subject: 'SMTP Port 587 Test Email - B4U Esports',
      html: `
        <h1>SMTP Port 587 Test</h1>
        <p>This is a test email to verify that port 587 with STARTTLS is working correctly.</p>
        <p><strong>Configuration used:</strong></p>
        <ul>
          <li>Host: ${process.env.SMTP_HOST || 'smtp.hostinger.com'}</li>
          <li>Port: 587</li>
          <li>Secure: false (STARTTLS)</li>
        </ul>
        <p>If you received this email, the configuration is working!</p>
      `,
      headers: {
        'X-Mailer': 'Node.js/Nodemailer',
        'X-Priority': '3',
        'MIME-Version': '1.0',
        'Reply-To': process.env.SMTP_FROM || 'info@b4uesports.com'
      }
    });
    
    console.log('✅ Test email sent successfully with port 587!');
    console.log('Message ID:', info.messageId);
  } catch (error) {
    console.error('❌ Failed to send test email with port 587:', error);
  }
  
  console.log('\n--- Comparison with Port 465 (SSL) ---');
  // Create transporter with port 465 and SSL for comparison
  const transporter465 = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.hostinger.com',
    port: 465,
    secure: true, // SSL
    auth: {
      user: process.env.SMTP_USER || 'info@b4uesports.com',
      pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
    },
    tls: {
      rejectUnauthorized: false
    }
  });

  // Verify transporter configuration
  try {
    await transporter465.verify();
    console.log('✅ SMTP transporter with port 465 verified successfully');
  } catch (error) {
    console.error('❌ SMTP transporter verification failed with port 465:', error);
  }
}

testSMTPPort587();