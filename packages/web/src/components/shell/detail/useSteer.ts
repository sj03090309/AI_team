import { useMemo, useState } from 'react';
import type { SteerNote } from '@aiteam/shared';
import { getSteerNotes, steerRun } from '../../../api/client';
import { useJourneyStore } from '../../../store/journeyStore';
import { plainError, upsertNote } from '../../journey/journeyModel';
import { useLoad } from '../../journey/useLoad';

/**
 * The notes the owner has sent to this run's team, and sending a new one.
 * A note is handed to the next stage that starts — never pushed into the stage
 * already running — so each note carries where it ended up (`steerView`).
 * What the bottom input and the 진행 tab both read, fetched once here.
 */
export function useSteer(runId: string | null, tick: number) {
  const [fetched, reload] = useLoad(runId ? () => getSteerNotes(runId) : null, runId ?? '', tick);
  /** Live: stage that took a note, by note id, as the socket reported it. */
  const consumed = useJourneyStore((s) => s.steerConsumed);
  const [sent, setSent] = useState<SteerNote[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const notes = useMemo(
    () => (fetched.status === 'ready' ? fetched.data : []).reduce(upsertNote, sent),
    [fetched, sent],
  );

  /** True when the note went through (the box can clear itself). */
  async function send(text: string): Promise<boolean> {
    const body = text.trim();
    if (!runId || !body || busy) return false;
    setBusy(true);
    setError(null);
    try {
      const note = await steerRun(runId, body);
      setSent((prev) => upsertNote(prev, note));
      return true;
    } catch (err) {
      setError(plainError(err instanceof Error ? err.message : null));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return { notes, consumed, fetched, reload, busy, error, send };
}
