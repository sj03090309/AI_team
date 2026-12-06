import { useEffect } from 'react';
import { useJourneyStore } from '../../store/journeyStore';
import { useRunStore } from '../../store/runStore';
import { openPage, useShell } from '../../store/shellStore';
import { TaskDetail } from './detail/TaskDetail';
import { InfoPage } from './pages/InfoPage';
import { NewTaskPage } from './pages/NewTaskPage';

/**
 * The main column (M58). A page, if one is chosen; else the open task; else the
 * new-task page — what you see when nothing is selected.
 */
export function MainPane() {
  const taskId = useJourneyStore((s) => s.openTaskId);
  const page = useShell((s) => s.page);
  const taskDraft = useRunStore((s) => s.taskDraft);

  // An idea that needs a folder (할 일 제안) is handed to the new-task form
  // through taskDraft. If that form is not on screen, bring it up — otherwise
  // the button would seem to do nothing.
  const composerShown = page === 'new' || (page === null && taskId === null);
  useEffect(() => {
    if (taskDraft != null && !composerShown) openPage('new');
  }, [taskDraft, composerShown]);

  if (page === 'new') return <NewTaskPage autoFocus />;
  if (page) return <InfoPage page={page} />;
  if (taskId) return <TaskDetail key={taskId} taskId={taskId} />;
  return <NewTaskPage autoFocus={false} />;
}
