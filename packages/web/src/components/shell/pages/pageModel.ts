import type { ShellPage } from '../../../store/shellStore';

/**
 * What each page in the main pane is called and says about itself (M58). The
 * empty texts are the ones the old 더 보기 line used, word for word.
 */
export interface PageInfo {
  title: string;
  /** One line under the title: what this page is for. */
  description: string;
  /** Said instead of the body when its list is known to be empty. */
  empty?: string;
}

export const PAGE_INFO: Record<ShellPage, PageInfo> = {
  new: {
    title: '새 작업 맡기기',
    description: '만들거나 고치고 싶은 일을 적어 주세요. 팀이 알아서 나눠서 해요.',
  },
  schedules: {
    title: '예약',
    description: '정해진 시각이 되면 알아서 작업 목록에 넣어요. 새로 만들 때는 새 작업에서 ‘언제 할까요’를 골라요.',
  },
  backlog: {
    title: '할 일 제안',
    description: '일이 끝난 뒤 팀이 떠올린 다음 할 일이에요. 맡길지 말지는 직접 골라요.',
    empty: '지금은 제안이 없어요. 일이 끝나면 팀이 다음에 하면 좋을 일을 남겨요.',
  },
  lessons: {
    title: '팀이 배운 것',
    description: '일하면서 스스로 쌓은 교훈이에요. 다음 작업 때 팀에게 자동으로 전달돼요.',
    empty: '아직 배운 게 없어요. 일을 끝낼 때마다 팀이 배운 걸 여기에 쌓아요.',
  },
  study: {
    title: '요즘 흐름 공부',
    description: '할 일이 없는 틈에 팀원들이 공부한 거예요. 그대로 따르지 않고 걸러서 받아들여요.',
    empty: '아직 공부한 게 없어요. 할 일이 없는 틈에 팀원들이 요즘 흐름을 공부해요.',
  },
  achievements: {
    title: '성과',
    description: '맡긴 일 목록에서 세어 본 숫자예요.',
  },
  office: {
    title: '사무실',
    description: '팀원들이 지금 뭘 하는지 한눈에 볼 수 있어요.',
  },
  phone: {
    title: '휴대폰 알림',
    description: '밤사이 일이 끝나거나 내 확인이 필요하면 휴대폰으로 알려 드려요. 무료 앱 ntfy를 써요.',
  },
};

/** The pages that have their own list to count (and so can say "empty"). */
export function emptyTextFor(page: ShellPage, count: number | null): string | null {
  return count === 0 ? (PAGE_INFO[page].empty ?? null) : null;
}
