/**
 * What the demo's teammates "wrote". All of it is made up for the demo —
 * generic example projects, no real names or paths.
 */

// --- The run that is going on when the page opens (할 일 앱 · 마감일) -------

export const LIVE = {
  title: '할 일에 마감일과 알림 넣기',
  prompt: '할 일마다 마감일을 정할 수 있게 하고, 마감이 하루 남으면 화면 위쪽에 작게 알려줘',
  steerText: '알림은 너무 요란하지 않게, 화면 위쪽에 작게 보여줘',

  plan: `## 무엇을 만들까요
할 일마다 **마감일**을 정할 수 있게 하고, 마감이 하루 남으면 화면 위쪽에 작게 알려줘요.

## 이렇게 동작해요
- 할 일을 적을 때 날짜를 고를 수 있어요. 안 고르면 지금처럼 마감 없이 둬요.
- 목록의 각 줄 오른쪽에 "내일까지", "3일 남음" 같은 글씨가 붙어요.
- 마감이 하루 이내로 남은 일이 있으면 화면 맨 위에 한 줄로 알려줘요.
- 이미 끝낸 할 일은 마감이 지나도 알리지 않아요.

## 건드릴 곳
| 파일 | 하는 일 |
| --- | --- |
| \`src/types.ts\` | 할 일에 마감일 항목을 더해요 |
| \`src/lib/deadline.ts\` | 남은 시간을 계산해요 (새 파일) |
| \`src/store/todos.ts\` | 마감일 저장·불러오기 |
| \`src/components/TodoItem.tsx\` | 줄 오른쪽에 남은 날짜 표시 |

## 끝났다고 볼 기준
- 마감일 없는 예전 할 일이 그대로 보여요.
- 마감이 지난 일은 빨간 글씨와 "지났어요"라는 말이 같이 나와요.
- 새로고침해도 마감일이 남아 있어요.`,

  design: `## 화면 모양
- 각 줄 맨 오른쪽에 작은 알약 모양 표시를 붙여요 (\`DeadlineBadge\`).
- 평소엔 회색, 하루 남으면 노랑, 지나면 빨강. 색만으로 알리지 않고 글씨("내일까지", "지났어요")도 같이 써요.
- 맨 위 알림 띠는 높이 32px, 한 줄이고 닫기 버튼이 있어요.

## 상태
- 마감 없음: 아무것도 보이지 않아요.
- 여유 있음 (3일 이상): 회색 "3일 남음"
- 하루 이내: 노랑 "내일까지"와 위쪽 띠 알림
- 지남: 빨강 "지났어요"
- 끝낸 일: 표시 없음 (취소선만)

## 좁은 화면
- 폭 375px에서는 제목이 두 줄까지 줄바꿈되고, 알약은 제목 아래로 내려가요.
- 알림 띠는 글씨가 길면 줄여서 보여줘요.`,

  diffSummary:
    '마감일 계산 도우미(`deadline.ts`)와 화면 표시를 만들었어요. 저장되는 데이터에는 마감일 항목 하나만 더했고, 예전 할 일은 그대로 열려요.',
  diffFiles: [
    'src/types.ts',
    'src/lib/deadline.ts',
    'src/store/todos.ts',
    'src/components/TodoItem.tsx',
    'src/components/DeadlineBadge.tsx',
  ],
  diffPatch: `diff --git a/src/lib/deadline.ts b/src/lib/deadline.ts
new file mode 100644
index 0000000..4c1e9a2
--- /dev/null
+++ b/src/lib/deadline.ts
@@ -0,0 +1,18 @@
+const DAY_MS = 24 * 60 * 60 * 1000;
+
+export type DeadlineState = 'none' | 'later' | 'soon' | 'overdue';
+
+export function deadlineState(dueAt: string | null, now = Date.now()): DeadlineState {
+  if (!dueAt) return 'none';
+  const left = new Date(dueAt).getTime() - now;
+  if (left < 0) return 'overdue';
+  if (left <= DAY_MS) return 'soon';
+  return 'later';
+}
+
+export function deadlineLabel(dueAt: string, now = Date.now()): string {
+  const left = new Date(dueAt).getTime() - now;
+  if (left < 0) return '지났어요';
+  if (left <= DAY_MS) return '내일까지';
+  return \`\${Math.ceil(left / DAY_MS)}일 남음\`;
+}
diff --git a/src/types.ts b/src/types.ts
index 8a03f1d..b52c7e0 100644
--- a/src/types.ts
+++ b/src/types.ts
@@ -3,5 +3,6 @@ export interface Todo {
   id: string;
   text: string;
   done: boolean;
+  dueAt: string | null;
 }
diff --git a/src/components/TodoItem.tsx b/src/components/TodoItem.tsx
index 61d7c3a..e0f48b9 100644
--- a/src/components/TodoItem.tsx
+++ b/src/components/TodoItem.tsx
@@ -14,6 +14,9 @@ export function TodoItem({ todo, onToggle }: Props) {
       <span className={todo.done ? 'line-through' : ''}>{todo.text}</span>
+      {todo.dueAt && !todo.done && (
+        <DeadlineBadge dueAt={todo.dueAt} />
+      )}
     </li>
   );
 }`,

  testSummary: `## 결과
- 새로 만든 테스트 6개가 모두 통과했어요. (전체 24개 중 24개 통과)
- 마감이 정확히 24시간 남은 경계, 마감이 없는 예전 할 일, 이미 끝낸 할 일을 따로 확인했어요.
- 빌드도 오류 없이 끝났어요.`,

  review: `## 판정: 승인
핵심 근거: 마감일이 없는 예전 데이터도 그대로 열리고, 남은 시간 계산은 경계값(정확히 24시간)까지 테스트가 있어요.

## 참고
- 알림 띠를 닫은 기록은 저장하지 않아요. 새로고침하면 다시 떠요 (의도한 동작이에요).
- 시간대가 다른 곳에서 열면 "내일까지"가 하루 어긋날 수 있어요. 다음에 손보면 좋아요.`,
} as const;

