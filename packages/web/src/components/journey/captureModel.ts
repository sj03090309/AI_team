import { CAPTURE_KINDS, type CaptureKind, type RunCapture } from '@aiteam/shared';

/*
 * M56 ⑥ 화면 전/후 — which image goes where. Pure, for the tests.
 */

export const CAPTURE_LABEL: Record<CaptureKind, string> = {
  before: '작업 전',
  after: '작업 후',
};

export interface CaptureSlot {
  kind: CaptureKind;
  label: string;
  /** The capture, or null when that side was not (or not yet) taken. */
  capture: RunCapture | null;
  /** What to show in an empty slot. */
  emptyText: string;
}

/**
 * Both slots, before first — or [] when the run has no captures at all, so the
 * section is simply not there for folders without a preview.
 */
export function captureSlots(captures: readonly RunCapture[] | undefined, ongoing: boolean): CaptureSlot[] {
  if (!captures || captures.length === 0) return [];
  return CAPTURE_KINDS.map((kind) => ({
    kind,
    label: CAPTURE_LABEL[kind],
    capture: captures.find((c) => c.kind === kind) ?? null,
    emptyText: kind === 'after' && ongoing ? '작업이 끝나면 찍어요' : '찍지 못했어요',
  }));
}
