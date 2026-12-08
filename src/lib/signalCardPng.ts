import fs from 'node:fs';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';

export type SignalCardSymbol = 'US100' | 'BTCUSD' | 'XAUUSD';

export interface SignalCardParams {
  symbol: string;
  signal: 'BUY' | 'SELL';
  stochK: number | null;
  timestampIso?: string;
  mode?: 'live' | 'sim';
  isTest?: boolean;
}

const THAI_FONT_FAMILY = 'Noto Looped Thai, Noto Sans Thai, sans-serif';
const LATIN_FONT_FAMILY = 'Noto Sans, DejaVu Sans, sans-serif';

let cachedFontFiles: string[] | null = null;
const logoPngCache = new Map<string, Buffer>();

function getFontFiles(): string[] {
  if (cachedFontFiles !== null) return cachedFontFiles;

  const candidates = [
    path.resolve(process.cwd(), 'server-assets/fonts/NotoLoopedThai-Regular.ttf'),
    path.resolve(process.cwd(), 'server-assets/fonts/NotoLoopedThai-Bold.ttf'),
    path.resolve(process.cwd(), 'server-assets/fonts/NotoSansThai-Regular.ttf'),
    path.resolve(process.cwd(), 'server-assets/fonts/NotoSansThai-Bold.ttf'),
    path.resolve(process.cwd(), 'server-assets/fonts/NotoSans-Regular.ttf'),
    path.resolve(process.cwd(), 'server-assets/fonts/NotoSans-Bold.ttf'),
    '/usr/share/fonts/truetype/noto/NotoLoopedThai-Regular.ttf',
    '/usr/share/fonts/truetype/noto/NotoLoopedThai-Bold.ttf',
    '/usr/share/fonts/truetype/noto/NotoSansThai-Regular.ttf',
    '/usr/share/fonts/truetype/noto/NotoSansThai-Bold.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
  ];

  const resolved: string[] = [];
  const seenNames = new Set<string>();
  for (const p of candidates) {
    const base = path.basename(p);
    if (seenNames.has(base)) continue;
    try {
      if (fs.existsSync(p)) {
        resolved.push(p);
        seenNames.add(base);
      }
    } catch {
      // Ignore unreadable font path
    }
  }
  cachedFontFiles = resolved;
  return resolved;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderMixedRuns(text: string, weight: 400 | 700 = 400): string {
  // Split into contiguous Thai vs non-Thai runs so resvg resolves exact Regular/Bold weights for both scripts
  const tokens = text.match(/[\u0E00-\u0E7F]+|[^\u0E00-\u0E7F]+/g) || [];
  return tokens
    .map((chunk) => {
      const isThai = /[\u0E00-\u0E7F]/.test(chunk);
      const family = isThai ? THAI_FONT_FAMILY : LATIN_FONT_FAMILY;
      return `<tspan font-family="${family}" font-weight="${weight}">${escapeXml(chunk)}</tspan>`;
    })
    .join('');
}

function normalizeSymbol(raw: string): SignalCardSymbol {
  const upper = String(raw || 'US100').trim().toUpperCase();
  if (upper.startsWith('BTC')) return 'BTCUSD';
  if (upper.startsWith('XAU') || upper.includes('GOLD')) return 'XAUUSD';
  return 'US100';
}

function renderAssetLogoDefsAndGroup(
  symbol: SignalCardSymbol,
  cx: number,
  cy: number,
  radius: number,
  uid: string
): { defs: string; group: string } {
  const s = radius / 100;

  if (symbol === 'BTCUSD') {
    const defs = `
      <radialGradient id="btcGrad_${uid}" cx="35%" cy="28%" r="75%">
        <stop offset="0%" stop-color="#ffd166" />
        <stop offset="45%" stop-color="#f7931a" />
        <stop offset="100%" stop-color="#c25900" />
      </radialGradient>
      <linearGradient id="btcRim_${uid}" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#fff3b0" />
        <stop offset="50%" stop-color="#fbbf24" />
        <stop offset="100%" stop-color="#b45309" />
      </linearGradient>
    `;

    const group = `
      <g transform="translate(${cx}, ${cy}) scale(${s.toFixed(4)})">
        <circle cx="0" cy="4" r="102" fill="#000000" opacity="0.34" />
        <circle cx="0" cy="0" r="100" fill="url(#btcRim_${uid})" />
        <circle cx="0" cy="0" r="91" fill="url(#btcGrad_${uid})" stroke="#fde68a" stroke-width="2.5" stroke-opacity="0.72" />
        <circle cx="0" cy="0" r="80" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-opacity="0.22" />
        <g transform="rotate(11)">
          <!-- Vertical double stems centered cleanly behind B -->
          <rect x="-14" y="-56" width="11" height="112" rx="3" fill="#ffffff" />
          <rect x="6" y="-56" width="11" height="112" rx="3" fill="#ffffff" />
          <!-- Bold Bitcoin B body -->
          <path d="M -29 -39 L 13 -39 C 31 -39 42 -29 42 -16 C 42 -6 35 1 25 3.5 C 38 6.5 46 15 46 28 C 46 43 33 53 14 53 L -29 53 L -29 39 L -20 39 L -20 -25 L -29 -25 Z M -5 -24 L -5 -3 L 10 -3 C 20 -3 25 -7 25 -13.5 C 25 -20 20 -24 10 -24 Z M -5 10 L -5 38 L 13 38 C 24 38 29 33 29 24 C 29 15 24 10 13 10 Z" fill="#ffffff" />
        </g>
      </g>
    `;
    return { defs, group };
  }

  if (symbol === 'XAUUSD') {
    const defs = `
      <radialGradient id="xauBg_${uid}" cx="35%" cy="25%" r="80%">
        <stop offset="0%" stop-color="#fff7cc" />
        <stop offset="35%" stop-color="#f59e0b" />
        <stop offset="78%" stop-color="#b45309" />
        <stop offset="100%" stop-color="#451a03" />
      </radialGradient>
      <linearGradient id="xauRim_${uid}" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#fef08a" />
        <stop offset="50%" stop-color="#f59e0b" />
        <stop offset="100%" stop-color="#78350f" />
      </linearGradient>
      <linearGradient id="goldBarTop_${uid}" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#fef9c3" />
        <stop offset="55%" stop-color="#facc15" />
        <stop offset="100%" stop-color="#d97706" />
      </linearGradient>
      <linearGradient id="goldBarSide_${uid}" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#d97706" />
        <stop offset="100%" stop-color="#78350f" />
      </linearGradient>
    `;

    const group = `
      <g transform="translate(${cx}, ${cy}) scale(${s.toFixed(4)})">
        <circle cx="0" cy="4" r="102" fill="#000000" opacity="0.36" />
        <circle cx="0" cy="0" r="100" fill="url(#xauRim_${uid})" />
        <circle cx="0" cy="0" r="91" fill="url(#xauBg_${uid})" stroke="#fef08a" stroke-width="2.5" stroke-opacity="0.82" />
        <circle cx="0" cy="0" r="82" fill="#231405" fill-opacity="0.38" stroke="#fde047" stroke-width="1.5" stroke-opacity="0.45" />
        <!-- Stacked Gold Bullion Bars -->
        <polygon points="-58,28 -44,6 -2,6 -12,28" fill="url(#goldBarTop_${uid})" stroke="#fef9c3" stroke-width="1.2" />
        <polygon points="-58,28 -12,28 -12,42 -58,42" fill="url(#goldBarSide_${uid})" />
        <polygon points="-2,28 12,6 54,6 44,28" fill="url(#goldBarTop_${uid})" stroke="#fef9c3" stroke-width="1.2" />
        <polygon points="-2,28 44,28 44,42 -2,42" fill="url(#goldBarSide_${uid})" />
        <polygon points="44,28 54,6 54,20 44,42" fill="#92400e" />
        <polygon points="-32,-2 -18,-26 28,-26 18,-2" fill="url(#goldBarTop_${uid})" stroke="#ffffff" stroke-width="1.5" />
        <polygon points="-32,-2 18,-2 18,12 -32,12" fill="url(#goldBarSide_${uid})" />
        <polygon points="18,-2 28,-26 28,-12 18,12" fill="#92400e" />
        <!-- Crisp Bold GOLD / XAUUSD text -->
        <text x="0" y="-44" text-anchor="middle" font-family="${LATIN_FONT_FAMILY}" font-size="22" font-weight="700" fill="#fef9c3" letter-spacing="2">GOLD</text>
        <text x="0" y="69" text-anchor="middle" font-family="${LATIN_FONT_FAMILY}" font-size="22" font-weight="700" fill="#fef08a" letter-spacing="1.2">XAUUSD</text>
      </g>
    `;
    return { defs, group };
  }

  // US100 (Nasdaq-100 Blue-Cyan Emblem)
  const defs = `
    <radialGradient id="usBg_${uid}" cx="32%" cy="25%" r="80%">
      <stop offset="0%" stop-color="#2563eb" />
      <stop offset="52%" stop-color="#0f2f75" />
      <stop offset="100%" stop-color="#071330" />
    </radialGradient>
    <linearGradient id="usRim_${uid}" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#7dd3fc" />
      <stop offset="50%" stop-color="#0284c7" />
      <stop offset="100%" stop-color="#1e40af" />
    </linearGradient>
    <linearGradient id="usWave_${uid}" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#38bdf8" />
      <stop offset="100%" stop-color="#22d3ee" />
    </linearGradient>
  `;

  const group = `
    <g transform="translate(${cx}, ${cy}) scale(${s.toFixed(4)})">
      <circle cx="0" cy="4" r="102" fill="#000000" opacity="0.38" />
      <circle cx="0" cy="0" r="100" fill="url(#usRim_${uid})" />
      <circle cx="0" cy="0" r="91" fill="url(#usBg_${uid})" stroke="#7dd3fc" stroke-width="2.5" stroke-opacity="0.78" />
      <circle cx="0" cy="0" r="82" fill="none" stroke="#38bdf8" stroke-width="1.4" stroke-opacity="0.35" />

      <!-- US Stars & Stripes crest pill -->
      <rect x="-46" y="-61" width="92" height="16" rx="8" fill="#0b1f4d" stroke="#60a5fa" stroke-width="1.2" />
      <rect x="-44" y="-59" width="32" height="12" rx="6" fill="#1d4ed8" />
      <circle cx="-35" cy="-53" r="2" fill="#ffffff" />
      <circle cx="-28" cy="-53" r="2" fill="#ffffff" />
      <circle cx="-21" cy="-53" r="2" fill="#ffffff" />
      <rect x="-8" y="-58" width="48" height="3.2" rx="1.5" fill="#ef4444" />
      <rect x="-8" y="-53" width="48" height="3.2" rx="1.5" fill="#ffffff" />
      <rect x="-8" y="-48" width="48" height="3.2" rx="1.5" fill="#ef4444" />

      <!-- Bold US100 Centerpiece -->
      <text x="0" y="13" text-anchor="middle" font-family="${LATIN_FONT_FAMILY}" font-size="43" font-weight="700" fill="#ffffff" letter-spacing="-0.5">US100</text>

      <!-- Bullish Nasdaq-style momentum line below -->
      <polyline points="-54,48 -24,38 -2,45 38,24" fill="none" stroke="url(#usWave_${uid})" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" />
      <polygon points="33,17 50,18 42,33" fill="#22d3ee" />
      <text x="0" y="70" text-anchor="middle" font-family="${LATIN_FONT_FAMILY}" font-size="15.5" font-weight="700" fill="#93c5fd" letter-spacing="2.2">NASDAQ</text>
    </g>
  `;
  return { defs, group };
}

export function renderAssetLogoPng(rawSymbol: string, size = 256): Buffer {
  const sym = normalizeSymbol(rawSymbol);
  const clampedSize = Math.max(64, Math.min(512, Math.round(size)));
  const cacheKey = `${sym}:${clampedSize}`;
  const cached = logoPngCache.get(cacheKey);
  if (cached) return cached;

  const { defs, group } = renderAssetLogoDefsAndGroup(
    sym,
    clampedSize / 2,
    clampedSize / 2,
    clampedSize * 0.44,
    `icon_${sym}`
  );

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${clampedSize}" height="${clampedSize}" viewBox="0 0 ${clampedSize} ${clampedSize}">
  <defs>${defs}</defs>
  ${group}
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: clampedSize },
    font: {
      fontFiles: getFontFiles(),
      loadSystemFonts: false,
      defaultFontFamily: 'Noto Sans',
    },
  });
  const pngBuffer = resvg.render().asPng();
  logoPngCache.set(cacheKey, pngBuffer);
  return pngBuffer;
}