// --- 계획 승인을 기다리는 일 (레시피 앱 · 장보기 목록) --------------------------

export const PLAN_APPROVAL = {
  title: '레시피로 장보기 목록 만들기',
  prompt: '레시피를 고르면 필요한 재료를 모아서 장보기 목록으로 만들어줘',
  plan: `## 한 줄 요약
레시피를 여러 개 고르면, 필요한 재료를 하나로 합쳐서 **장보기 목록**으로 만들어줘요.

## 지금 상태
- 레시피 카드 목록 화면은 이미 있어요 (\`src/components/RecipeCard.tsx\`).
- 레시피마다 재료가 \`ingredients\` 목록으로 저장돼 있어요.

## 만들 것
1. 카드마다 "장보기에 담기" 버튼
2. 화면 오른쪽(좁은 화면에서는 아래)에 장보기 목록 칸
3. 같은 재료는 하나로 합치기. 예) 양파 1개 + 양파 2개 → 양파 3개
4. 다 산 재료는 체크해서 지우기, 목록은 새로고침해도 남기기

## 합치는 규칙
| 상황 | 이렇게 해요 |
| --- | --- |
| 이름과 단위가 같아요 | 수량을 더해요 (양파 1개 + 2개 = 3개) |
| 이름은 같고 단위가 달라요 | 합치지 않고 두 줄로 둬요 |
| 이름이 조금 달라요 (대파 / 파) | 합치지 않아요. 나중에 따로 정해요 |

## 건드릴 곳
- \`src/components/RecipeCard.tsx\`: 담기 버튼
- \`src/components/ShoppingList.tsx\`: 장보기 목록 칸 (새 파일)
- \`src/lib/mergeIngredients.ts\`: 재료 합치기 (새 파일)
- \`src/store/shopping.ts\`: 목록 저장

## 하지 않을 것
- 가격 계산, 마트 연결, 로그인

## 확인하고 싶은 것
- 단위가 다른 재료(예: 우유 1컵 / 200ml)를 지금은 합치지 않는데, 괜찮을까요?
- 장보기 목록은 이 기기에만 남겨도 될까요?`,
} as const;

// --- 봐달라고 한 일 (쇼핑몰 서버 · 가격 거르기) ---------------------------------

