import { useCallback, useEffect, useRef, useState } from 'react';
import { plainError } from './journeyModel';

export type Load<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: T };

/**
 * Fetches once per `key` and again whenever `tick` changes, without blanking
 * the screen: a refetch keeps showing what it had, and a refetch that fails
 * leaves the old data up instead of replacing it with an error. Only the first
 * fetch for a key can end in 'error'. `reload` retries by hand.
 *
 * `load` = null means "nothing to fetch yet" (e.g. the task has no run).
 */
export function useLoad<T>(load: (() => Promise<T>) | null, key: string, tick: number) {
  const [state, setState] = useState<{ key: string; load: Load<T> }>({ key, load: { status: 'loading' } });
  const [retry, setRetry] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const hasLoad = load !== null;

  useEffect(() => {
    const fn = loadRef.current;
    if (!fn) return;
    let cancelled = false;
    fn().then(
      (data) => {
        if (!cancelled) setState({ key, load: { status: 'ready', data } });
      },
      (err: unknown) => {
        if (cancelled) return;
        setState((prev) =>
          prev.key === key && prev.load.status === 'ready'
            ? prev
            : { key, load: { status: 'error', message: plainError(err instanceof Error ? err.message : '') } },
        );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key, tick, retry, hasLoad]);

  const reload = useCallback(() => {
    setState((prev) => (prev.load.status === 'error' ? { key: prev.key, load: { status: 'loading' } } : prev));
    setRetry((n) => n + 1);
  }, []);

  // Data fetched for another key is not this key's data.
  const current: Load<T> = state.key === key ? state.load : { status: 'loading' };
  return [current, reload] as const;
}
