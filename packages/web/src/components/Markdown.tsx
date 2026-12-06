import { Fragment, type ReactNode } from 'react';

/**
 * Just enough markdown to read a teammate's report (M46).
 *
 * Every stage writes markdown — a spec with `## 수용 기준`, a review with
 * `**지적 사항**`, a table of test results — and the chat printed it raw, so
 * the owner read `---`, `##` and `**` as part of the message. This renders
 * the handful of shapes those reports actually use.
 *
 * Builds React elements, never HTML strings: the text comes from agents that
 * read other people's repositories, and nothing in it gets to become markup.
 */

function inline(text: string, keyBase: string): ReactNode[] {
  // **bold** and `code` — the two inline marks the reports lean on.
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    const key = `${keyBase}-${i}`;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={key} style={{ color: 'var(--text-1)', fontWeight: 600 }}>
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={key}
          className="rounded px-1 py-px font-mono text-[0.88em]"
          style={{ background: 'var(--bg)', border: '1px solid var(--line)', color: 'var(--text-1)' }}
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <Fragment key={key}>{part}</Fragment>;
  });
}

export function Markdown({ text }: { text: string }) {
  const lines = text.split('\n');
  const out: ReactNode[] = [];
  let fence: string[] | null = null;

  lines.forEach((raw, i) => {
    const key = `l${i}`;
    if (/^\s*```/.test(raw)) {
      if (fence) {
        out.push(
          <pre
            key={key}
            className="my-1.5 overflow-x-auto p-2 font-mono text-[13px] leading-snug"
            style={{
              borderRadius: 'var(--r-sm)',
              background: 'var(--bg)',
              border: '1px solid var(--line)',
              color: 'var(--text-2)',
            }}
          >
            {fence.join('\n')}
          </pre>,
        );
        fence = null;
      } else {
        fence = [];
      }
      return;
    }
    if (fence) {
      fence.push(raw);
      return;
    }

    const line = raw.trimEnd();
    if (line.trim() === '') {
      out.push(<div key={key} className="h-1.5" aria-hidden="true" />);
      return;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push(<hr key={key} className="my-2 border-0 border-t" style={{ borderColor: 'var(--line)' }} />);
      return;
    }
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      out.push(
        <p key={key} className="mt-1 font-semibold" style={{ color: 'var(--text-1)' }}>
          {inline(heading[1], key)}
        </p>,
      );
      return;
    }
    // Table: keep the cells, drop the |---|---| rule.
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) return;
      const cells = line.trim().slice(1, -1).split('|').map((c) => c.trim());
      out.push(
        <p key={key} className="flex flex-wrap gap-x-3 text-[12.5px]" style={{ color: 'var(--text-2)' }}>
          {cells.map((c, j) => (
            <span key={j}>{inline(c, `${key}-${j}`)}</span>
          ))}
        </p>,
      );
      return;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      const depth = Math.min(3, Math.floor(bullet[1].length / 2));
      out.push(
        <p key={key} className="flex gap-1.5" style={{ paddingLeft: `${depth * 0.9}rem` }}>
          <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
            •
          </span>
          <span className="min-w-0">{inline(bullet[2], key)}</span>
        </p>,
      );
      return;
    }
    const numbered = /^(\s*)(\d+[.)])\s+(.*)$/.exec(line);
    if (numbered) {
      out.push(
        <p key={key} className="flex gap-1.5">
          <span className="nums shrink-0" style={{ color: 'var(--text-3)' }}>
            {numbered[2]}
          </span>
          <span className="min-w-0">{inline(numbered[3], key)}</span>
        </p>,
      );
      return;
    }
    out.push(<p key={key}>{inline(line, key)}</p>);
  });

  // An unclosed fence still shows what it held.
  if (fence) {
    out.push(
      <pre key="fence-open" className="my-1.5 overflow-x-auto p-2 font-mono text-[13px]">
        {(fence as string[]).join('\n')}
      </pre>,
    );
  }
  return <>{out}</>;
}
