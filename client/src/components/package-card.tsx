import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { motion } from 'framer-motion';
import { useLanguage } from '@/context/LanguageContext';
import { GAME_LOGOS } from '@/lib/constants';
import type { Package } from '@/types/pi-network';

function getPackageFallbackImage(gameName: string = '', packageName: string = ''): string {
  const g = gameName?.trim().toUpperCase().replace(/\s+/g, '_').replace(/[^A-Z0-9_]/g, '') || '';
  const n = packageName?.toLowerCase() || '';

  if (g === 'FACEBOOK' || n.includes('facebook')) return GAME_LOGOS.FACEBOOK;
  if (g === 'INSTAGRAM' || n.includes('instagram')) return GAME_LOGOS.INSTAGRAM;
  if (g === 'TIKTOK_COINS' || (g.includes('TIKTOK') && n.includes('coin'))) return GAME_LOGOS.TIKTOK_COINS;
  if (g === 'TIKTOK_FOLLOWERS' || (g.includes('TIKTOK') && n.includes('follower'))) return GAME_LOGOS.TIKTOK_FOLLOWERS;
  if (g === 'TIKTOK_VIEWS' || (g.includes('TIKTOK') && n.includes('view'))) return GAME_LOGOS.TIKTOK_VIEWS;
  if (g === 'YOUTUBE_SUBS' || (g.includes('YOUTUBE') && n.includes('sub'))) return GAME_LOGOS.YOUTUBE_SUBS;
  if (g === 'YOUTUBE_WATCHTIME' || (g.includes('YOUTUBE') && (n.includes('watch') || n.includes('wt')))) return GAME_LOGOS.YOUTUBE_WATCHTIME;
  if (g === 'NETFLIX' || n.includes('netflix')) return GAME_LOGOS.NETFLIX;
  if (g === 'CANVA' || n.includes('canva')) return GAME_LOGOS.CANVA;
  if (g === 'MLBB' || n.includes('diamond')) return GAME_LOGOS.MLBB;
  if (g === 'COC' || n.includes('clash')) return GAME_LOGOS.COC;
  if (g === 'ROBUX' || n.includes('robux') || n.includes('roblox')) return GAME_LOGOS.ROBUX;
  if (g === 'NEWSTATE' || n.includes('new state') || n.includes('nc')) return GAME_LOGOS.NEWSTATE;
  if (g === 'FREEFIRE' || n.includes('free fire')) return GAME_LOGOS.FREEFIRE;
  if (g === 'PUBGKR' || n.includes('kr uc')) return GAME_LOGOS.PUBGKR;
  if (g === 'PUBG_SUBSCRIPTION') return GAME_LOGOS.PUBG_SUBSCRIPTION;
  return GAME_LOGOS.PUBG;
}

interface PackageCardProps {
  package: Package;
  onPurchase: (quantity?: number) => void;
  'data-testid'?: string;
}

