import { useState } from 'react';
import { useLocation } from 'wouter';
import Navigation from '@/components/navigation';
import Footer from '@/components/footer';
import AnimatedPage from '@/components/animated-page';
import ParticleBackground from '@/components/particle-background';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

export default function PrivacyPolicy() {
  const [, setLocation] = useLocation();
  const [isMinimized, setIsMinimized] = useState(false);

  const handleMinimize = () => {
    setIsMinimized(!isMinimized);
  };

  const handleClose = () => {
    setLocation('#/');
  };

  return (
    <AnimatedPage className="min-h-screen bg-background text-foreground">
      <ParticleBackground />
      <Navigation  />
      
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <div className={`flex justify-between items-center mb-8 ${isMinimized ? 'mb-4' : ''}`}>
          <div className={`text-center ${isMinimized ? 'hidden' : ''}`}>
            <h1 className="text-4xl font-bold mb-4 highlighted-title">Privacy Policy</h1>
            <p className="text-muted-foreground">Last updated: October 2026</p>
          </div>
          
          {/* Minimize/Close Controls */}
          <div className="flex space-x-2">
            <button 
              onClick={handleMinimize}
              className="p-2 rounded-full hover:bg-muted transition-colors"
              aria-label={isMinimized ? "Maximize" : "Minimize"}
            >
              {isMinimized ? (
                <i className="fas fa-expand"></i>
              ) : (
                <i className="fas fa-compress"></i>
              )}
            </button>
            <button 
              onClick={handleClose}
              className="p-2 rounded-full hover:bg-muted transition-colors"
              aria-label="Close"
            >
              <i className="fas fa-times"></i>
            </button>
          </div>
        </div>

        <Card className="border-border bg-card/50 backdrop-blur-sm">
          <CardHeader>
            <CardTitle className="text-2xl font-bold text-center mb-6">Privacy Policy for B4U Esports</CardTitle>
          </CardHeader>
          <CardContent className="prose prose-invert max-w-none">
            <p className="text-muted-foreground mb-6">
              At B4U Esports, we are committed to protecting your privacy and ensuring the security of your personal information. This Privacy Policy explains how we collect, use, and safeguard your data when you use our services.
            </p>

            <h2 className="text-xl font-bold mt-8 mb-4">1. Information We Collect</h2>
            <p className="text-muted-foreground mb-4">
              We collect information that you provide directly to us through the Pi Browser and our services, including:
            </p>
            <ul className="list-disc pl-6 text-muted-foreground mb-6 space-y-2">
              <li>Pi Network Account Data: Pi username, Pi UID, and public Pi wallet address (via authorized Pi SDK scopes)</li>
              <li>Optional profile details (subscriber contact information for order delivery)</li>
              <li>Transaction details (in-game account IDs like PUBG UID/IGN, purchase history, order status)</li>
              <li>When you connect YouTube: Google account email and identifier, plus an encrypted OAuth refresh token needed to keep your authorized YouTube connection active</li>
              <li>Communication data (support messages, feedback)</li>
              <li>Device and usage information (browser type, access timestamps for fraud prevention)</li>
              <li>Optional approximate location, only when you choose to share it on the signed-in live player map. Your device rounds coordinates to about 100 m before transmission; the nameless marker is visible to signed-in players, and device-reported accuracy can vary. Inactive positions stop appearing after 45 seconds and are cleaned during a map refresh.</li>
            </ul>

            <h2 className="text-xl font-bold mt-8 mb-4">2. How We Use Your Information</h2>
            <p className="text-muted-foreground mb-4">
              We use the collected information to:
            </p>
            <ul className="list-disc pl-6 text-muted-foreground mb-6 space-y-2">
              <li>Process your transactions and deliver gaming currency / tournament access</li>
              <li>Send transaction confirmations and automated order updates</li>
              <li>Provide customer support and respond to inquiries</li>
              <li>Improve our services and user experience</li>
              <li>Prevent duplicate charges, fraud, and ensure platform security</li>
              <li>When you connect YouTube, gate YouTube promotion embeds and submit a subscription only after you explicitly select the YouTube subscribe action</li>
              <li>Show anonymous approximate player locations on the live map only while location sharing is enabled; sharing is off by default and you can stop it at any time</li>
              <li>Comply with legal obligations</li>
            </ul>

            <h2 className="text-xl font-bold mt-8 mb-4">3. YouTube Account Data</h2>
            <p className="text-muted-foreground mb-4">
              YouTube connection is optional. B4U sends you to Google's official OAuth consent page and never asks for or stores your Google password. If you grant YouTube access, B4U stores your verified Google account email and an encrypted refresh token on its server. The token is used only to maintain the connection and make the YouTube API subscription request you explicitly initiate. We do not sell this data or use it for advertising or unrelated profiling.
            </p>
            <p className="text-muted-foreground mb-6">
              You can disconnect from YouTube in Advertisement settings. B4U then requests token revocation and deletes its stored token. You may also revoke B4U access in your Google account settings. Disconnecting does not remove a subscription already made on YouTube. Account deletion removes the associated B4U connection data.
            </p>

            <h2 className="text-xl font-bold mt-8 mb-4">4. Data Security & Passphrase Guarantee</h2>
            <p className="text-muted-foreground mb-4">
              We implement industry-standard security measures to protect your data, including encryption in transit and at rest, secure server infrastructure, and regular security audits. All transactions are processed through Pi Network's secure native payment system.
            </p>
            <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg p-4 mb-6">
              <p className="text-amber-300 font-semibold mb-1">
                <i className="fas fa-shield-alt mr-2 text-amber-400"></i>
                Important Pi Passphrase Security Guarantee
              </p>
              <p className="text-xs text-amber-200/90 leading-relaxed">
                B4U Esports and its administrators will <strong>NEVER</strong> ask for, record, collect, or store your 24-word Pi Wallet Passphrase or private key. Payment authentication and signing are handled exclusively within the official Pi Browser secure environment. Never share your passphrase with any app or third party.
              </p>
            </div>

            <h2 className="text-xl font-bold mt-8 mb-4">5. Data Sharing</h2>
            <p className="text-muted-foreground mb-6">
              We do not sell or rent your personal information to third parties. We may share data strictly with:
            </p>
            <ul className="list-disc pl-6 text-muted-foreground mb-6 space-y-2">
              <li>Official game distributors/publishers solely to fulfill your in-game currency deliveries</li>
              <li>Google, when you connect YouTube, to authenticate your account and perform the YouTube API action you explicitly request</li>
              <li>OpenFreeMap and Mapterhorn provide map and terrain tiles when you open the detailed player map. Tile requests reveal the map area being viewed; centering on a player marker can reveal its approximate area, but not the marker's exact coordinates or account identity. OpenFreeMap says it generally omits IP addresses from access logs but may log them temporarily for security incidents; Cloudflare may also process requests. Mapterhorn says it stores request metadata including IP address and tile path for up to 30 days. Player coordinates are rendered in your browser and are not sent as tile request parameters. See the <a href="https://openfreemap.org/privacy/" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">OpenFreeMap</a> and <a href="https://mapterhorn.com/privacy-policy/" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Mapterhorn privacy policies</a>.</li>
              <li>Service providers who assist in operating our secure infrastructure</li>
              <li>Legal authorities when required by law</li>
            </ul>

            <h2 className="text-xl font-bold mt-8 mb-4">6. Your Rights & Data Deletion Requests</h2>
            <p className="text-muted-foreground mb-4">
              You have the right to access, rectify, export, or permanently delete your personal information (Right to be Forgotten):
            </p>
            <ul className="list-disc pl-6 text-muted-foreground mb-6 space-y-2">
              <li><strong>Data Deletion Request:</strong> You may request complete erasure of your account and transaction metadata by sending an email with your Pi username to <a href="mailto:info@b4uesports.com" className="text-primary hover:underline">info@b4uesports.com</a> with the subject line <em>"Data Deletion Request"</em>. Requests are processed within 30 days.</li>
              <li><strong>Profile Updates:</strong> You can edit or remove saved game account IDs directly in your profile drawer anytime.</li>
              <li><strong>YouTube Disconnect:</strong> Disconnect your YouTube account from the Advertisement section or revoke B4U access through your Google account settings.</li>
              <li><strong>Live Map:</strong> Location sharing is off by default. When enabled, coordinates are rounded to about 100 m on your device before they are sent and shown anonymously to signed-in players. Choose “Stop sharing” on the dashboard to remove your active map position immediately; inactive positions stop appearing after 45 seconds and are cleaned during a map refresh.</li>
            </ul>

            <h2 className="text-xl font-bold mt-8 mb-4">7. Contact Us</h2>
            <p className="text-muted-foreground mb-6">
              If you have questions about this Privacy Policy or concerns about your privacy, please contact us at:
            </p>
            <div className="bg-muted/50 p-4 rounded-lg mb-6">
              <p className="text-muted-foreground">
                <i className="fas fa-envelope mr-2"></i>
                Email: <a href="mailto:info@b4uesports.com" className="text-primary hover:underline">info@b4uesports.com</a>
              </p>
            </div>

            <div className="text-center mt-8 pt-6 border-t border-border">
              <p className="text-muted-foreground">
                This Privacy Policy was last updated on October 2026. We may update this policy from time to time to reflect changes in our practices or legal requirements.
              </p>
            </div>
          </CardContent>
        </Card>
      </div>

      <Footer />
    </AnimatedPage>
  );
}
