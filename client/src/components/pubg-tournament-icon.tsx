import React from 'react';

interface PubgTournamentIconProps {
  type: 'weekly' | 'monthly';
  isActive?: boolean;
  isClosed?: boolean;
  className?: string;
  size?: 'sm' | 'md' | 'lg';
}

export default function PubgTournamentIcon({
  type,
  isActive = false,
  isClosed = false,
  className = '',
  size = 'md',
}: PubgTournamentIconProps) {
  const isWeekly = type === 'weekly';

  const sizeClasses = {
    sm: 'w-12 h-12',
    md: 'w-16 h-16 sm:w-20 sm:h-20',
    lg: 'w-20 h-20 sm:w-24 sm:h-24',
  }[size];

  return (
    <div className={`relative flex items-center justify-center shrink-0 ${sizeClasses} ${className}`}>
      {/* Static Ambient Glow */}
      <div
        className={`absolute -inset-1 rounded-2xl pointer-events-none transition-opacity ${
          isClosed
            ? 'bg-slate-700/20'
            : isActive
              ? 'bg-emerald-400/25 blur-md'
              : isWeekly
                ? 'bg-cyan-500/25 blur-md'
                : 'bg-emerald-500/25 blur-md'
        }`}
      />

      {/* Emblem Container with CSS transition */}
      <div
        className={`relative z-10 w-full h-full rounded-2xl p-2.5 flex items-center justify-center border-2 shadow-lg transition-transform duration-300 group-hover:scale-105 ${
          isClosed
            ? 'bg-slate-900 border-slate-700/60 shadow-slate-950/40'
            : isActive
              ? 'bg-gradient-to-br from-emerald-950 via-slate-900 to-emerald-950 border-emerald-400/70 shadow-emerald-500/20'
              : isWeekly
                ? 'bg-gradient-to-br from-cyan-950 via-slate-900 to-blue-950 border-cyan-400/60 shadow-cyan-500/20'
                : 'bg-gradient-to-br from-emerald-950 via-slate-900 to-teal-950 border-emerald-400/60 shadow-emerald-500/20'
        }`}
      >
        {/* Tactical Corner Brackets */}
        <span
          className={`absolute top-1 left-1 w-1.5 h-1.5 border-t border-l ${
            isWeekly ? 'border-cyan-400' : 'border-emerald-400'
          }`}
        />
        <span
          className={`absolute bottom-1 right-1 w-1.5 h-1.5 border-b border-r ${
            isWeekly ? 'border-cyan-400' : 'border-emerald-400'
          }`}
        />

        {isWeekly ? (
          /* WEEKLY PASS: High-Performance PUBG Level 3 Tactical Combat Helmet */
          <div className="relative w-full h-full flex items-center justify-center">
            <svg
              viewBox="0 0 64 64"
              className="w-full h-full drop-shadow-md"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <defs>
                <linearGradient id="pubgHelmetGrad" x1="12" y1="12" x2="52" y2="52" gradientUnits="userSpaceOnUse">
                  <stop stopColor="#38bdf8" />
                  <stop offset="0.5" stopColor="#0284c7" />
                  <stop offset="0.8" stopColor="#0284c7" />
                  <stop offset="1" stopColor="#0f172a" />
                </linearGradient>
                <linearGradient id="visorGlow" x1="18" y1="32" x2="46" y2="38" gradientUnits="userSpaceOnUse">
                  <stop stopColor="#67e8f9" />
                  <stop offset="0.5" stopColor="#22d3ee" />
                  <stop offset="1" stopColor="#06b6d4" />
                </linearGradient>
              </defs>

              {/* Helmet Dome */}
              <path
                d="M32 10C20 10 14 18 14 28V36C14 38 16 40 18 40H46C48 40 50 38 50 36V28C50 18 44 10 32 10Z"
                fill="url(#pubgHelmetGrad)"
                stroke="#38bdf8"
                strokeWidth="1.75"
              />

              {/* Helmet Forehead Rivets / Brow Plate */}
              <path d="M18 24C24 21 40 21 46 24" stroke="#7dd3fc" strokeWidth="1.5" strokeLinecap="round" />
              <circle cx="21" cy="23" r="1.2" fill="#bae6fd" />
              <circle cx="32" cy="21.5" r="1.2" fill="#bae6fd" />
              <circle cx="43" cy="23" r="1.2" fill="#bae6fd" />

              {/* Visor Slit Mask */}
              <rect x="18" y="29" width="28" height="9" rx="2.5" fill="#020617" stroke="#38bdf8" strokeWidth="1.25" />
              <rect x="20" y="31.5" width="24" height="4" rx="1.5" fill="url(#visorGlow)" />

              {/* Chin Guard / Mask Grille */}
              <path
                d="M22 41L25 52C26 54 28 55 30 55H34C36 55 38 54 39 52L42 41"
                fill="#0f172a"
                stroke="#38bdf8"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
              <line x1="28" y1="46" x2="36" y2="46" stroke="#38bdf8" strokeWidth="1" strokeLinecap="round" />
              <line x1="29" y1="49" x2="35" y2="49" stroke="#38bdf8" strokeWidth="1" strokeLinecap="round" />

              {/* Ear Protection Nodes */}
              <rect x="11" y="30" width="4" height="9" rx="1.5" fill="#0369a1" stroke="#38bdf8" strokeWidth="1" />
              <rect x="49" y="30" width="4" height="9" rx="1.5" fill="#0369a1" stroke="#38bdf8" strokeWidth="1" />
            </svg>

            {/* Electric Spark Accent */}
            <div className="absolute -top-1 -right-1 flex items-center justify-center w-5 h-5 rounded-full bg-cyan-500/30 border border-cyan-400 text-cyan-300 text-[10px]">
              <i className="fas fa-bolt"></i>
            </div>
          </div>
        ) : (
          /* MONTHLY PASS: High-Performance PUBG Champion Tournament Trophy & Crown */
          <div className="relative w-full h-full flex items-center justify-center">
            <svg
              viewBox="0 0 64 64"
              className="w-full h-full drop-shadow-md"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <defs>
                <linearGradient id="pubgCupGrad" x1="16" y1="12" x2="48" y2="52" gradientUnits="userSpaceOnUse">
                  <stop stopColor="#34d399" />
                  <stop offset="0.4" stopColor="#10b981" />
                  <stop offset="0.8" stopColor="#f59e0b" />
                  <stop offset="1" stopColor="#064e3b" />
                </linearGradient>
                <linearGradient id="crownGrad" x1="22" y1="8" x2="42" y2="20" gradientUnits="userSpaceOnUse">
                  <stop stopColor="#fbbf24" />
                  <stop offset="0.7" stopColor="#f59e0b" />
                  <stop offset="1" stopColor="#d97706" />
                </linearGradient>
              </defs>

              {/* Tournament Crown / Airdrop Royale Crest on top */}
              <path
                d="M22 17L26 9L32 14L38 9L42 17H22Z"
                fill="url(#crownGrad)"
                stroke="#fef08a"
                strokeWidth="1.2"
                strokeLinejoin="round"
              />
              <circle cx="26" cy="9" r="1.2" fill="#fff" />
              <circle cx="32" cy="14" r="1.2" fill="#34d399" />
              <circle cx="38" cy="9" r="1.2" fill="#fff" />

              {/* Trophy Cup Bowl */}
              <path
                d="M20 18H44V32C44 38.6 38.6 44 32 44C25.4 44 20 38.6 20 32V18Z"
                fill="url(#pubgCupGrad)"
                stroke="#6ee7b7"
                strokeWidth="1.75"
              />

              {/* Trophy Handles */}
              <path
                d="M20 22H15C13 22 11.5 24 11.5 26.5C11.5 31 15 34 20 34"
                stroke="#34d399"
                strokeWidth="2"
                strokeLinecap="round"
              />
              <path
                d="M44 22H49C51 22 52.5 24 52.5 26.5C52.5 31 49 34 44 34"
                stroke="#34d399"
                strokeWidth="2"
                strokeLinecap="round"
              />

              {/* Cup Stem & Base Pedestal */}
              <path d="M30 44H34V49H30V44Z" fill="#10b981" stroke="#6ee7b7" strokeWidth="1.2" />
              <path d="M22 55L24 49H40L42 55H22Z" fill="#047857" stroke="#34d399" strokeWidth="1.5" />
              <rect x="20" y="55" width="24" height="3" rx="1.5" fill="#f59e0b" />

              {/* Center Champion Star Medal */}
              <polygon
                points="32,24 33.8,28.5 38.5,28.8 35,31.7 36.2,36.5 32,33.8 27.8,36.5 29,31.7 25.5,28.8 30.2,28.5"
                fill="#fef08a"
                stroke="#f59e0b"
                strokeWidth="0.8"
              />
            </svg>

            {/* Mythic Crown Accent */}
            <div className="absolute -top-1 -right-1 flex items-center justify-center w-5 h-5 rounded-full bg-amber-500/30 border border-amber-400 text-amber-300 text-[10px]">
              <i className="fas fa-crown"></i>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