export default function PackageCard({ package: pkg, onPurchase, 'data-testid': testId }: PackageCardProps) {
  const { t } = useLanguage();
  const [quantity, setQuantity] = useState(1);
  const isTestPackage = pkg.name === '0.06 UC';
  const isSubscriptionPackage = pkg.game === 'PUBG_SUBSCRIPTION';
  
  const fallbackImage = getPackageFallbackImage(pkg.game, pkg.name);
  const rawImage = pkg.image?.trim();
  // Filter out broken .avif, empty images, or invalid pass links and use verified game/service logo
  const packageImage = (rawImage && 
    !rawImage.endsWith('.avif') && 
    !rawImage.includes('facebook-logo.avif') &&
    !rawImage.includes('pubg-weekly-pass') &&
    !rawImage.includes('pubg-monthly-pass'))
    ? rawImage
    : fallbackImage;

  const displayPackageName = pkg.name.replace(/\$/g, '').replace(/\s*–\s*[\d.,]+$/, '').trim();
  const unitPiPrice = pkg.piPrice || 0;
  const totalPiPrice = unitPiPrice * quantity;
  const displayPiPrice = unitPiPrice
    ? (totalPiPrice < 0.1 ? `${totalPiPrice.toFixed(4)} π` : `${totalPiPrice.toFixed(1)} π`)
    : t('coming_soon');

  return (
    <motion.div
      whileTap={{ scale: 0.95 }}
      whileHover={{ y: -5, scale: 1.02 }}
      transition={{ type: 'spring', stiffness: 400, damping: 17 }}
    >
      <Card className={`game-card h-full border-2 ${isTestPackage ? 'border-yellow-400' : 'border-purple-500'} rounded-2xl shadow-lg hover:shadow-cyan-500/20`} data-testid={testId}>
        {isTestPackage && (
          <div className="absolute top-0 left-0 right-0 bg-yellow-400 text-black text-xs font-bold py-1 px-2 text-center z-10 transform -rotate-6 translate-y-2">
            TEST PACKAGE
          </div>
        )}
        <CardContent className="p-3 sm:p-4">
          <div className="flex justify-center mb-2 sm:mb-3">
            <img
              src={packageImage}
              alt={`${pkg.name} Package`}
              className="w-full h-24 sm:h-32 object-contain"
              onError={(e) => {
                const target = e.target as HTMLImageElement;
                if (target.src !== fallbackImage) {
                  target.src = fallbackImage;
                }
              }}
              data-testid={`${testId}-image`}
            />
          </div>
          <div className="text-center mb-2 sm:mb-3" data-testid={`${testId}-game-title-container`}>
            <p className="text-sm font-bold">{displayPackageName}</p>
          </div>
          <div className={`text-center mb-2 ${isTestPackage ? 'opacity-75' : ''}`}>
            <p className={`text-lg font-bold text-green-400 font-mono ${isTestPackage ? 'italic' : ''}`} data-testid={`${testId}-pi-price`}>
              {displayPiPrice}
            </p>
            {quantity > 1 && (
              <p className="text-[10px] text-slate-400">
                ({unitPiPrice < 0.1 ? unitPiPrice.toFixed(4) : unitPiPrice.toFixed(1)} π each)
              </p>
            )}
          </div>

          {!isSubscriptionPackage && (
            <div className="flex items-center justify-center gap-1.5 mb-2 bg-slate-900/70 py-1 px-2 rounded-xl border border-white/5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setQuantity((q) => Math.max(1, q - 1));
                }}
                disabled={quantity <= 1}
                className="w-6 h-6 flex items-center justify-center rounded-lg bg-slate-800 text-slate-300 hover:text-white hover:bg-slate-700 disabled:opacity-30 disabled:cursor-not-allowed text-xs font-bold transition-all"
                aria-label="Decrease quantity"
                data-testid={`${testId}-decrease-qty`}
              >
                -
              </button>
              <span className="text-xs font-semibold font-mono text-cyan-300 min-w-[3.5rem] text-center" data-testid={`${testId}-qty-display`}>
                Qty: {quantity}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setQuantity((q) => Math.min(99, q + 1));
                }}
                className="w-6 h-6 flex items-center justify-center rounded-lg bg-slate-800 text-slate-300 hover:text-white hover:bg-slate-700 text-xs font-bold transition-all"
                aria-label="Increase quantity"
                data-testid={`${testId}-increase-qty`}
              >
                +
              </button>
            </div>
          )}

          <Button
            onClick={() => { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(50); onPurchase(quantity); }}
            className={`w-full h-8 text-sm transition-transform active:scale-95 rounded-xl ${isTestPackage ? 'bg-yellow-500 hover:bg-yellow-600 text-black font-bold' : 'bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700 text-white'}`}
            data-testid={`${testId}-buy-button`}
          >
            {isTestPackage ? 'TEST PURCHASE' : t('purchase')}
          </Button>
        </CardContent>
      </Card>
    </motion.div>
  );
}
