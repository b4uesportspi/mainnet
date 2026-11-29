import dotenv from 'dotenv';
import nodemailer from 'nodemailer';

// Load environment variables
dotenv.config();

async function simpleSMTPTest() {
  console.log('Testing Hostinger SMTP with simplified configuration...');
  
  // Simple transporter configuration
  const transporter = nodemailer.createTransport({
    host: 'smtp.hostinger.com',
    port: 465,
    secure: true,
    auth: {
      user: 'info@b4uesports.com',
      pass: '/2*M_#gl7y5@32$(468)6rhjn'
    },
    tls: {
      rejectUnauthorized: false
    }
  });
  
  try {
    // Verify connection configuration
    await transporter.verify();
    console.log('✅ SMTP server connection verified successfully!');
    
    // Send test email
    const info = await transporter.sendMail({
      from: '"B4U Esports" <info@b4uesports.com>',
      to: 'info@b4uesports.com',
      subject: 'Simple SMTP Test - B4U Esports',
      text: 'This is a simple test email to verify your Hostinger SMTP configuration.',
      html: '<h1>Simple SMTP Test</h1><p>This is a simple test email to verify your Hostinger SMTP configuration.</p>'
    });
    
    console.log('✅ Test email sent successfully!');
    console.log('Message ID:', info.messageId);
  } catch (error) {
    console.error('❌ SMTP test failed:', error);
    
    // Let's also try with port 587 and secure: false
    console.log('\nTrying alternative configuration with port 587...');
    const altTransporter = nodemailer.createTransport({
      host: 'smtp.hostinger.com',
      port: 587,
      secure: false,
      auth: {
        user: 'info@b4uesports.com',
        pass: '/2*M_#gl7y5@32$(468)6rhjn'
      },
      tls: {
        rejectUnauthorized: false
      }
    });
    
    try {
      await altTransporter.verify();
      console.log('✅ Alternative SMTP configuration verified successfully!');
      
      const info = await altTransporter.sendMail({
        from: '"B4U Esports" <info@b4uesports.com>',
        to: 'info@b4uesports.com',
        subject: 'Alternative SMTP Test - B4U Esports',
        text: 'This is an alternative test email.',
        html: '<h1>Alternative SMTP Test</h1><p>This is an alternative test email.</p>'
      });
      
      console.log('✅ Alternative test email sent successfully!');
      console.log('Message ID:', info.messageId);
    } catch (altError) {
      console.error('❌ Alternative SMTP test also failed:', altError);
    }
  }
}

simpleSMTPTest();