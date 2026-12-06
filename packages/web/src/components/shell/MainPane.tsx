import { useJourneyStore } from '../../store/journeyStore';
import { useShell } from '../../store/shellStore';

/** Main column (M58): placeholder until the detail and pages are built. */
export function MainPane() {
  const taskId = useJourneyStore((s) => s.openTaskId);
  const page = useShell((s) => s.page);
  return (
    <div className="p-8" style={{ color: 'var(--text-3)' }}>
      {taskId ? `작업 ${taskId}` : page ? `페이지 ${page}` : '작업을 고르세요'}
    </div>
  );
}
