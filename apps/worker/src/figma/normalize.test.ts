import type { FigmaNode } from '@page-flow/shared';
import { describe, expect, it } from 'vitest';
import { mainFrame, selectSections } from './normalize.js';

const node = (
  id: string,
  type: string,
  [x, y, width, height]: number[],
  children: FigmaNode[] = [],
): FigmaNode =>
  ({ id, name: id, type, absoluteBoundingBox: { x, y, width, height }, children }) as FigmaNode;

describe('mainFrame', () => {
  it('picks the largest frame on a page, looking inside sections', () => {
    const sheet = node(
      '1:1',
      'SECTION',
      [0, 0, 400, 1700],
      [node('1:2', 'FRAME', [0, 0, 300, 1200])],
    );
    const landing = node('1:3', 'FRAME', [600, 0, 1440, 4296]);
    const page = node(
      '0:1',
      'CANVAS',
      [0, 0, 0, 0],
      [sheet, node('1:4', 'SECTION', [600, 0, 1640, 4496], [landing])],
    );
    expect(mainFrame(page)?.id).toBe('1:3');
  });

  it('is null for a page without a frame', () => {
    expect(
      mainFrame(node('0:1', 'CANVAS', [0, 0, 0, 0], [node('1:1', 'TEXT', [0, 0, 10, 10])])),
    ).toBeNull();
  });
});

describe('selectSections', () => {
  it('reads through a main wrapper that holds most of the page', () => {
    const main = node(
      '2:0',
      'FRAME',
      [0, 100, 1440, 3000],
      [node('2:1', 'FRAME', [0, 100, 1440, 1000]), node('2:2', 'FRAME', [0, 1100, 1440, 2000])],
    );
    const page = node(
      '1:0',
      'FRAME',
      [0, 0, 1440, 3200],
      [node('3:0', 'FRAME', [0, 0, 1440, 100]), main, node('4:0', 'FRAME', [0, 3100, 1440, 100])],
    );
    expect(selectSections(page).map((s) => s.id)).toEqual(['3:0', '2:1', '2:2', '4:0']);
  });

  it('keeps a tall section whose only child is its content', () => {
    const hero = node(
      '2:0',
      'FRAME',
      [0, 0, 1440, 2000],
      [node('2:1', 'FRAME', [0, 0, 1440, 2000])],
    );
    const page = node(
      '1:0',
      'FRAME',
      [0, 0, 1440, 2100],
      [hero, node('3:0', 'FRAME', [0, 2000, 1440, 100])],
    );
    expect(selectSections(page).map((s) => s.id)).toEqual(['2:0', '3:0']);
  });
});
