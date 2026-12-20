async function triggerMarketingEmails() {
  const secretKey = '6a6466bc9723dd50d99451b641cb806eea80a9e254113d3faf672d2ab9f011ab';
  const url = `https://b4uesports.com/api/monthly-marketing?key=${secretKey}`;

  try {
    console.log('🚀 Triggering monthly marketing emails...');

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    });

    const result = await response.json();

    if (response.ok) {
      console.log('✅ Marketing emails triggered successfully!');
      console.log('📊 Results:', result);
    } else {
      console.log('❌ Failed to trigger marketing emails:', result);
    }

  } catch (error) {
    console.error('❌ Error triggering marketing emails:', error);
  }
}

triggerMarketingEmails();