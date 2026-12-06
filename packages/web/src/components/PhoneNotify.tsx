import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  PHONE_NOTIFY_EVENTS,
  PHONE_NOTIFY_EVENT_LABELS,
  generatePhoneTopic,
  type PhoneNotifyInfo,
  type PhoneNotifySettings,
} from '@aiteam/shared';
import { getPhoneNotify, savePhoneNotify, testPhoneNotify } from '../api/client';
import {
  dashboardSuggestions,
  phoneFormErrors,
  samePhoneSettings,
  subscribeHint,
  toggleEvent,
} from './phoneNotifyModel';

const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: ReactNode; error?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="h-label">
        {label}
      </label>
      {children}
      {error ? (
        <p id={`${id}-err`} className="text-[13px]" style={{ color: 'var(--danger)' }}>
          {error}
        </p>
      ) : (
        hint && (
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            {hint}
          </p>
        )
      )}
    </div>
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2.5 text-[13px]" style={{ color: 'var(--text-2)' }}>
      <input
        type="checkbox"
        className="h-4 w-4 shrink-0 rounded"
        style={{ accentColor: 'var(--accent)' }}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="min-w-0">{children}</span>
    </label>
  );
}

/**
 * 휴대폰 알림 (M56-⑪): the ntfy settings, a test button, and how to set up the
 * phone. `embedded`: the page above already carries the title.
 */
