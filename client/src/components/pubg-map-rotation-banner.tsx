import React from 'react';
import { GAME_LOGOS } from '@/lib/constants';

interface MatchItem {
  matchNumber: number;
  mapName?: string;
}

interface PubgMapRotationBannerProps {
  tournamentTitle?: string;
  tournamentLogo?: string;
  game?: string;
  mode?: string;
  startsAt?: string;
  venue?: string;
  matches?: MatchItem[];
}

export default function PubgMapRotationBanner({
  tournamentTitle,
  tournamentLogo,
  game = 'PUBG Mobile',
  mode = 'Squad',
  startsAt,
  venue = 'Dashrath Stadium, Nepal',
  matches,
}: PubgMapRotationBannerProps) {
  const displayTitle = tournamentTitle || '2026 PMGO SA FINALS SEASON 2';
  const displayLogo = tournamentLogo || GAME_LOGOS.PUBG;

  // Default rotation matching the user's reference image if not configured by admin
  const defaultRotation: MatchItem[] = [
    { matchNumber: 1, mapName: 'RONDO' },
    { matchNumber: 2, mapName: 'ERANGLE' },
    { matchNumber: 3, mapName: 'ERANGLE' },
    { matchNumber: 4, mapName: 'MIRAMAR' },
    { matchNumber: 5, mapName: 'MIRAMAR' },
  ];

  const rotationMatches =
    matches && matches.length > 0 ? matches.slice(0, 5) : defaultRotation;

  // Resolve thumbnail image for each map
  const getMapThumbnail = (mapName: string = 'ERANGLE') => {
    const norm = mapName.toUpperCase().trim();
    if (norm.includes('RONDO')) {
      return '/pubg-map-rondo.jpg';
    }
    if (norm.includes('MIRA') || norm.includes('DESERT')) {
      return '/pubg-map-miramar.jpg';
    }
    return '/pubg-map-erangel.jpg';
  };

  // Resolve SVG text length adjust
  const getMapTextLength = (mapName: string) => {
    const len = mapName.trim().length;
    if (len <= 5) return 46;
    if (len <= 6) return 50;
    if (len <= 7) return 54;
    return 58;
  };

  // Top positions for the 5 match rows using cqw
  const rowPositions = ['0.00cqw', '12.40cqw', '24.55cqw', '36.95cqw', '49.35cqw'];

  // Format date and venue ribbon
  const formattedDateVenue = startsAt
    ? `${new Date(startsAt)
        .toLocaleDateString('en-US', {
          month: 'long',
          day: 'numeric',
          year: 'numeric',
        })
        .toUpperCase()} AT ${venue.toUpperCase()}`
    : 'SEPTEMBER 16TH – 19TH, 2026 AT DASHRATH STADIUM, NEPAL';

  return (
    <div
      className="w-full max-w-[760px] mx-auto p-1 sm:p-2.5 [container-type:inline-size]"
      data-testid="b4u-map-rotation-poster"
    >
      <div
        className="relative w-full overflow-hidden rounded-2xl select-none"
        style={{
          aspectRatio: '387 / 516',
          backgroundColor: '#0a1236',
          backgroundImage: "url('/pubg-rotation-poster-bg.jpg')",
          backgroundPosition: 'center',
          backgroundSize: '100% 100%',
          backgroundRepeat: 'no-repeat',
          boxShadow: '0 10px 40px rgba(10, 18, 54, 0.28)',
          fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
        }}
        role="img"
        aria-label={`${displayTitle} map rotation`}
      >
        {/* Dynamic Top Center Logo + Title Overlay (reacts immediately to admin changes) */}
        <div
          className="absolute z-20 flex items-center justify-center gap-[1.2cqw] pointer-events-none"
          style={{
            top: '2.8cqw',
            left: '50%',
            transform: 'translateX(-50%)',
            maxWidth: '50cqw',
          }}
        >
          {displayLogo && (
            <img
              src={displayLogo}
              alt="Tournament Logo"
              className="object-contain rounded-md shadow-md shrink-0"
              style={{
                width: '6.5cqw',
                height: '6.5cqw',
                background: 'rgba(255, 255, 255, 0.95)',
                padding: '0.4cqw',
                border: '1px solid rgba(255, 255, 255, 0.6)',
              }}
              onError={(e) => {
                (e.target as HTMLImageElement).style.display = 'none';
              }}
            />
          )}
          <div className="flex flex-col text-left justify-center min-w-0">
            <span
              className="font-black uppercase leading-none truncate text-[#0c1638]"
              style={{
                fontSize: '2.4cqw',
                letterSpacing: '0.04em',
              }}
            >
              {displayTitle}
            </span>
            <span
              className="bg-[#0b1026] text-white font-extrabold uppercase rounded-sm w-fit mt-[0.35cqw] leading-none"
              style={{
                fontSize: '1.4cqw',
                padding: '0.28cqw 0.9cqw',
                letterSpacing: '0.14em',
              }}
            >
              {mode.toUpperCase()} FINALS
            </span>
          </div>
        </div>

        {/* Top Right: B4U Esports Badge covering IEF / E/F logo completely */}
        <div
          className="absolute z-20 flex items-center justify-end pointer-events-none"
          style={{
            top: '1.8cqw',
            right: '2.2cqw',
            height: '7.6cqw',
          }}
        >
          <div
            className="flex items-center justify-center gap-[0.9cqw] px-[1.5cqw] py-[0.6cqw] rounded-lg bg-white border border-slate-200/90 shadow-sm"
            style={{ minWidth: '13.5cqw' }}
          >
            <div
              className="rounded bg-gradient-to-br from-[#1f5df0] to-[#0f2fb5] flex items-center justify-center font-black text-white shadow-sm"
              style={{
                width: '4.4cqw',
                height: '4.4cqw',
                fontSize: '2.1cqw',
                lineHeight: 1,
                fontFamily: "'Barlow Condensed', sans-serif",
              }}
            >
              B4U
            </div>
            <div className="flex flex-col text-left leading-none">
              <span
                className="font-black text-[#0c1638] uppercase"
                style={{ fontSize: '1.9cqw', fontFamily: "'Barlow Condensed', sans-serif" }}
              >
                ESPORTS
              </span>
              <span
                className="font-extrabold text-[#1f5df0] uppercase mt-[0.3cqw]"
                style={{ fontSize: '1.1cqw', letterSpacing: '0.12em', fontFamily: "'Barlow Condensed', sans-serif" }}
              >
                ARENA
              </span>
            </div>
          </div>
        </div>

        {/* SVG Typography Overlay (Matches exact vector typography, gradients, and replaces IEF/Copyright) */}
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none z-10"
          viewBox="0 0 387 516"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="pubg-bar" x1="0" x2="1">
              <stop offset="0%" stopColor="#1c55ea" />
              <stop offset="1" stopColor="#1238c8" />
            </linearGradient>
            <linearGradient id="pubg-ttl" x1="0" x2="1">
              <stop offset="0%" stopColor="#0c1230" />
              <stop offset="1" stopColor="#101c44" />
            </linearGradient>
          </defs>

          {/* Subtitle / Tournament Title */}
          <text
            x="193.5"
            y="92.3"
            fontSize="18"
            fontWeight="800"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="#101a3d"
            textAnchor="middle"
            letterSpacing="0.8"
          >
            {displayTitle.toUpperCase()}
          </text>

          {/* Main MAP ROTATION Header */}
          <text
            x="45"
            y="136"
            fontSize="52"
            fontWeight="800"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="url(#pubg-ttl)"
            textLength="298"
            lengthAdjust="spacingAndGlyphs"
          >
            MAP ROTATION
          </text>

          {/* Bottom Blue Ribbon Bar Polygon */}
          <polygon
            points="27,396.5 273,396.5 267,416.5 22,416.5"
            fill="url(#pubg-bar)"
          />

          {/* Bottom Date and Venue Text */}
          <text
            x="34"
            y="410.8"
            fontSize="13"
            fontWeight="700"
            fontStyle="italic"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="#fff"
            letterSpacing="0.3"
          >
            {formattedDateVenue}
          </text>

          {/* Top Right SVG Coverage (cleanly replaces IEF / E/F) */}
          <rect x="314" y="6" width="67" height="42" rx="6" fill="#ffffff" />
          <rect x="319" y="11" width="22" height="32" rx="4" fill="url(#pubg-bar)" />
          <text
            x="330"
            y="32"
            fontSize="11"
            fontWeight="900"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="#ffffff"
            textAnchor="middle"
          >
            B4U
          </text>
          <text
            x="345"
            y="25"
            fontSize="9"
            fontWeight="900"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="#0c1638"
          >
            ESPORTS
          </text>
          <text
            x="345"
            y="36"
            fontSize="6.5"
            fontWeight="800"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="#1c55ea"
            letterSpacing="1"
          >
            ARENA
          </text>

          {/* Bottom Footer Bar SVG (Replaces IEF, FOLLOW FOR MORE CONTENT, and © THE ESPORTS FILES) */}
          <rect x="0" y="484" width="387" height="32" fill="#ffffff" />
          <line x1="0" y1="484" x2="387" y2="484" stroke="#cbd5e1" strokeWidth="0.8" />
          <rect x="18" y="496" width="6" height="6" rx="1.5" fill="#1c55ea" />
          <text
            x="29"
            y="502.5"
            fontSize="8.5"
            fontWeight="800"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="#0a1435"
            letterSpacing="0.8"
          >
            B4U ESPORTS ARENA
          </text>
          <text
            x="193.5"
            y="504"
            fontSize="13"
            fontWeight="900"
            fontStyle="italic"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="#1c55ea"
            textAnchor="middle"
          >
            B4U
          </text>
          <text
            x="369"
            y="502"
            fontSize="8"
            fontWeight="700"
            fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
            fill="#64748b"
            textAnchor="end"
            letterSpacing="0.4"
          >
            © B4U ESPORTS
          </text>
        </svg>

        {/* 5 Match Rows Container */}
        <div
          className="absolute z-10"
          style={{
            left: '5.43cqw',
            top: '38.76cqw',
            width: '58.91cqw',
            height: '62.02cqw',
          }}
        >
          {rotationMatches.map((m, idx) => {
            const numStr = String(m.matchNumber || idx + 1).padStart(2, '0');
            const mapName = (m.mapName || 'ERANGLE').toUpperCase().trim();
            const thumbUrl = getMapThumbnail(mapName);
            const textLen = getMapTextLength(mapName);

            return (
              <div
                key={idx}
                className="absolute left-0 right-0 flex overflow-hidden shadow-sm hover:shadow-md transition-shadow"
                style={{
                  top: rowPositions[idx] || `${idx * 12.4}cqw`,
                  height: '10.34cqw',
                  background: 'linear-gradient(90deg, #ffffff, #eef1f7)',
                  borderRadius: '0.4cqw',
                }}
              >
                {/* Blue Angled Match Number Badge */}
                <div
                  className="flex flex-col items-center justify-center text-white shrink-0"
                  style={{
                    width: '12.92cqw',
                    background: 'linear-gradient(160deg, #1f5df0, #0f2fb5)',
                    clipPath: 'polygon(0 0, 100% 0, 84% 100%, 0 100%)',
                    paddingRight: '2.07cqw',
                  }}
                >
                  <b
                    style={{
                      fontSize: '6.98cqw',
                      fontWeight: 700,
                      lineHeight: 0.82,
                      fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                    }}
                  >
                    {numStr}
                  </b>
                  <span
                    style={{
                      fontSize: '1.94cqw',
                      fontWeight: 700,
                      lineHeight: 1,
                      marginTop: '0.39cqw',
                      fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                      letterSpacing: '0.04em',
                    }}
                  >
                    MATCH
                  </span>
                </div>

                {/* Map Name SVG Label */}
                <svg
                  viewBox="0 0 61 40"
                  aria-hidden="true"
                  className="shrink-0"
                  style={{
                    width: '15.76cqw',
                    height: '100%',
                    display: 'block',
                  }}
                >
                  <text
                    x="2"
                    y="26"
                    fontSize="17"
                    fontWeight="800"
                    fontFamily="'Barlow Condensed', 'Oswald', sans-serif"
                    fill="#1a1f2e"
                    textLength={textLen}
                    lengthAdjust="spacingAndGlyphs"
                  >
                    {mapName}
                  </text>
                </svg>

                {/* Map Landscape Thumbnail with Angled Polygon Cut */}
                <img
                  src={thumbUrl}
                  alt={`${mapName} map`}
                  className="block object-cover ml-auto"
                  style={{
                    width: '30.75cqw',
                    height: '100%',
                    clipPath: 'polygon(4% 0, 100% 0, 96% 100%, 0 100%)',
                  }}
                  onError={(e) => {
                    (e.target as HTMLImageElement).src = '/pubg-map-erangel.jpg';
                  }}
                />
              </div>
            );
          })}
        </div>

        {/* Bottom DOM Footer Bar - Completely replaces "FOLLOW FOR MORE CONTENT", "E/F / IEF", and "© THE ESPORTS FILES" */}
        <div
          className="absolute bottom-0 left-0 right-0 z-20 flex items-center justify-between px-[4.5cqw] bg-white border-t border-slate-200/90 shadow-sm pointer-events-none"
          style={{
            height: '8.4cqw',
          }}
        >
          <div className="flex items-center gap-[1cqw]">
            <span
              className="inline-block bg-[#1f5df0] rounded-[0.2cqw]"
              style={{ width: '1.4cqw', height: '1.4cqw' }}
            />
            <span
              className="font-extrabold uppercase text-[#0a1435]"
              style={{
                fontSize: '1.9cqw',
                letterSpacing: '0.08em',
                fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
              }}
            >
              B4U ESPORTS ARENA
            </span>
          </div>

          <div className="flex items-center gap-[0.5cqw]">
            <span
              className="font-black italic text-[#1f5df0] tracking-tighter"
              style={{
                fontSize: '2.6cqw',
                lineHeight: 1,
                fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
              }}
            >
              B4U
            </span>
          </div>

          <span
            className="font-bold text-slate-600 uppercase"
            style={{
              fontSize: '1.6cqw',
              letterSpacing: '0.06em',
              fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
            }}
          >
            © B4U ESPORTS
          </span>
        </div>
      </div>
    </div>
  );
}
