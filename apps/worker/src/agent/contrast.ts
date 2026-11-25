import type { Logger } from 'pino';
import type { RunEvent, SpecThemeToken, ThemeTokens } from '@page-flow/shared';

/** D19: WCAG 2.x AA. */
export const AA = { text: 4.5, ui: 3 };

/** `#rgb` or `#rrggbb` as lowercase `#rrggbb`; anything else (rgb(), var(), names) is null. */
export function parseHex(value: string): string | null {
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) return `#${[...v.slice(1)].map((c) => c + c).join('')}`;
  return null;
}

const rgbOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

function luminance(hex: string): number {
  const [r, g, b] = rgbOf(hex).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

function toHsl(hex: string): [number, number, number] {
  const [r, g, b] = rgbOf(hex) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

function fromHsl(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  return `#${[r, g, b]
    .map((v) =>
      Math.round((v + m) * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

/**
 * Steps HSL lightness by 1% toward dark and toward light, keeping hue and saturation, and returns
 * the first colour that reaches `min` against `bg` in the direction needing fewer steps; null if neither does.
 */
export function adjustLightness(color: string, bg: string, min: number): string | null {
  const [h, s, l] = toHsl(color);
  const start = Math.round(l * 100);
  for (let step = 1; step <= 100; step++) {
    for (const pct of [start - step, start + step]) {
      if (pct < 0 || pct > 100) continue;
      const c = fromHsl(h, s, pct / 100);
      if (contrastRatio(c, bg) >= min) return c;
    }
  }
  return null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const BACKGROUND_TOKENS = ['background', 'bg'];

/** The kit `color` token brand colours are checked against; the page is assumed white if the kit has none. */
export function backgroundToken(kit: ThemeTokens): string | undefined {
  return BACKGROUND_TOKENS.find((t) => kit.color?.[t] !== undefined);
}

/** The kit token for text drawn on `token`: `<token>-foreground`, `<token>Foreground`, `on-<token>` or `on<Token>`. */
export function foregroundToken(kit: ThemeTokens, token: string): string | undefined {
  const cap = token.charAt(0).toUpperCase() + token.slice(1);
  return [`${token}-foreground`, `${token}Foreground`, `on-${token}`, `on${cap}`].find(
    (t) => kit.color?.[t] !== undefined,
  );
}

/**
 * D19: maps brand colours onto kit `color` tokens and fixes contrast against the kit background.
 * Text tokens need AA.text, all others (fills, borders) AA.ui; a recoloured fill's paired
 * foreground token needs AA.text against the fill. Never throws on contrast.
 */
export async function brandTheme(opts: {
  mappings: { token: string; color: string }[];
  kit: ThemeTokens;
  emit: (e: RunEvent) => Promise<unknown>;
  log: Pick<Logger, 'warn'>;
  thresholds?: typeof AA;
}): Promise<Record<string, Record<string, SpecThemeToken>>> {
  const { kit, emit, log, thresholds = AA } = opts;
  const bgName = backgroundToken(kit);
  let bg = bgName ? parseHex(kit.color![bgName]!) : '#ffffff';
  if (!bg) {
    // shortcut: a non-hex kit background is not resolved; upgrade if a kit ships var()/rgb() backgrounds.
    log.warn(
      { token: `color.${bgName}` },
      'kit background is not a hex colour; checking against #ffffff',
    );
    bg = '#ffffff';
  }
  const colors: Record<string, SpecThemeToken> = {};

  /** Sets `token` to the nearest lightness of `color` passing `min` against `against`, else the kit default. `brand` is the mapped brand colour, if any. */
  async function fix(token: string, color: string, against: string, min: number, brand?: string) {
    const id = `color.${token}`;
    const ratioBefore = contrastRatio(color, against);
    const adjusted = adjustLightness(color, against, min);
    if (adjusted) {
      colors[token] = { value: adjusted, ...(brand && { original: brand }) };
      await emit({
        type: 'contrast_adjusted',
        token: id,
        original: color,
        adjusted,
        ratioBefore: round2(ratioBefore),
        ratioAfter: round2(contrastRatio(adjusted, against)),
      });
      return;
    }
    const fallback = parseHex(kit.color?.[token] ?? '');
    if (fallback) {
      colors[token] = { value: fallback, ...(brand && { original: brand }) };
      await emit({ type: 'contrast_fallback', token: id, original: color, fallback });
    } else {
      // The event needs #rrggbb; leaving the token out keeps the kit default as it is.
      delete colors[token];
      log.warn({ token: id }, 'contrast fallback: kit default is not a hex colour; kept as is');
    }
  }

  for (const { token, color } of opts.mappings) {
    const original = parseHex(color)!;
    const min =
      /text|foreground|fg/i.test(token) || /^on[-A-Z]/.test(token)
        ? thresholds.text
        : thresholds.ui;
    if (contrastRatio(original, bg) >= min) colors[token] = { value: original };
    else await fix(token, original, bg, min, original);
  }

  // Text drawn on a recoloured fill must pass against that fill, not only the page.
  for (const fill of Object.keys(colors)) {
    const fg = foregroundToken(kit, fill);
    if (!fg || !colors[fill]) continue;
    const mapped = colors[fg];
    const fgColor = mapped?.value ?? parseHex(kit.color![fg]!);
    if (!fgColor) {
      // shortcut: a non-hex kit foreground is not checked; upgrade together with the background shortcut.
      log.warn(
        { token: `color.${fg}` },
        'kit foreground is not a hex colour; contrast not checked',
      );
      continue;
    }
    if (contrastRatio(fgColor, colors[fill]!.value) >= thresholds.text) continue;
    const brand = mapped ? (mapped.original ?? mapped.value) : undefined;
    await fix(fg, fgColor, colors[fill]!.value, thresholds.text, brand);
  }
  return Object.keys(colors).length ? { color: colors } : {};
}