export const NEEDS_REVIEW = {
  title: '상품 검색에 가격 범위 넣기',
  prompt: '상품 검색에 최소·최대 가격으로 거르는 기능을 넣어줘',
  reasonGist: '핵심 근거: 가격에 음수나 글자를 넣으면 서버가 그대로 받아서 오류가 나요. 입력 검사를 넣어야 해요.',
  review: `## 판정: 조건부 승인
핵심 근거: 가격에 음수나 글자를 넣으면 서버가 그대로 받아서 오류가 나요. 입력 검사를 넣어야 해요.

## 지적 사항
- \`minPrice\`가 \`maxPrice\`보다 크면 빈 목록 대신 "범위가 거꾸로예요"라고 알려줘야 해요.
- 가격 조건이 없는 예전 요청은 잘 동작해요.

## 잘한 점
- 거르는 부분을 따로 함수로 빼서 테스트하기 쉬워요.`,
} as const;

// --- 실패한 일 (습관 앱 · 주간 그래프) ----------------------------------------

export const FAILED = {
  title: '주간 달성률 그래프 보여주기',
  prompt: '습관 달성률을 주간 그래프로 보여줘',
  reason: '테스트 담당 차례에서 오류가 나서 멈췄어요 · 주간 그래프 테스트 3개가 고쳐 본 뒤에도 계속 실패해요',
  testSummary: `## 결과
- 전체 18개 중 15개 통과, 3개 실패
- 실패: 일요일 시작 주와 월요일 시작 주에서 막대 개수가 다르게 나와요.
- 한 번 고쳐 봤지만 같은 3개가 그대로 실패했어요.`,
} as const;

// --- 완성된 일들의 짧은 글 ---------------------------------------------------

export const SHORT = {
  todoCheckPlan: `## 무엇을 만들까요
할 일을 누르면 **취소선**이 그어지고 흐리게 보이게 해요. 다시 누르면 되돌아와요.

## 끝났다고 볼 기준
- 새로고침해도 체크 상태가 남아요.
- 키보드(스페이스)로도 체크할 수 있어요.`,
  todoCheckReview: `## 판정: 승인
핵심 근거: 체크 상태가 저장되고, 키보드로도 눌려요.`,
  todoDarkPlan: `## 무엇을 만들까요
화면 오른쪽 위 버튼으로 **어두운 화면**과 밝은 화면을 바꿔요. 고른 값은 기억해요.

## 끝났다고 볼 기준
- 처음 열 때는 기기 설정을 따라가요.
- 글자와 배경의 밝기 차이가 읽기 편한 수준이에요.`,
  todoDarkDesign: `## 화면 모양
- 배경은 아주 어두운 회색, 글씨는 밝은 회색으로 정했어요.
- 버튼은 해 모양과 달 모양 아이콘에 "어두운 화면으로" 같은 글씨도 같이 둬요.`,
  todoDarkReview: `## 판정: 승인
핵심 근거: 모든 화면에서 글자와 배경의 밝기 차이가 충분하고, 고른 값이 새로고침 뒤에도 남아요.`,
  blogReadPlan: `## 무엇을 만들까요
글 제목 아래에 "읽는 데 약 3분"처럼 걸리는 시간을 보여줘요. 1분에 500자 기준으로 계산해요.`,
  blogReadReview: `## 판정: 승인
핵심 근거: 아주 짧은 글은 "1분 이내"로 나오고, 계산 부분에 테스트가 있어요.`,
  shopListPlan: `## 무엇을 만들까요
상품을 목록으로 내려주는 주소(\`GET /products\`)를 만들어요.

## 끝났다고 볼 기준
- 이름, 가격, 사진 주소가 들어 있어요.
- 상품이 없으면 빈 목록을 돌려줘요 (오류가 아니에요).`,
  shopListTest: `## 결과
- 새 테스트 9개가 모두 통과했어요.
- 상품이 하나도 없을 때와 천 개일 때를 확인했어요.`,
  shopListReview: `## 판정: 승인
핵심 근거: 빈 목록과 큰 목록 모두 제대로 동작하고, 응답 모양이 문서와 같아요.`,
  recipeCardsPlan: `## 무엇을 만들까요
레시피를 사진 있는 **카드**로 목록에 보여줘요. 한 줄에 화면 폭만큼 카드를 채워요.`,
  recipeCardsReview: `## 판정: 승인
핵심 근거: 제목이 길어도 카드를 밀어내지 않고, 사진이 없는 레시피도 깨지지 않아요.`,
} as const;

