import { getRunCaptures, runCaptureUrl } from '../../api/client';
import { captureSlots, type CaptureSlot } from './captureModel';
import { clockMinutes } from './journeyModel';
import { useLoad } from './useLoad';

/**
 * M56 ⑥ 화면 전/후: the app as it looked before the team started and after it
 * finished, side by side (stacked on a narrow screen). Only folders with a
 * preview set have captures; for every other run this renders nothing at all.
 */
export function RunCaptures({ runId, ongoing, tick }: { runId: string | null; ongoing: boolean; tick: number }) {
  const [load] = useLoad(runId ? () => getRunCaptures(runId) : null, runId ?? '', tick);
  if (!runId || load.status !== 'ready') return null;
  const slots = captureSlots(load.data, ongoing);
  if (slots.length === 0) return null;
  return <CaptureGrid runId={runId} slots={slots} />;
}

/**
 * The before/after pair itself. Split out so a caller that already knows the
 * slots (the task pane decides whether to show the 화면 전후 tab from them)
 * does not fetch them a second time.
 */
export function CaptureGrid({ runId, slots }: { runId: string; slots: CaptureSlot[] }) {
  return (
    <section className="panel p-3" aria-labelledby="captures-title">
      <h3 id="captures-title" className="mb-2 text-[13px] font-bold" style={{ color: 'var(--text-1)' }}>
        화면 전/후
      </h3>
      <div className="grid gap-3 sm:grid-cols-2">
        {slots.map((slot) => (
          <figure key={slot.kind} className="m-0 flex min-w-0 flex-col gap-1.5">
            <figcaption className="flex items-baseline gap-2 text-[13px]" style={{ color: 'var(--text-2)' }}>
              <span className="font-bold">{slot.label}</span>
              {slot.capture && (
                <span className="nums" style={{ color: 'var(--text-3)' }}>
                  {clockMinutes(slot.capture.capturedAt)}
                </span>
              )}
            </figcaption>
            {slot.capture ? (
              <a
                href={runCaptureUrl(runId, slot.kind, slot.capture.capturedAt)}
                target="_blank"
                rel="noopener noreferrer"
                className="block overflow-hidden"
                style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--line)' }}
              >
                <img
                  src={runCaptureUrl(runId, slot.kind, slot.capture.capturedAt)}
                  alt={`${slot.label} 화면`}
                  loading="lazy"
                  width={1280}
                  height={800}
                  className="block h-auto w-full"
                  style={{ background: 'var(--surface-2)' }}
                />
                <span className="sr-only">(크게 보기, 새 창에서 열려요)</span>
              </a>
            ) : (
              <div
                className="flex aspect-[16/10] items-center justify-center text-[13px]"
                style={{ borderRadius: 'var(--r-sm)', border: '1px dashed var(--line-strong)', color: 'var(--text-3)' }}
              >
                {slot.emptyText}
              </div>
            )}
          </figure>
        ))}
      </div>
    </section>
  );
}
