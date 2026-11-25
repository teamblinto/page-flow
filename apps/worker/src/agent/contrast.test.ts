import { describe, expect, it, vi } from 'vitest';
import { runEventSchema, type RunEvent } from '@page-flow/shared';
import { adjustLightness, brandTheme, contrastRatio, parseHex } from './contrast.js';

function setup() {
  const events: RunEvent[] = [];
  const emit = async (e: RunEvent) => {
    events.push(runEventSchema.parse(e));
  };
  return { events, emit, log: { warn: vi.fn() } };
}

describe('contrast', () => {
  it('adjusts the paired foreground when a recoloured fill breaks text contrast on it', async () => {
    const { events, emit, log } = setup();
    const theme = await brandTheme({
      mappings: [{ token: 'primary', color: '#1a237e' }],
      kit: { color: { primary: '#0a84ff', 'primary-foreground': '#111', background: '#ffffff' } },
      emit,
      log,
    });
    expect(theme.color!.primary).toEqual({ value: '#1a237e' });
    const fg = theme.color!['primary-foreground']!;
    expect(fg.original).toBeUndefined(); // a kit colour, not a brand one
    expect(contrastRatio(fg.value, '#1a237e')).toBeGreaterThanOrEqual(4.5);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'contrast_adjusted',
        token: 'color.primary-foreground',
        original: '#111111',
        adjusted: fg.value,
      }),
    ]);
  });

  it('finds on<Name> foregrounds and leaves a passing one out of the theme', async () => {
    const { events, emit, log } = setup();
    const theme = await brandTheme({
      mappings: [{ token: 'primary', color: '#1a237e' }],
      kit: { color: { primary: '#0a84ff', onPrimary: '#ffffff' } },
      emit,
      log,
    });
    expect(theme).toEqual({ color: { primary: { value: '#1a237e' } } });
    expect(events).toEqual([]);
  });

  it('falls back for a foreground that cannot pass on its fill', async () => {
    const { events, emit, log } = setup();
    const theme = await brandTheme({
      mappings: [
        { token: 'primary', color: '#767676' },
        { token: 'on-primary', color: '#808080' },
      ],
      kit: { color: { primary: '#000', 'on-primary': '#abc', background: '#000000' } },
      emit,
      log,
      thresholds: { text: 5, ui: 3 },
    });
    expect(theme.color!['on-primary']).toEqual({ value: '#aabbcc', original: '#808080' });
    expect(events).toContainEqual({
      type: 'contrast_fallback',
      token: 'color.on-primary',
      original: expect.stringMatching(/^#[0-9a-f]{6}$/),
      fallback: '#aabbcc',
    });
  });

  it('computes WCAG ratios and normalises #rgb', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    expect(parseHex('#ABC')).toBe('#aabbcc');
    expect(parseHex('rgb(0,0,0)')).toBeNull();
    expect(parseHex('var(--x)')).toBeNull();
  });

  it('keeps hue and steps lightness until the pair passes', () => {
    const out = adjustLightness('#ffff00', '#ffffff', 3)!;
    expect(contrastRatio(out, '#ffffff')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(out, '#ffffff')).toBeLessThan(3.3); // first passing step, not black
    expect(adjustLightness('#808080', '#767676', 5)).toBeNull();
  });

  it('adjusts a failing pair, keeps the original, and leaves passing ones alone', async () => {
    const { events, emit, log } = setup();
    const theme = await brandTheme({
      mappings: [
        { token: 'primary', color: '#FFFF00' },
        { token: 'text', color: '#222222' },
      ],
      kit: { color: { primary: '#0a84ff', text: '#111', background: '#fff' } },
      emit,
      log,
    });
    expect(theme.color!.text).toEqual({ value: '#222222' });
    const primary = theme.color!.primary!;
    expect(primary.original).toBe('#ffff00');
    expect(contrastRatio(primary.value, '#ffffff')).toBeGreaterThanOrEqual(3);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'contrast_adjusted',
        token: 'color.primary',
        original: '#ffff00',
      }),
    ]);
  });

  it('uses the text threshold for text tokens', async () => {
    const { events, emit, log } = setup();
    const theme = await brandTheme({
      mappings: [{ token: 'text', color: '#777777' }],
      kit: { color: { text: '#111111' } },
      emit,
      log,
    });
    expect(contrastRatio(theme.color!.text!.value, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(events[0]).toMatchObject({ type: 'contrast_adjusted', ratioBefore: 4.48 });
  });

  it('falls back to a #rgb kit default as #rrggbb when no lightness passes', async () => {
    const { events, emit, log } = setup();
    const theme = await brandTheme({
      mappings: [{ token: 'primary', color: '#808080' }],
      kit: { color: { primary: '#abc', background: '#767676' } },
      emit,
      log,
      thresholds: { text: 5, ui: 5 },
    });
    expect(theme.color!.primary).toEqual({ value: '#aabbcc', original: '#808080' });
    expect(events).toEqual([
      {
        type: 'contrast_fallback',
        token: 'color.primary',
        original: '#808080',
        fallback: '#aabbcc',
      },
    ]);
  });

  it('keeps an unparseable kit default, emits no invalid event and logs no client colour', async () => {
    const { events, emit, log } = setup();
    const theme = await brandTheme({
      mappings: [{ token: 'primary', color: '#808080' }],
      kit: { color: { primary: 'var(--brand)', background: '#767676' } },
      emit,
      log,
      thresholds: { text: 5, ui: 5 },
    });
    expect(theme).toEqual({});
    expect(events).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith({ token: 'color.primary' }, expect.any(String));
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('808080');
  });
});