// --- 팀 지식 ------------------------------------------------------------------

export const LESSONS = [
  {
    text: '화면에 새 글씨를 넣을 때는 폭 375px에서 줄바꿈을 먼저 확인한다.',
    source: 'frontend',
    hits: 3,
    roles: ['frontend', 'designer'],
    workspace: null,
  },
  {
    text: '저장된 데이터에 항목을 더하면, 항목이 없는 예전 데이터도 열리는지 테스트로 확인한다.',
    source: 'qa',
    hits: 2,
    roles: ['backend', 'qa'],
    workspace: '/demo/todo-app',
  },
  {
    text: '서버가 받는 숫자는 음수·글자·빈 값을 먼저 걸러낸다.',
    source: 'techlead',
    hits: 2,
    roles: ['backend'],
    workspace: '/demo/shop-api',
  },
  {
    text: '주(週)가 걸린 계산은 시작 요일을 하나로 정해 두고 테스트에 적는다.',
    source: 'qa',
    hits: 1,
    roles: ['qa', 'frontend'],
    workspace: '/demo/habit-tracker',
  },
  {
    text: '계획 단계에서 모호한 점은 만들기 전에 질문으로 남긴다.',
    source: 'pm',
    hits: 1,
    roles: ['pm'],
    workspace: null,
  },
] as const;

export const TRENDS = [
  {
    role: 'pm',
    notes: [
      {
        text: '요구사항을 "무엇을 / 하지 않을 것 / 확인할 것" 세 칸으로 적는 방식이 퍼지고 있어요.',
        stance: 'adopt',
        reason: '이미 계획서가 비슷한 모양이라 거의 그대로 쓸 수 있어요.',
      },
      {
        text: '계획부터 AI에게 전부 맡기는 흐름이 늘고 있어요.',
        stance: 'adapt',
        reason: '크고 위험한 일만 사람이 먼저 승인하게 두는 쪽이 안전해요.',
      },
    ],
  },
  {
    role: 'designer',
    notes: [
      {
        text: '색 하나로 상태를 알리는 화면은 접근성 점검에서 자주 지적받아요.',
        stance: 'adopt',
        reason: '글씨나 아이콘을 같이 쓰는 규칙을 이미 따르고 있어요.',
      },
      {
        text: '화면이 계속 움직이는 장식이 유행이에요.',
        stance: 'avoid',
        reason: '일하는 도구에서는 눈을 피곤하게 해서 쓰지 않아요.',
      },
    ],
  },
  {
    role: 'frontend',
    notes: [
      {
        text: '긴 목록은 화면에 보이는 부분만 그리는 방식이 기본이 되고 있어요.',
        stance: 'adapt',
        reason: '목록이 수백 개를 넘을 때만 넣고, 작을 때는 단순하게 둬요.',
      },
    ],
  },
] as const;

export const IDEAS = [
  {
    title: '할 일에 색깔 태그 붙이기',
    detail: '일·집·공부처럼 묶어서 볼 수 있으면 목록이 길어져도 찾기 쉬워요.',
    source: 'scout',
    workspace: '/demo/todo-app',
  },
  {
    title: '글 목록에 검색창 달기',
    detail: '글이 늘어나면 제목으로 바로 찾는 칸이 있으면 좋아요.',
    source: 'scout',
    workspace: '/demo/blog',
  },
  {
    title: '주문 API 호출 기록 남기기',
    detail: '문제가 생겼을 때 언제 어떤 요청이 왔는지 볼 수 있어요.',
    source: 'techlead',
    workspace: '/demo/shop-api',
  },
  {
    title: '레시피 사진이 없을 때 기본 그림 보여주기',
    detail: '사진 칸이 비어 보이지 않게 기본 그림을 넣어요.',
    source: 'designer',
    workspace: '/demo/recipe-book',
  },
] as const;
