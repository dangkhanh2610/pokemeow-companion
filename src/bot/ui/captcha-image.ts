import { AttachmentBuilder } from 'discord.js';
import sharp from 'sharp';
import {
  CAPTCHA_COLOR_META,
  type CaptchaBallItemKey,
  type CaptchaColorKey,
  type CaptchaRenderSpec,
} from '@/game/services/captcha-service';

export const CAPTCHA_IMAGE_FILENAME = 'captcha.png';

const CANVAS_WIDTH = 520;
const CANVAS_HEIGHT = 210;
const SAMPLE_BOX_W = 140;

/**
 * Vector SVG paths on a 0..36 x 0..54 coordinate grid for digits & uppercase letters.
 * Pure vector paths guarantee crisp rendering on any OS/VM without installed fonts.
 */
const GLYPH_PATHS: Readonly<Record<string, string>> = {
  '0': 'M18 5 C29 5 31 15 31 27 C31 39 29 49 18 49 C7 49 5 39 5 27 C5 15 7 5 18 5 Z',
  '1': 'M11 14 L19 5 L19 49 M10 49 L28 49',
  '2': 'M7 14 C7 6 13 5 19 5 C26 5 31 9 31 16 C31 24 19 32 7 49 L32 49',
  '3': 'M7 11 C10 5 15 5 20 5 C27 5 31 9 31 15 C31 21 26 25 18 26 C27 27 32 32 32 39 C32 45 26 49 18 49 C12 49 8 47 6 43',
  '4': 'M25 49 L25 5 L6 35 L33 35',
  '5': 'M30 5 L10 5 L8 23 C12 20 16 19 20 19 C28 19 32 25 32 34 C32 44 26 49 17 49 C11 49 7 47 5 43',
  '6': 'M28 8 C24 5 18 5 14 7 C7 12 5 22 5 33 C5 44 10 49 19 49 C27 49 32 44 32 36 C32 28 27 23 19 23 C12 23 7 27 6 33',
  '7': 'M6 5 L32 5 L15 49 M13 27 L27 27',
  '8': 'M18 25 C10 25 6 20 6 14 C6 8 11 5 18 5 C25 5 30 8 30 14 C30 20 26 25 18 25 Z M18 25 C9 25 5 31 5 38 C5 45 10 49 18 49 C26 49 31 45 31 38 C31 31 27 25 18 25 Z',
  '9': 'M30 22 C28 27 24 30 17 30 C10 30 5 25 5 17 C5 9 10 5 18 5 C27 5 32 11 32 24 C32 38 28 49 17 49 C12 49 8 47 6 43',
  A: 'M5 49 L18 5 L31 49 M9 34 L27 34',
  B: 'M7 5 L7 49 M7 5 L22 5 C28 5 31 9 31 15 C31 21 27 25 21 26 L7 26 M21 26 C28 26 32 31 32 38 C32 45 28 49 21 49 L7 49',
  C: 'M30 12 C27 7 23 5 18 5 C9 5 5 14 5 27 C5 40 9 49 18 49 C23 49 27 47 30 42',
  D: 'M7 5 L7 49 M7 5 L19 5 C28 5 32 14 32 27 C32 40 28 49 19 49 L7 49',
  E: 'M29 5 L7 5 L7 49 L30 49 M7 26 L25 26',
  F: 'M30 5 L7 5 L7 49 M7 26 L25 26',
  G: 'M30 12 C27 7 23 5 18 5 C9 5 5 14 5 27 C5 40 9 49 18 49 C26 49 31 44 31 35 L31 28 L19 28',
  H: 'M7 5 L7 49 M29 5 L29 49 M7 26 L29 26',
  J: 'M26 5 L26 37 C26 45 22 49 15 49 C9 49 6 45 6 39',
  K: 'M7 5 L7 49 M30 5 L9 27 L31 49',
  L: 'M7 5 L7 49 L30 49',
  M: 'M5 49 L5 5 L18 29 L31 5 L31 49',
  N: 'M6 49 L6 5 L30 49 L30 5',
  P: 'M7 49 L7 5 L22 5 C28 5 31 10 31 16 C31 23 28 27 22 27 L7 27',
  Q: 'M18 5 C28 5 31 14 31 27 C31 40 28 49 18 49 C8 49 5 40 5 27 C5 14 8 5 18 5 Z M21 37 L32 50',
  R: 'M7 49 L7 5 L22 5 C28 5 31 10 31 16 C31 22 28 26 21 27 L7 27 M20 27 L31 49',
  S: 'M29 11 C26 6 22 5 17 5 C10 5 6 9 6 15 C6 22 12 24 19 26 C26 28 31 32 31 39 C31 45 26 49 18 49 C12 49 8 47 5 42',
  T: 'M5 5 L31 5 M18 5 L18 49',
  U: 'M6 5 L6 36 C6 45 11 49 18 49 C25 49 30 45 30 36 L30 5',
  V: 'M5 5 L18 49 L31 5',
  W: 'M4 5 L11 49 L18 22 L25 49 L32 5',
  X: 'M6 5 L30 49 M30 5 L6 49',
  Y: 'M5 5 L18 26 L31 5 M18 26 L18 49',
  Z: 'M6 5 L30 5 L6 49 L30 49',
};

