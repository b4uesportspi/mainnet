import React, { Suspense } from "react";
import { Switch, Route, Router, useLocation } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PiNetworkProvider, usePiNetwork } from "./hooks/use-pi-network";
import { SoundProvider } from "@/context/SoundContext";
import { LanguageProvider } from "@/context/LanguageContext";
import LanguageBanner from "@/components/language-banner";
import Landing from "@/pages/landing";
import Dashboard from "@/pages/dashboard";
import Giveaway from "@/pages/giveaway";
import AdminPanel from "@/pages/admin";
import Feedback from "@/pages/feedback";
import PrivacyPolicy from "@/pages/privacy-policy";
import TermsOfService from "@/pages/terms-of-service";
import RefundPolicy from "@/pages/refund-policy";
import DataProtection from "@/pages/data-protection";
import UserAgreement from "@/pages/user-agreement";
import AboutUs from "@/pages/about-us";
import OurHistory from "@/pages/our-history";
import NotFound from "@/pages/not-found";
import DebugPage from "@/pages/debug";
import FAQs from "@/pages/faqs";
import Whitepaper from "@/pages/whitepaper";
import TokenWallet from "@/pages/token-wallet";
import RewardCenter from "@/pages/reward-center";
import RewardsRedemption from "@/pages/rewards-redemption";
import TreasuryStatus from "@/pages/treasury-status";
import TournamentRegistration from "@/pages/tournament-registration";
import Subscriptions from "@/pages/subscriptions";
import { AnimatePresence } from "framer-motion";
import { ADMIN_PANEL_PATH } from "@/lib/admin-route";

// Clear any cached profile queries on app startup
try {
  queryClient.invalidateQueries({ queryKey: ['/api/profile'] });
  queryClient.removeQueries({ queryKey: ['/api/profile'] });
} catch (error) {
  // Ignore errors during cleanup
}

// Auto-redirect direct browser paths to hash location (e.g. /admin -> /#/admin)
if (typeof window !== 'undefined' && window.location.pathname.replace(/\/+$/, '') === '/admin' && !window.location.hash) {
  window.location.replace('/#/admin');
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean; error: Error | null }> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error("ErrorBoundary caught an error:", error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-slate-950 text-white flex flex-col items-center justify-center p-6 text-center">
          <div className="w-16 h-16 rounded-full bg-red-500/20 border border-red-500/40 flex items-center justify-center mb-4">
            <span className="text-2xl">⚠️</span>
          </div>
          <h2 className="text-xl font-bold mb-2">Something went wrong</h2>
          <p className="text-sm text-slate-400 max-w-md mb-6">
            {this.state.error?.message || "An unexpected error occurred while loading this view."}
          </p>
          <div className="flex gap-3">
            <button
              onClick={() => {
                this.setState({ hasError: false, error: null });
                window.location.hash = '#/dashboard';
              }}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white rounded-lg text-sm font-semibold"
            >
              Back to Dashboard
            </button>
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white rounded-lg text-sm font-semibold"
            >
              Reload Page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function AppRouter() {
  // Get current location to trigger animations on route change
  const [location] = useLocation();
  const { user } = usePiNetwork();
  
  return (
    <AnimatePresence mode="wait">
      <Switch key={location} location={location}>
        <Route path="/" component={Landing} />
        <Route path="/debug" component={DebugPage} />
        <Route path="/dashboard" component={Dashboard} />
        <Route path="/giveaway" component={Giveaway} />
        <Route path="/feedback" component={Feedback} />
        <Route path="/review" component={Feedback} />
        <Route path="/admin" component={AdminPanel} />
        <Route path="/admin/" component={AdminPanel} />
        <Route path={ADMIN_PANEL_PATH} component={AdminPanel} />
        <Route path="/privacy-policy" component={PrivacyPolicy} />
        <Route path="/terms-of-service" component={TermsOfService} />
        <Route path="/refund-policy" component={RefundPolicy} />
        <Route path="/data-protection" component={DataProtection} />
        <Route path="/user-agreement" component={UserAgreement} />
        <Route path="/about-us" component={AboutUs} />
        <Route path="/our-history" component={OurHistory} />
        <Route path="/faqs" component={FAQs} />
        <Route path="/whitepaper" component={Whitepaper} />
        <Route path="/subscriptions" component={Subscriptions} />
        <Route path="/token-wallet" component={TokenWallet} />
        <Route path="/reward-center" component={RewardCenter} />
        <Route path="/redeem" component={RewardsRedemption} />
        <Route path="/treasury" component={TreasuryStatus} />
        <Route path="/tournament/:tournamentId" component={TournamentRegistration} />
        <Route component={NotFound} />
      </Switch>
    </AnimatePresence>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <SoundProvider>
          <LanguageProvider>
            <PiNetworkProvider>
              <div className="dark min-h-screen bg-background text-foreground">
                <Toaster />
                <LanguageBanner />
                <Router hook={useHashLocation}>
                  <ErrorBoundary>
                    <AppRouter />
                  </ErrorBoundary>
                </Router>
              </div>
            </PiNetworkProvider>
          </LanguageProvider>
        </SoundProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
