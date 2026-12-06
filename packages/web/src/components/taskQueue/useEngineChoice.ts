import { useEffect, useState } from 'react';
import type { TaskEngine } from '@aiteam/shared';
import { getEngines, type EngineStatus } from '../../api/client';
import { LAST_ENGINE_KEY, rememberedEngine } from './taskQueueModel';

/**
 * Which coding agent does this task (M51), plus whether each one is installed
 * and logged in. `recheck` asks the server to look again instead of serving
 * its cached answer.
 */
export function useEngineChoice() {
  const [engine, setEngine] = useState<TaskEngine>(rememberedEngine);
  const [engines, setEngines] = useState<Record<TaskEngine, EngineStatus> | null>(null);
  const [checkingEngine, setCheckingEngine] = useState(true);
  const [engineCheck, setEngineCheck] = useState(0);
  const [engineError, setEngineError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setCheckingEngine(true);
    setEngineError(null);
    getEngines(engineCheck > 0)
      .then((e) => {
        if (!cancelled) setEngines(e);
      })
      .catch(() => {
        if (cancelled) return;
        setEngines(null);
        setEngineError('AI 로그인 상태를 가져오지 못했어요. aiteam이 켜져 있는지 확인한 뒤 다시 시도해 주세요.');
      })
      .finally(() => {
        if (!cancelled) setCheckingEngine(false);
      });
    return () => {
      cancelled = true;
    };
  }, [engineCheck]);
  function pickEngine(next: TaskEngine) {
    setEngine(next);
    try {
      localStorage.setItem(LAST_ENGINE_KEY, next);
    } catch {
      /* a convenience only */
    }
  }
  const recheck = () => setEngineCheck((n) => n + 1);
  return { engine, pickEngine, engines, checkingEngine, engineError, recheck };
}
