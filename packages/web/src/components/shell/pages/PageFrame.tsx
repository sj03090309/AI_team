import type { ReactNode } from 'react';
import type { ShellPage } from '../../../store/shellStore';
import { PAGE_INFO } from './pageModel';

/**
 * What every page in the main pane shares: the title, one line saying what the
 * page is for, then the body. Same padding as a task's detail, and the same
 * reading width, so moving between them does not shift the eye.
 */
export function PageFrame({
  page,
  quiet = false,
  children,
}: {
  page: ShellPage;
  /** Just the title: the page explains itself (새 작업). */
  quiet?: boolean;
  children: ReactNode;
}) {
  const info = PAGE_INFO[page];
  return (
    <div className="px-8 pb-10 pt-7 max-sm:px-4 max-sm:pt-5">
      <div className="flex max-w-[960px] flex-col gap-6 break-keep">
        <header>
          <h1 className="text-[24px] font-bold leading-[1.3]" style={{ color: 'var(--text-1)' }}>
            {info.title}
          </h1>
          {!quiet && (
            <p className="mt-2 text-[14px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
              {info.description}
            </p>
          )}
        </header>
        {children}
      </div>
    </div>
  );
}