export function PhoneNotify({ embedded = false }: { embedded?: boolean }) {
  const [info, setInfo] = useState<PhoneNotifyInfo | null>(null);
  const [form, setForm] = useState<PhoneNotifySettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    getPhoneNotify()
      .then((loaded) => {
        if (cancelled) return;
        setInfo(loaded);
        setForm(loaded.settings);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const errors = useMemo(() => (form ? phoneFormErrors(form) : {}), [form]);
  const hasErrors = Object.keys(errors).length > 0;
  const dirty = !!(form && info && !samePhoneSettings(form, info.settings));

  const patch = (p: Partial<PhoneNotifySettings>) => {
    setForm((f) => (f ? { ...f, ...p } : f));
    setStatus(null);
  };

  async function save(): Promise<boolean> {
    if (!form) return false;
    try {
      const saved = await savePhoneNotify(form);
      setInfo(saved);
      setForm(saved.settings);
      return true;
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  async function onSave() {
    setBusy('save');
    if (await save()) setStatus({ ok: true, text: '저장했어요' });
    setBusy(null);
  }

  async function onTest() {
    setBusy('test');
    // The server sends with what is stored, so store first.
    if (!dirty || (await save())) {
      try {
        const r = await testPhoneNotify();
        setStatus({ ok: r.ok, text: r.message });
      } catch (err) {
        setStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
      }
    }
    setBusy(null);
  }

  return (
    <section className="panel flex flex-col" aria-label="휴대폰 알림">
      {!embedded && (
        <div className="panel-head">
          <div className="min-w-0">
            <h2 className="h-title">휴대폰 알림</h2>
            <p className="h-sub">밤사이 일이 끝나거나 승인이 필요하면 휴대폰으로 알려 드려요. 무료 앱 ntfy를 써요.</p>
          </div>
        </div>
      )}

      {loadError ? (
        <p className="px-4 py-6 text-[13px]" style={{ color: 'var(--text-3)' }}>
          {loadError}
        </p>
      ) : !form || !info ? (
        <div className="skeleton m-4 h-[160px]" aria-hidden="true" />
      ) : (
        <div className="flex flex-col gap-5 p-4">
          {info.sendingDisabled && (
            <p className="text-[13px]" style={{ color: 'var(--text-2)' }}>
              이 서버는 알림 보내기가 꺼진 채로 켜졌어요 (AITEAM_PHONE_NOTIFY=0). 설정은 저장되지만 알림은 가지 않아요.
            </p>
          )}

          <ol className="flex list-decimal flex-col gap-1 pl-5 text-[13px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
            <li>휴대폰에 ntfy 앱을 설치해요 (App Store·Play 스토어에서 “ntfy” 검색).</li>
            <li>{subscribeHint(form)}</li>
            <li>아래에서 알림을 켜고 “시험 알림 보내기”를 눌러 휴대폰에 오는지 봐요.</li>
          </ol>

          <Check checked={form.enabled} onChange={(enabled) => patch({ enabled })}>
            휴대폰 알림 켜기
          </Check>

          <Field
            id="phone-topic"
            label="주제 (비밀번호처럼 다뤄요)"
            error={errors.topic}
            hint="주제 이름을 아는 사람은 누구나 알림을 볼 수 있어요. 무작위로 만든 이름을 쓰세요."
          >
            <div className="flex flex-wrap gap-2">
              <input
                id="phone-topic"
                className="field field-sm min-w-0 flex-1 font-mono"
                value={form.topic}
                placeholder="aiteam-xxxxxxxxxxxxxxxx"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={!!errors.topic}
                aria-describedby={errors.topic ? 'phone-topic-err' : undefined}
                onChange={(e) => patch({ topic: e.target.value })}
              />
              <button type="button" className="term-btn" onClick={() => patch({ topic: generatePhoneTopic(randomBytes) })}>
                무작위로 만들기
              </button>
            </div>
          </Field>

          <Field
            id="phone-server"
            label="알림 서버"
            error={errors.serverUrl}
            hint="보통은 그대로 두세요. 직접 운영하는 ntfy 서버가 있으면 그 주소를 적어요."
          >
            <input
              id="phone-server"
              className="field field-sm font-mono"
              value={form.serverUrl}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!errors.serverUrl}
              aria-describedby={errors.serverUrl ? 'phone-server-err' : undefined}
              onChange={(e) => patch({ serverUrl: e.target.value })}
            />
          </Field>

          <Field
            id="phone-dashboard"
            label="휴대폰에서 이 Mac에 닿는 주소 (선택)"
            error={errors.dashboardUrl}
            hint={
              <>
                적어 두면 알림에 “계획 승인”·“다시 시도” 버튼이 붙어요. 같은 Wi-Fi나 Tailscale에서만 눌려요. 비워 두면 알림만 와요.
                {!info.lanOpen && ' 알림을 눌러 대시보드 화면까지 열려면 서버를 AITEAM_ALLOW_LAN=1로 켜야 해요 (버튼은 그대로 동작해요).'}
              </>
            }
          >
            <input
              id="phone-dashboard"
              className="field field-sm font-mono"
              value={form.dashboardUrl}
              placeholder={info.suggestedDashboardUrls[0] ?? 'http://192.168.0.10:8787'}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!errors.dashboardUrl}
              aria-describedby={errors.dashboardUrl ? 'phone-dashboard-err' : undefined}
              onChange={(e) => patch({ dashboardUrl: e.target.value })}
            />
            {dashboardSuggestions(info.suggestedDashboardUrls, form.dashboardUrl).length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-[13px]" style={{ color: 'var(--text-3)' }}>
                이 Mac의 주소:
                {dashboardSuggestions(info.suggestedDashboardUrls, form.dashboardUrl).map((url) => (
                  <button key={url} type="button" className="term-btn term-btn-quiet font-mono" onClick={() => patch({ dashboardUrl: url })}>
                    {url}
                  </button>
                ))}
              </div>
            )}
          </Field>

          <fieldset className="flex flex-col gap-2">
            <legend className="h-label mb-2">이럴 때 알려 주세요</legend>
            {PHONE_NOTIFY_EVENTS.map((event) => (
              <Check key={event} checked={form.events.includes(event)} onChange={() => patch({ events: toggleEvent(form.events, event) })}>
                {PHONE_NOTIFY_EVENT_LABELS[event]}
              </Check>
            ))}
          </fieldset>

          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            알아 두세요: 알림에는 작업 제목이 들어가고 ntfy 서버를 거쳐 가요. 주제를 아는 사람은 누구나 읽을 수 있으니 짐작하기 어려운 주제를 쓰거나 직접 운영하는 서버를 쓰세요. 버튼 주소는 한 번만, 24시간 동안만 쓸 수 있어요.
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="term-btn term-btn-primary" disabled={!dirty || hasErrors || busy !== null} onClick={onSave}>
              {busy === 'save' ? '저장하는 중…' : '저장'}
            </button>
            <button type="button" className="term-btn" disabled={!form.topic.trim() || hasErrors || busy !== null} onClick={onTest}>
              {busy === 'test' ? '보내는 중…' : '시험 알림 보내기'}
            </button>
            <span role="status" aria-live="polite" className="text-[13px]" style={{ color: status?.ok === false ? 'var(--danger)' : 'var(--text-2)' }}>
              {status?.text ?? (dirty ? '바꾼 내용이 아직 저장되지 않았어요' : '')}
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
