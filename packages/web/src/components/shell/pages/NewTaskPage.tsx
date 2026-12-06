import { TaskComposer } from '../../taskQueue/TaskComposer';
import { PageFrame } from './PageFrame';

/**
 * 새 작업 맡기기 — the page the main pane shows when nothing else is chosen.
 * `autoFocus`: the owner asked for it (menu button or the `n` key), so the
 * cursor goes straight into the box; when it is merely what is on screen at
 * start, it does not steal the keyboard from the list's j/k keys.
 */
export function NewTaskPage({ autoFocus }: { autoFocus: boolean }) {
  return (
    <PageFrame page="new" quiet>
      <TaskComposer autoFocus={autoFocus} />
    </PageFrame>
  );
}
