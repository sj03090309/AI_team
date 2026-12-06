import type { ReactNode } from 'react';
import type { ShellPage } from '../../../store/shellStore';
import { Achievements } from '../../Achievements';
import { Backlog } from '../../Backlog';
import { PhoneNotify } from '../../PhoneNotify';
import { TeamLearning } from '../../TeamLearning';
import { TeamStudy } from '../../TeamStudy';
import { Schedules } from '../../schedules/Schedules';
import { OfficeDrawer } from '../../term/OfficeDrawer';
import { useMoreCounts } from '../../term/useMoreCounts';
import { PageFrame } from './PageFrame';
import { emptyTextFor } from './pageModel';

type InfoPageKey = Exclude<ShellPage, 'new'>;

function Note({ children, onlyChild = false }: { children: ReactNode; onlyChild?: boolean }) {
  return (
    <p
      // `only:block`: drawn only when the list above it drew nothing at all.
      className={`panel px-4 py-6 text-[14px] leading-relaxed ${onlyChild ? 'hidden only:block' : ''}`}
      style={{ color: 'var(--text-3)' }}
    >
      {children}
    </p>
  );
}

/**
 * The three list pages. Their lists draw nothing while empty or still loading,
 * so the count (read from the same endpoint) decides which words to say: the
 * page's own empty text once the list is known to be empty, a "loading, or
 * try again later" line while it is not known.
 */
function ListPage({ page, count, children }: { page: InfoPageKey; count: number | null; children: ReactNode }) {
  const empty = emptyTextFor(page, count);
  if (empty) return <Note>{empty}</Note>;
  return (
    <div className="min-w-0">
      {children}
      <Note onlyChild>목록을 불러오는 중이에요. 계속 비어 있으면 잠시 뒤에 다시 열어 보세요.</Note>
    </div>
  );
}

function PageBody({ page }: { page: InfoPageKey }) {
  const counts = useMoreCounts();
  switch (page) {
    case 'schedules':
      return <Schedules embedded />;
    case 'backlog':
      return (
        <ListPage page={page} count={counts.backlog}>
          <Backlog embedded />
        </ListPage>
      );
    case 'lessons':
      return (
        <ListPage page={page} count={counts.lessons}>
          <TeamLearning defaultOpen embedded />
        </ListPage>
      );
    case 'study':
      return (
        <ListPage page={page} count={counts.study}>
          <TeamStudy defaultOpen embedded />
        </ListPage>
      );
    case 'achievements':
      return <Achievements embedded />;
    case 'phone':
      return <PhoneNotify embedded />;
    case 'office':
      return <OfficeDrawer embedded />;
  }
}

/** Every page of the main pane except the new-task one: a frame and the body that already existed. */
export function InfoPage({ page }: { page: InfoPageKey }) {
  return (
    <PageFrame page={page}>
      <PageBody page={page} />
    </PageFrame>
  );
}