export function renderSignalCardPng(params: SignalCardParams): Buffer {
  const sym = normalizeSymbol(params.symbol);
  const isSell = params.signal === 'SELL';
  const timeDate = params.timestampIso ? new Date(params.timestampIso) : new Date();
  const timeText = Number.isNaN(timeDate.getTime())
    ? '--:--'
    : timeDate.toLocaleTimeString('th-TH', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: 'Asia/Bangkok',
      });

  const prefix = params.isTest ? '[ทดสอบ] ' : params.mode === 'sim' ? '[จำลอง] ' : '';
  const headerText = `${prefix}${
    isSell ? 'WPR(14) ปิดต่ำกว่า -50' : 'WPR(14) ปิดสูงกว่า -50'
  }  ·  ${sym}`;

  const conditionText = isSell
    ? 'เงื่อนไข (M5): แท่งปิดลงมาต่ำกว่า -50 (SELL)'
    : 'เงื่อนไข (M5): แท่งปิดย้อนขึ้นสูงกว่า -50 (BUY)';

  const wprText =
    typeof params.stochK === 'number' && Number.isFinite(params.stochK)
      ? params.stochK.toFixed(2)
      : '-';
  const valueText = `ค่า WPR(14): ${wprText}`;
  const timeLineText = `เวลาปิดแท่ง : ${timeText} น.`;

  const width = 1000;
  const height = 380;
  const uid = `card_${sym}_${isSell ? 's' : 'b'}`;
  const { defs: logoDefs, group: logoGroup } = renderAssetLogoDefsAndGroup(
    sym,
    846,
    244,
    104,
    uid
  );

  const dotDefs = isSell
    ? `
      <radialGradient id="dotGrad_${uid}" cx="35%" cy="30%" r="70%">
        <stop offset="0%" stop-color="#ff7a85" />
        <stop offset="48%" stop-color="#ef1f32" />
        <stop offset="100%" stop-color="#99101d" />
      </radialGradient>
    `
    : `
      <radialGradient id="dotGrad_${uid}" cx="35%" cy="30%" r="70%">
        <stop offset="0%" stop-color="#86efac" />
        <stop offset="48%" stop-color="#22c55e" />
        <stop offset="100%" stop-color="#15803d" />
      </radialGradient>
    `;

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="cardBg_${uid}" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#22303f" />
      <stop offset="100%" stop-color="#19232f" />
    </linearGradient>
    ${dotDefs}
    ${logoDefs}
  </defs>

  <!-- Card background -->
  <rect x="0" y="0" width="${width}" height="${height}" fill="url(#cardBg_${uid})" />
  <rect x="1.5" y="1.5" width="${width - 3}" height="${height - 3}" rx="18" fill="none" stroke="#33475c" stroke-width="2" stroke-opacity="0.55" />

  <!-- Top Status Sphere -->
  <circle cx="64" cy="64" r="21" fill="url(#dotGrad_${uid})" />
  <ellipse cx="58" cy="56" rx="7" ry="4.5" fill="#ffffff" fill-opacity="0.32" transform="rotate(-25 58 56)" />

  <!-- Header Title -->
  <text x="104" y="77" font-size="37" fill="#ffffff">${renderMixedRuns(headerText, 700)}</text>

  <!-- White Underline matching screenshot -->
  <line x1="44" y1="112" x2="545" y2="112" stroke="#ffffff" stroke-width="3.5" stroke-linecap="round" />

  <!-- Clean 3 Body Lines -->
  <text x="44" y="180" font-size="28.5" fill="#f1f5f9">${renderMixedRuns(conditionText, 400)}</text>
  <text x="44" y="242" font-size="28.5" fill="#f1f5f9">${renderMixedRuns(valueText, 400)}</text>
  <text x="44" y="304" font-size="28.5" fill="#f1f5f9">${renderMixedRuns(timeLineText, 400)}</text>

  <!-- Prominent Bottom-Right Asset Logo -->
  ${logoGroup}
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: {
      fontFiles: getFontFiles(),
      loadSystemFonts: false,
      defaultFontFamily: 'Noto Looped Thai',
    },
  });
  return resvg.render().asPng();
}
