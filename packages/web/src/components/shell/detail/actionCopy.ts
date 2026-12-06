import type { TaskAction } from './taskDetailModel';

/**
 * What each task button says, while it works, and what it explains on hover
 * or under its menu line. Same words the old row buttons used, so nothing the
 * owner already knows changes name.
 */
export interface ActionCopy {
  label: string;
  /** Shown on the button while its request is in flight. */
  busyLabel: string;
  /** One plain sentence: what pressing it does. */
  hint: string;
}

export const ACTION_COPY: Record<TaskAction, ActionCopy> = {
  cancel: {
    label: '그만두기',
    busyLabel: '멈추는 중…',
    hint: '하던 일을 멈춰요. 지금까지 만든 파일은 그대로 남아요.',
  },
  retry: {
    label: '다시 시도',
    busyLabel: '다시 넣는 중…',
    hint: '멈춘 지점부터 이어서 다시 해요. 이미 끝난 단계는 건너뛰지만 사용량을 써요.',
  },
  accept: {
    label: '받아들이기',
    busyLabel: '처리하는 중…',
    hint: '팀장의 지적을 확인했고, 이대로 끝난 걸로 할게요.',
  },
  merge: {
    label: '이대로 반영하기',
    busyLabel: '반영 중…',
    hint: '확인한 변경 내용을 진짜 프로젝트에 합쳐요.',
  },
  mergeLocal: {
    label: '내 폴더에 반영',
    busyLabel: '반영 중…',
    hint: '따로 작업 공간에서 만든 결과를 내 폴더(지금 가지)에 합쳐요. 누르면 무엇이 바뀌는지 먼저 보여 줘요.',
  },
  bump: {
    label: '먼저 하기',
    busyLabel: '옮기는 중…',
    hint: '기다리는 다른 일보다 먼저 하게 해요.',
  },
  edit: {
    label: '요청 고치기',
    busyLabel: '고치는 중…',
    hint: '아직 시작 전이라 내용을 고칠 수 있어요.',
  },
  removeFromList: {
    label: '목록에서 지우기',
    busyLabel: '지우는 중…',
    hint: '이 목록에서만 지워요. 만들어진 파일은 그대로 남아요.',
  },
  deleteWorkspace: {
    label: '결과물 삭제',
    busyLabel: '지우는 중…',
    hint: '만들어진 폴더를 통째로 휴지통으로 보내요.',
  },
};
