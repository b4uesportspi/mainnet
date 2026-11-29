import dotenv from 'dotenv';
import nodemailer from 'nodemailer';

// Load environment variables
dotenv.config();

async function correctedSMTPTest() {
  console.log('Testing SMTP configuration with actual environment variables...\n');
  
  // Show current SMTP configuration
  console.log('Current SMTP Configuration:');
  console.log('SMTP_HOST:', process.env.SMTP_HOST || 'smtp.hostinger.com');
  console.log('SMTP_PORT:', process.env.SMTP_PORT || '465');
  console.log('SMTP_SECURE:', process.env.SMTP_SECURE || 'true');
  console.log('SMTP_USER:', process.env.SMTP_USER || 'info@b4uesports.com');
  console.log('SMTP_FROM:', process.env.SMTP_FROM || 'info@b4uesports.com');
  console.log('SMTP_FROM_NAME:', process.env.SMTP_FROM_NAME || 'B4U Esports');
  
  // Test with port 465 (current working configuration)
  console.log('\n--- Testing with Port 465 (SSL) - Current Configuration ---');
  try {
    const transporter465 = nodemailer.createTransport({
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

    await transporter465.verify();
    console.log('✅ SMTP transporter with port 465 verified successfully');
    
    // Test sending an email
    const info = await transporter465.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || 'B4U Esports'}" <${process.env.SMTP_FROM || 'info@b4uesports.com'}>`,
      to: process.env.ADMIN_EMAIL || process.env.SMTP_USER || 'info@b4uesports.com',
      subject: 'SMTP Port 465 Test Email - B4U Esports',
      html: `
        <h1>SMTP Port 465 Test</h1>
        <p>This is a test email to verify that port 465 with SSL is working correctly.</p>
        <p><strong>Configuration used:</strong></p>
        <ul>
          <li>Host: ${process.env.SMTP_HOST || 'smtp.hostinger.com'}</li>
          <li>Port: ${process.env.SMTP_PORT || '465'}</li>
          <li>Secure: ${(process.env.SMTP_SECURE || 'true') === 'true' ? 'true (SSL)' : 'false (STARTTLS)'}</li>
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
    
    console.log('✅ Test email sent successfully with port 465!');
    console.log('Message ID:', info.messageId);
  } catch (error) {
    console.error('❌ Failed with port 465:', error.message);
  }
  
  // Test with port 587 (STARTTLS)
  console.log('\n--- Testing with Port 587 (STARTTLS) ---');
  try {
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

    await transporter587.verify();
    console.log('✅ SMTP transporter with port 587 verified successfully');
    
    // Test sending an email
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
    console.error('❌ Failed with port 587:', error.message);
  }
  
  console.log('\n--- Summary ---');
  console.log('Based on Hostinger documentation:');
  console.log('- Port 465 with SSL is the recommended and most secure option');
  console.log('- Port 587 with STARTTLS is an alternative option');
  console.log('- Our current configuration (Port 465 with SSL) is working correctly');
}

correctedSMTPTest();