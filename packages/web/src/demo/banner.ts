/**
 * The strip across the top that says this is a demo. It sits in the normal
 * flow, above the app, so it pushes the page down instead of covering it.
 */
export const BANNER_TEXT = '데모 — 예시 데이터로 재생 중 · 실제 서버와 연결되지 않아요';

export function mountBanner(doc: Document): HTMLElement {
  const existing = doc.getElementById('aiteam-demo-banner');
  if (existing) return existing;

  const bar = doc.createElement('aside');
  bar.id = 'aiteam-demo-banner';
  bar.setAttribute('aria-label', '데모 안내');
  Object.assign(bar.style, {
    display: 'flex',
    alignItems: 'baseline',
    gap: '8px',
    padding: '4px 12px',
    background: 'var(--surface-2, #151c1f)',
    borderBottom: '1px solid var(--line-strong, #31424a)',
    color: 'var(--text-2, #c8d3d6)',
    fontSize: '13px',
    lineHeight: '24px',
    // Break between words, not inside a Korean word; anything too long still wraps.
    wordBreak: 'keep-all',
    overflowWrap: 'anywhere',
  });

  const mark = doc.createElement('span');
  mark.setAttribute('aria-hidden', 'true');
  mark.textContent = '$';
  Object.assign(mark.style, { color: 'var(--accent, #7ee787)', flex: 'none' });

  const label = doc.createElement('span');
  label.textContent = BANNER_TEXT;

  bar.append(mark, label);
  doc.body.insertBefore(bar, doc.body.firstChild);
  return bar;
}
