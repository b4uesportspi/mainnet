import { motion } from 'framer-motion';
import { Home, ShoppingCart, ShieldCheck, Trophy, Wallet, User, Megaphone, LockKeyhole } from 'lucide-react';
import { useLanguage } from '@/context/LanguageContext';

interface BottomNavProps {
  onProfileClick: () => void;
  onAdminClick?: () => void;
  isAdmin?: boolean;
  activeSection?: string;
  onSectionClick?: (section: string) => void;
  hasPiNetworkPurchase?: boolean;
  isProfileVerified?: boolean;
}

export default function BottomNav({ onProfileClick, onAdminClick, isAdmin = false, activeSection, onSectionClick, hasPiNetworkPurchase = false, isProfileVerified = false }: BottomNavProps) {
  const { t } = useLanguage();

  const handleNavClick = (section: string) => {
    if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(50);
    if (onSectionClick) onSectionClick(section);
  };

  return (
    <motion.div
      initial={{ y: 100 }}
      animate={{ y: 0 }}
      className="fixed bottom-0 left-0 right-0 z-50 md:hidden bg-slate-950/70 backdrop-blur-xl border-t border-white/5 shadow-[0_-8px_30px_rgba(0,0,0,0.3)]"
      data-testid="bottom-nav"
    >
      <div className="flex items-center justify-between gap-0.5 px-1 py-2 safe-area-bottom sm:gap-1 sm:px-2">
        {isAdmin && (
          <button
            onClick={() => { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(50); onAdminClick?.(); }}
            className="absolute right-4 -top-14 flex items-center gap-2 rounded-full border border-red-400/40 bg-red-600 px-3 py-2 text-xs font-bold text-white shadow-lg shadow-red-500/30"
            aria-label="Open admin dashboard"
            data-testid="mobile-admin-access"
          >
            <ShieldCheck className="w-4 h-4" />
            Admin
          </button>
        )}

        <button
          onClick={() => handleNavClick('home')}
          className={`flex min-w-0 flex-1 flex-col items-center rounded-xl p-1.5 transition-all duration-300 ${activeSection === 'home' || !activeSection ? 'text-cyan-400' : 'text-muted-foreground hover:text-cyan-200'}`}
        >
          <div className={`flex items-center justify-center w-9 h-9 rounded-full ${activeSection === 'home' || !activeSection ? 'bg-blue-500/20' : 'bg-transparent'}`}>
            <Home className="w-5 h-5" />
          </div>
          <span className="text-[10px] font-semibold mt-1">{t('home')}</span>
        </button>

        <button
          onClick={() => handleNavClick('shop')}
          className={`flex min-w-0 flex-1 flex-col items-center rounded-xl p-1.5 transition-all duration-300 ${activeSection === 'shop' ? 'text-purple-400' : 'text-muted-foreground hover:text-purple-200'}`}
        >
          <div className={`flex items-center justify-center w-9 h-9 rounded-full ${activeSection === 'shop' ? 'bg-purple-500/20' : 'bg-transparent'}`}>
            <ShoppingCart className="w-5 h-5" />
          </div>
          <span className="text-[10px] font-semibold mt-1">{t('shop')}</span>
        </button>

        <div className="relative -top-3 flex flex-1 justify-center">
          <button
            onClick={() => handleNavClick('tournaments')}
            className="flex flex-col items-center justify-center w-12 h-12 rounded-full bg-gradient-to-r from-blue-500 to-purple-600 text-white shadow-lg shadow-purple-500/30 transform hover:scale-105 transition-all duration-300 border-[3px] border-slate-950"
            data-testid="bottom-nav-tournaments"
            aria-label="Tournaments"
          >
            <Trophy className="w-5 h-5" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => handleNavClick('advertisement')}
          aria-current={activeSection === 'advertisement' ? 'page' : undefined}
          aria-label={isProfileVerified ? 'Open advertisements' : 'Advertisements locked; complete your profile to unlock'}
          title={isProfileVerified ? 'Advertisements' : 'Complete your profile to unlock advertising'}
          data-testid="bottom-nav-advertisement"
          className={`group relative flex min-w-0 flex-1 flex-col items-center rounded-2xl px-1 py-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300/70 ${
            activeSection === 'advertisement'
              ? 'text-amber-200'
              : isProfileVerified
                ? 'text-muted-foreground hover:text-amber-100'
                : 'text-slate-500 hover:text-slate-300'
          }`}
        >
          <div className={`relative flex h-9 w-10 items-center justify-center rounded-xl transition-colors ${
            activeSection === 'advertisement' ? 'bg-amber-400/15' : 'group-hover:bg-white/5'
          }`}>
            <Megaphone className="h-5 w-5" strokeWidth={activeSection === 'advertisement' ? 2.4 : 1.8} />
            {!isProfileVerified && (
              <span className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full border border-slate-950 bg-slate-700 text-slate-200">
                <LockKeyhole className="h-2.5 w-2.5" />
              </span>
            )}
          </div>
          <span className="mt-1 truncate text-[9px] font-semibold sm:text-[10px]">Advertise</span>
          {activeSection === 'advertisement' && <span className="absolute -bottom-1 h-0.5 w-5 rounded-full bg-amber-300" />}
        </button>

        {hasPiNetworkPurchase && (
          <button
            onClick={() => handleNavClick('wallet')}
            aria-current={activeSection === 'wallet' ? 'page' : undefined}
            className={`group relative flex min-w-0 flex-1 flex-col items-center rounded-2xl px-1 py-1.5 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/70 ${activeSection === 'wallet' ? 'text-emerald-200' : 'text-muted-foreground hover:text-emerald-100'}`}
          >
            <div className={`flex h-9 w-10 items-center justify-center rounded-xl transition-colors ${activeSection === 'wallet' ? 'bg-emerald-400/15 text-emerald-200' : 'text-current group-hover:bg-white/5'}`}>
              <Wallet className="h-5 w-5" strokeWidth={activeSection === 'wallet' ? 2.4 : 1.8} />
            </div>
            <span className={`mt-1 text-[10px] font-semibold ${activeSection === 'wallet' ? 'text-emerald-100' : ''}`}>{t('wallet')}</span>
            {activeSection === 'wallet' && <span className="absolute -bottom-1 h-0.5 w-5 rounded-full bg-emerald-300" />}
          </button>
        )}

        <button
          onClick={() => { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(50); onProfileClick(); }}
          className="flex min-w-0 flex-1 flex-col items-center rounded-xl p-1.5 transition-all duration-300 text-muted-foreground hover:text-blue-400"
        >
          <div className="flex items-center justify-center w-9 h-9 rounded-full bg-transparent">
            <User className="w-5 h-5" />
          </div>
          <span className="text-[10px] font-semibold mt-1">{t('profile')}</span>
        </button>
      </div>
    </motion.div>
  );
}
