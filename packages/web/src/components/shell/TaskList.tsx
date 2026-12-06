import { TaskQueue } from '../TaskQueue';

/** Second column (M58): placeholder — the old queue until the list is built. */
export function TaskList() {
  return (
    <div className="p-3">
      <TaskQueue />
    </div>
  );
}
