import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  clampStaff,
  COLUMN_LIMITS,
  defaultWidths,
  fitWidths,
  layoutOf,
  MAIN_MIN,
  parseSaved,
  resizeColumn,
} from '../src/components/shell/columns';

describe('column widths the owner drags', () => {
  test('nothing saved: the widths the layout always had', () => {
    assert.deepEqual(fitWidths({}, 1700), { nav: 216, list: 340, side: 340 });
    assert.deepEqual(fitWidths({}, 1440), { nav: 208, list: 300, side: 320 });
    assert.deepEqual(fitWidths({}, 1200), defaultWidths(1200));
  });

  test('a saved width is kept, within its limits', () => {
    assert.equal(fitWidths({ list: 480 }, 1700).list, 480);
    assert.equal(fitWidths({ list: 10 }, 1700).list, COLUMN_LIMITS.list.min);
    assert.equal(fitWidths({ side: 9999 }, 2400).side, COLUMN_LIMITS.side.max);
  });

  test('a window too narrow for what was saved: the list gives way first, the main column keeps its room', () => {
    const w = fitWidths({ nav: 300, list: 600, side: 600 }, 1440);
    assert.ok(w.nav + w.list + w.side + MAIN_MIN <= 1440);
    assert.equal(w.list, COLUMN_LIMITS.list.min);
  });

  test('with the right column as a drawer it does not count against the main column', () => {
    const w = fitWidths({ list: 600, side: 600 }, 1200);
    assert.equal(w.side, 600);
    assert.ok(w.nav + w.list + MAIN_MIN <= 1200);
  });

  test('dragging stops where the main column would get too narrow', () => {
    const start = fitWidths({}, 1440);
    const w = resizeColumn(start, 'list', 2000, 1440);
    assert.equal(w.nav + w.list + w.side + MAIN_MIN, 1440);
    assert.equal(resizeColumn(start, 'side', 0, 1440).side, COLUMN_LIMITS.side.min);
  });

  test('layouts by window width', () => {
    assert.equal(layoutOf(1360), 'wide');
    assert.equal(layoutOf(1359), 'drawer');
    assert.equal(layoutOf(1023), 'stacked');
  });

  test('a broken saved entry is ignored, numbers survive', () => {
    assert.deepEqual(parseSaved(null), {});
    assert.deepEqual(parseSaved('{oops'), {});
    assert.deepEqual(parseSaved('{"list":420,"side":"wide","staff":35}'), { list: 420, staff: 35 });
  });

  test('the team part of the right column stays between 12% and 80%', () => {
    assert.equal(clampStaff(5), 12);
    assert.equal(clampStaff(95), 80);
    assert.equal(clampStaff(33.333), 33.3);
  });
});
