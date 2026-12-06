import type { Accessory } from '../PixelAgent';
import type { IntentKind } from './officeSim';

const PAPER = '#e6eaf4';

/**
 * Small props/gestures for whatever the character is doing right now — a mug
 * that periodically lifts for a sip, a marker at the whiteboard, a watering
 * can that pours, or the deliverable carried during a hand-off.
 */
export function activityOverlay(kind: IntentKind, actFrame: number, moving: boolean): Accessory {
  if (moving) {
    return kind === 'handoff'
      ? [
          { x: 12, y: 11, c: PAPER },
          { x: 13, y: 11, c: PAPER },
          { x: 12, y: 12, c: '#c3cade' },
          { x: 13, y: 12, c: PAPER },
        ]
      : [];
  }
  switch (kind) {
    case 'coffee': {
      const sipping = actFrame % 26 < 8;
      return sipping
        ? [
            { x: 10, y: 6, c: '#e7ecf7' },
            { x: 10, y: 5, c: '#8f5a3c' },
          ]
        : [
            { x: 13, y: 11, c: '#e7ecf7' },
            { x: 13, y: 10, c: '#8f5a3c' },
          ];
    }
    case 'board': {
      const up = actFrame % 18 < 9;
      const y = up ? 7 : 8;
      return [
        { x: 13, y, c: '#eec6a0' },
        { x: 14, y: y - 1, c: '#c96f4a' },
      ];
    }
    case 'plant': {
      const can: Accessory = [
        { x: 12, y: 10, c: '#8fb6d8' },
        { x: 13, y: 10, c: '#8fb6d8' },
        { x: 13, y: 11, c: '#7aa3c6' },
      ];
      return actFrame % 24 < 12
        ? [...can, { x: 14, y: 12, c: '#9fd0ee' }, { x: 14, y: 13, c: '#9fd0ee' }]
        : can;
    }
    case 'sip': {
      // own desk mug: mostly resting, lifted for a slow sip now and then
      const sipping = actFrame % 34 < 7;
      return sipping
        ? [
            { x: 10, y: 6, c: '#dfe4f0' },
            { x: 10, y: 5, c: '#8f5a3c' },
          ]
        : [{ x: 12, y: 11, c: '#dfe4f0' }];
    }
    case 'stretch': {
      // both arms up over the head, alternating a pixel of reach
      const up = actFrame % 16 < 8 ? 0 : 1;
      return [
        { x: 4, y: 3 - up, c: '#eec6a0' },
        { x: 4, y: 4 - up, c: '#eec6a0' },
        { x: 11, y: 3 - up, c: '#eec6a0' },
        { x: 11, y: 4 - up, c: '#eec6a0' },
      ];
    }
    case 'phone': {
      // small screen glow near the lap, flickering as they scroll
      const bright = actFrame % 10 < 5;
      return [
        { x: 11, y: 11, c: '#1c2030' },
        { x: 11, y: 10, c: bright ? '#9fd0ee' : '#6f9fc0' },
      ];
    }
    case 'read': {
      // a held sheet of paper, tilting slightly as pages turn
      const turn = actFrame % 40 < 4;
      return [
        { x: 11, y: 9, c: PAPER },
        { x: 12, y: 9, c: turn ? '#c3cade' : PAPER },
        { x: 11, y: 10, c: PAPER },
        { x: 12, y: 10, c: PAPER },
      ];
    }
    default:
      return [];
  }
}