function createRng(seed: number): () => number {
  let s = seed >>> 0 || 123456789;
  return (): number => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function renderItemIconSvg(kind: CaptchaBallItemKey): string {
  // Centered at (0, 0), radius ~22
  switch (kind) {
    case 'pokeball':
      return `<g>
        <circle cx="0" cy="0" r="21" fill="#f8fafc" stroke="#0f172a" stroke-width="3.2"/>
        <path d="M-21 0 A21 21 0 0 1 21 0 Z" fill="#ef4444" stroke="#0f172a" stroke-width="3"/>
        <line x1="-21" y1="0" x2="21" y2="0" stroke="#0f172a" stroke-width="4.2"/>
        <circle cx="0" cy="0" r="6.8" fill="#f8fafc" stroke="#0f172a" stroke-width="3.2"/>
      </g>`;
    case 'greatball':
      return `<g>
        <circle cx="0" cy="0" r="21" fill="#f8fafc" stroke="#0f172a" stroke-width="3.2"/>
        <path d="M-21 0 A21 21 0 0 1 21 0 Z" fill="#2563eb" stroke="#0f172a" stroke-width="3"/>
        <path d="M-15 -13 L-6 -5 M15 -13 L6 -5" stroke="#ef4444" stroke-width="4.5" stroke-linecap="round"/>
        <line x1="-21" y1="0" x2="21" y2="0" stroke="#0f172a" stroke-width="4.2"/>
        <circle cx="0" cy="0" r="6.8" fill="#f8fafc" stroke="#0f172a" stroke-width="3.2"/>
      </g>`;
    case 'ultraball':
      return `<g>
        <circle cx="0" cy="0" r="21" fill="#f8fafc" stroke="#0f172a" stroke-width="3.2"/>
        <path d="M-21 0 A21 21 0 0 1 21 0 Z" fill="#1e293b" stroke="#0f172a" stroke-width="3"/>
        <path d="M-12 -16 L-12 -4 M12 -16 L12 -4 M-12 -11 L12 -11" stroke="#facc15" stroke-width="4" stroke-linecap="round"/>
        <line x1="-21" y1="0" x2="21" y2="0" stroke="#0f172a" stroke-width="4.2"/>
        <circle cx="0" cy="0" r="6.8" fill="#f8fafc" stroke="#0f172a" stroke-width="3.2"/>
      </g>`;
    case 'masterball':
      return `<g>
        <circle cx="0" cy="0" r="21" fill="#f8fafc" stroke="#0f172a" stroke-width="3.2"/>
        <path d="M-21 0 A21 21 0 0 1 21 0 Z" fill="#9333ea" stroke="#0f172a" stroke-width="3"/>
        <circle cx="-11" cy="-11" r="5" fill="#f472b6"/>
        <circle cx="11" cy="-11" r="5" fill="#f472b6"/>
        <line x1="-21" y1="0" x2="21" y2="0" stroke="#0f172a" stroke-width="4.2"/>
        <circle cx="0" cy="0" r="6.8" fill="#f8fafc" stroke="#0f172a" stroke-width="3.2"/>
      </g>`;
    case 'star':
      return `<g>
        <polygon points="0,-23 6.5,-8 22.5,-6.5 10.5,4.5 14,20.5 0,12 -14,20.5 -10.5,4.5 -22.5,-6.5 -6.5,-8" fill="#fde047" stroke="#ca8a04" stroke-width="3" stroke-linejoin="round"/>
      </g>`;
  }
}

function renderColorFrameSvg(colorKey: CaptchaColorKey, halfSize: number): string {
  const hex = CAPTCHA_COLOR_META[colorKey].hex;
  switch (colorKey) {
    case 'YELLOW':
      return `<circle cx="0" cy="0" r="${halfSize}" fill="#090d16" fill-opacity="0.78" stroke="${hex}" stroke-width="4"/>`;
    case 'GREEN':
      return `<rect x="${-halfSize}" y="${-halfSize}" width="${halfSize * 2}" height="${halfSize * 2}" rx="8" fill="#090d16" fill-opacity="0.78" stroke="${hex}" stroke-width="4"/>`;
    case 'CYAN': {
      const r = halfSize + 2;
      const h = Math.round(r * 0.866);
      const r2 = Math.round(r * 0.5);
      return `<polygon points="0,${-r} ${h},${-r2} ${h},${r2} 0,${r} ${-h},${r2} ${-h},${-r2}" fill="#090d16" fill-opacity="0.78" stroke="${hex}" stroke-width="4" stroke-linejoin="round"/>`;
    }
    case 'PINK': {
      const d = halfSize + 4;
      return `<polygon points="0,${-d} ${d},0 0,${d} ${-d},0" fill="#090d16" fill-opacity="0.78" stroke="${hex}" stroke-width="4" stroke-linejoin="round"/>`;
    }
  }
}

function renderTwoDigitVector(value: number, hexColor: string): string {
  const str = String(value);
  const chars = str.split('');
  const scale = 0.44;
  const glyphW = 16;
  const startX = -((chars.length * glyphW) / 2);

  return chars
    .map((ch, idx) => {
      const p = GLYPH_PATHS[ch] ?? GLYPH_PATHS['0']!;
      const tx = startX + idx * glyphW;
      return `<g transform="translate(${tx.toFixed(1)}, -12) scale(${scale})">
        <path d="${p}" fill="none" stroke="#020617" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="${p}" fill="none" stroke="${hexColor}" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round"/>
      </g>`;
    })
    .join('');
}

function renderSingleGlyphVector(char: string, hexColor: string): string {
  const p = GLYPH_PATHS[char.toUpperCase()] ?? GLYPH_PATHS['A']!;
  return `<g transform="translate(-9.5, -14) scale(0.53)">
    <path d="${p}" fill="none" stroke="#020617" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${p}" fill="none" stroke="${hexColor}" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`;
}

// Vector "MAU" header icon (eye / target reticle) so Left Sample Box needs zero system fonts!
function renderSampleReticleBadge(accentHex: string): string {
  return `<g transform="translate(70, 28)">
    <rect x="-38" y="-12" width="76" height="24" rx="12" fill="#0f172a" stroke="${accentHex}" stroke-width="1.8"/>
    <circle cx="-18" cy="0" r="5" fill="none" stroke="${accentHex}" stroke-width="2"/>
    <circle cx="-18" cy="0" r="1.8" fill="${accentHex}"/>
    <line x1="-6" y1="-3" x2="24" y2="-3" stroke="${accentHex}" stroke-width="2.4" stroke-linecap="round"/>
    <line x1="-6" y1="3" x2="16" y2="3" stroke="#94a3b8" stroke-width="2" stroke-linecap="round"/>
  </g>`;
}

function buildBackgroundAndNoise(seed: number, accentHex: string): {
  readonly defsAndBg: string;
  readonly foregroundNoise: string;
} {
  const rng = createRng(seed);
  const palette = ['#38bdf8', '#facc15', '#4ade80', '#fb7185', '#c084fc', '#f97316'];

  const dots: string[] = [];
  for (let i = 0; i < 36; i += 1) {
    const cx = Math.round(150 + rng() * (CANVAS_WIDTH - 162));
    const cy = Math.round(12 + rng() * (CANVAS_HEIGHT - 24));
    const r = (1.1 + rng() * 2.1).toFixed(1);
    const col = palette[i % palette.length]!;
    dots.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${col}" fill-opacity="0.22"/>`);
  }

  const curves: string[] = [];
  for (let i = 0; i < 9; i += 1) {
    const x1 = Math.round(148 + rng() * 60);
    const y1 = Math.round(12 + rng() * (CANVAS_HEIGHT - 24));
    const cx = Math.round(230 + rng() * 160);
    const cy = Math.round(10 + rng() * (CANVAS_HEIGHT - 20));
    const x2 = Math.round(CANVAS_WIDTH - 70 + rng() * 58);
    const y2 = Math.round(12 + rng() * (CANVAS_HEIGHT - 24));
    const col = palette[(i + 2) % palette.length]!;
    curves.push(
      `<path d="M${x1} ${y1} Q${cx} ${cy} ${x2} ${y2}" fill="none" stroke="${col}" stroke-width="2.2" stroke-opacity="0.32"/>`,
    );
  }

  const defsAndBg = `<defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090d1a"/>
      <stop offset="55%" stop-color="#111827"/>
      <stop offset="100%" stop-color="#172554"/>
    </linearGradient>
    <pattern id="grid" width="24" height="24" patternUnits="userSpaceOnUse">
      <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#94a3b8" stroke-width="0.7" stroke-opacity="0.12"/>
    </pattern>
  </defs>
  <rect width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" rx="16" fill="url(#bg)"/>
  <rect width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" rx="16" fill="url(#grid)"/>
  <rect x="8" y="8" width="${SAMPLE_BOX_W - 12}" height="${CANVAS_HEIGHT - 16}" rx="12" fill="#020617" fill-opacity="0.78" stroke="${accentHex}" stroke-width="2"/>
  <line x1="${SAMPLE_BOX_W + 4}" y1="14" x2="${SAMPLE_BOX_W + 4}" y2="${CANVAS_HEIGHT - 14}" stroke="#334155" stroke-width="1.5" stroke-dasharray="5,5"/>
  <rect x="2" y="2" width="${CANVAS_WIDTH - 4}" height="${CANVAS_HEIGHT - 4}" rx="14" fill="none" stroke="${accentHex}" stroke-width="1.5" stroke-opacity="0.4"/>
  ${renderSampleReticleBadge(accentHex)}
  ${dots.join('\n  ')}`;

  return {
    defsAndBg,
    foregroundNoise: curves.join('\n  '),
  };
}

function buildSvgFromSpec(spec: CaptchaRenderSpec): string {
  if (spec.mode === 'BALL_COUNT') {
    const accentHex = '#f59e0b';
    const { defsAndBg, foregroundNoise } = buildBackgroundAndNoise(spec.seed, accentHex);

    const sampleSvg = `<g transform="translate(72, 122) scale(1.48)">
      ${renderItemIconSvg(spec.targetItem)}
    </g>`;

    // 6 columns x 3 rows grid on right area (x: 158..506, y: 18..192)
    const cellW = 58;
    const cellH = 58;
    const itemsSvg = spec.items
      .map((item) => {
        const col = item.cellIndex % 6;
        const row = Math.floor(item.cellIndex / 6);
        const cx = 186 + col * cellW + item.dx;
        const cy = 46 + row * cellH + item.dy;
        const sc = (item.scalePct / 100).toFixed(2);
        return `<g transform="translate(${cx}, ${cy}) rotate(${item.rotDeg}) scale(${sc})">
          ${renderItemIconSvg(item.kind)}
        </g>`;
      })
      .join('\n  ');

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" viewBox="0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}">
  ${defsAndBg}
  ${sampleSvg}
  ${itemsSvg}
  ${foregroundNoise}
</svg>`;
  }

  if (spec.mode === 'COLOR_MATH') {
    const accentHex = CAPTCHA_COLOR_META[spec.targetColor].hex;
    const { defsAndBg, foregroundNoise } = buildBackgroundAndNoise(spec.seed, accentHex);

    const sampleSvg = `<g transform="translate(72, 122) scale(1.25)">
      ${renderColorFrameSvg(spec.targetColor, 26)}
    </g>`;

    const tilesSvg = spec.tiles
      .map((tile, idx) => {
        const cx = 188 + idx * 71;
        const cy = 106 + tile.dy;
        const colHex = CAPTCHA_COLOR_META[tile.color].hex;
        return `<g transform="translate(${cx}, ${cy}) rotate(${tile.rotDeg})">
          ${renderColorFrameSvg(tile.color, 26)}
          ${renderTwoDigitVector(tile.value, colHex)}
        </g>`;
      })
      .join('\n  ');

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" viewBox="0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}">
  ${defsAndBg}
  ${sampleSvg}
  ${tilesSvg}
  ${foregroundNoise}
</svg>`;
  }

  // SELECTIVE_COLOR
  const accentHex = CAPTCHA_COLOR_META[spec.targetColor].hex;
  const { defsAndBg, foregroundNoise } = buildBackgroundAndNoise(spec.seed, accentHex);

  const sampleSvg = `<g transform="translate(72, 122) scale(1.25)">
    ${renderColorFrameSvg(spec.targetColor, 25)}
  </g>`;

  const glyphsSvg = spec.glyphs
    .map((g, idx) => {
      const cx = 179 + idx * 52;
      const cy = 106 + g.dy;
      const colHex = CAPTCHA_COLOR_META[g.color].hex;
      return `<g transform="translate(${cx}, ${cy}) rotate(${g.rotDeg})">
        ${renderColorFrameSvg(g.color, 21)}
        ${renderSingleGlyphVector(g.char, colHex)}
      </g>`;
    })
    .join('\n  ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" viewBox="0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}">
  ${defsAndBg}
  ${sampleSvg}
  ${glyphsSvg}
  ${foregroundNoise}
</svg>`;
}

function fallbackSpecFromString(rawCode: string): CaptchaRenderSpec {
  const clean = rawCode.replace(/[^0-9A-Za-z]/g, '').toUpperCase().slice(0, 4) || '2468';
  const glyphs = clean.split('').map((ch, idx) => ({
    color: 'YELLOW' as const,
    char: ch,
    rotDeg: (idx % 2 === 0 ? 1 : -1) * 8,
    dy: (idx % 2 === 0 ? -5 : 5),
  }));
  return {
    mode: 'SELECTIVE_COLOR',
    targetColor: 'YELLOW',
    glyphs,
    seed: 48291,
  };
}

/**
 * Render ảnh PNG chứa câu đố Captcha chống OCR / Auto-Catcher.
 */
export async function renderCaptchaImage(
  specOrCode: CaptchaRenderSpec | string,
): Promise<AttachmentBuilder> {
  const spec =
    typeof specOrCode === 'string' ? fallbackSpecFromString(specOrCode) : specOrCode;
  const svg = buildSvgFromSpec(spec);
  const pngBuffer = await sharp(Buffer.from(svg)).png().toBuffer();
  return new AttachmentBuilder(pngBuffer, { name: CAPTCHA_IMAGE_FILENAME });
}
