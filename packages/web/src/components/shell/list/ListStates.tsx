/** What the list says when it has no list to show: still loading, no server, no tasks, nothing matching. */

export function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3 py-4" role="alert">
      <p className="text-[14px] font-medium" style={{ color: 'var(--text-1)' }}>
        <span aria-hidden="true" style={{ color: 'var(--danger)' }}>
          ✕{' '}
        </span>
        서버에 연결하지 못했어요
      </p>
      <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
        aiteam이 켜져 있는지 확인한 뒤 다시 불러와 주세요.
      </p>
      <button type="button" className="term-btn" onClick={onRetry}>
        다시 불러오기
      </button>
    </div>
  );
}

/** Where the cards will be: three grey boxes the height of a card, so the list does not jump when it arrives. */
export function ListSkeleton() {
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="skeleton h-[80px]" style={{ borderRadius: 'var(--r-lg)' }} />
      ))}
    </div>
  );
}

export function NoTasks({ onNew }: { onNew: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3 py-4">
      <p className="text-[14px] font-medium" style={{ color: 'var(--text-1)' }}>
        아직 맡긴 일이 없어요
      </p>
      <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
        만들고 싶은 걸 적어서 맡기면 여기에 쌓여요.
      </p>
      <button type="button" className="term-btn term-btn-primary" onClick={onNew}>
        새 작업 맡기기
      </button>
    </div>
  );
}

export function NoMatches({ onReset }: { onReset: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3 py-4">
      <p className="text-[14px] font-medium" style={{ color: 'var(--text-1)' }}>
        조건에 맞는 작업이 없어요
      </p>
      <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
        고른 조건을 풀거나 다른 낱말로 찾아보세요.
      </p>
      <button type="button" className="term-btn" onClick={onReset}>
        필터 풀기
      </button>
    </div>
  );
}
