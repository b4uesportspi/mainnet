import dotenv from 'dotenv';
import nodemailer from 'nodemailer';

// Load environment variables
dotenv.config();

async function comprehensiveSMTPTest() {
  console.log('Comprehensive SMTP Testing...\n');
  
  const configs = [
    {
      name: 'Port 465 with SSL (Current)',
      host: process.env.SMTP_HOST || 'smtp.hostinger.com',
      port: 465,
      secure: true,
      description: 'SSL encryption'
    },
    {
      name: 'Port 587 with STARTTLS',
      host: process.env.SMTP_HOST || 'smtp.hostinger.com',
      port: 587,
      secure: false,
      description: 'STARTTLS encryption'
    },
    {
      name: 'Port 587 with SSL',
      host: process.env.SMTP_HOST || 'smtp.hostinger.com',
      port: 587,
      secure: true,
      description: 'SSL encryption on port 587'
    },
    {
      name: 'Port 25 with STARTTLS',
      host: process.env.SMTP_HOST || 'smtp.hostinger.com',
      port: 25,
      secure: false,
      description: 'STARTTLS encryption on port 25'
    }
  ];

  for (const config of configs) {
    console.log(`\n--- Testing ${config.name} ---`);
    console.log(`Configuration: ${config.host}:${config.port} (${config.description})`);
    
    try {
      const transporter = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: {
          user: process.env.SMTP_USER || 'info@b4uesports.com',
          pass: process.env.SMTP_PASS || '/2*M_#gl7y5@32$(468)6rhjn'
        },
        tls: {
          rejectUnauthorized: false
        }
      });

      // Verify transporter configuration
      await transporter.verify();
      console.log(`✅ ${config.name} verified successfully`);
      
      // Test sending an email
      try {
        const info = await transporter.sendMail({
          from: `"${process.env.SMTP_FROM_NAME || 'B4U Esports'}" <${process.env.SMTP_FROM || 'info@b4uesports.com'}>`,
          to: process.env.ADMIN_EMAIL || process.env.SMTP_USER || 'info@b4uesports.com',
          subject: `SMTP Test: ${config.name} - B4U Esports`,
          html: `
            <h1>SMTP Configuration Test</h1>
            <p><strong>Configuration tested:</strong> ${config.name}</p>
            <p><strong>Host:</strong> ${config.host}</p>
            <p><strong>Port:</strong> ${config.port}</p>
            <p><strong>Secure:</strong> ${config.secure} (${config.description})</p>
            <p>If you received this email, this configuration is working!</p>
          `,
          headers: {
            'X-Mailer': 'Node.js/Nodemailer',
            'X-Priority': '3',
            'MIME-Version': '1.0',
            'Reply-To': process.env.SMTP_FROM || 'info@b4uesports.com'
          }
        });
        
        console.log(`✅ Email sent successfully with ${config.name}!`);
        console.log('Message ID:', info.messageId);
      } catch (sendError) {
        console.error(`❌ Failed to send email with ${config.name}:`, sendError.message);
      }
    } catch (error) {
      console.error(`❌ ${config.name} verification failed:`, error.message);
    }
  }
  
  console.log('\n--- Summary ---');
  console.log('Hostinger typically supports:');
  console.log('- Port 465 with SSL (recommended)');
  console.log('- Port 587 with STARTTLS (alternative)');
  console.log('- Port 25 with STARTTLS (less secure, may be blocked)');
}

comprehensiveSMTPTest();