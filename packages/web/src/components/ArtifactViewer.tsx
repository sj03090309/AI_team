import { useState } from 'react';
import type { Artifact, DiffPayload, PlanPayload, ReviewPayload, TestResultPayload } from '@aiteam/shared';
import { useRunStore } from '../store/runStore';

/**
 * Reacts to: artifact-created (the store refetches the full artifact list —
 * including payloads — via GET /api/runs/:id/artifacts whenever this fires).
 *
 * As of M6, agents run as real agentic (tool-using) sessions rather than
 * single-turn JSON responses, so plan/review payloads are now just the
 * agent's free-text summary, and diff payloads come from a git checkpoint
 * (baseSha/commitSha/filesChanged/patch) rather than a model-authored file
 * list — see shared/src/artifacts.ts.
 */
export function ArtifactViewer() {
  const artifacts = useRunStore((s) => s.artifacts);
  const selectedArtifactId = useRunStore((s) => s.selectedArtifactId);
  const selectArtifact = useRunStore((s) => s.selectArtifact);
  const [showRaw, setShowRaw] = useState(false);

  const selected =
    artifacts.find((a) => a.id === selectedArtifactId) ?? artifacts[artifacts.length - 1];

  if (artifacts.length === 0) {
    return (
      <section className="panel flex min-h-[120px] items-center justify-center p-5 text-sm text-slate-500">
        결과물이 생기면 여기에 표시돼요.
      </section>
    );
  }

  return (
    <section className="panel flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-5 py-3">
        <h2 className="h-label">결과물</h2>
        <button type="button" className="btn-ghost" onClick={() => setShowRaw((v) => !v)}>
          {showRaw ? '정리된 보기' : 'JSON 원본'}
        </button>
      </div>

      <div className="flex flex-wrap gap-1.5 px-4 pt-3">
        {artifacts.map((a) => (
          <button
            key={a.id}
            type="button"
            className={`rounded-lg px-3 py-1.5 text-xs transition ${
              selected?.id === a.id
                ? 'bg-indigo-500/15 text-indigo-200 ring-1 ring-indigo-400/30'
                : 'bg-white/[0.03] text-slate-400 hover:bg-white/[0.06] hover:text-slate-200'
            }`}
            onClick={() => selectArtifact(a.id)}
          >
            {a.type} · {a.producedBy}
          </button>
        ))}
      </div>

      <div className="p-4">
        {selected &&
          (showRaw ? (
            <pre className="max-h-96 overflow-auto rounded-lg bg-black/30 p-3 text-xs text-slate-300">
              {JSON.stringify(selected, null, 2)}
            </pre>
          ) : (
            <ArtifactBody artifact={selected} />
          ))}
      </div>
    </section>
  );
}

function ArtifactBody({ artifact }: { artifact: Artifact }) {
  switch (artifact.type) {
    case 'plan':
      return <PlanBody payload={artifact.payload as PlanPayload} />;
    case 'diff':
      return <DiffBody payload={artifact.payload as DiffPayload} />;
    case 'review':
      return <ReviewBody payload={artifact.payload as ReviewPayload} />;
    case 'test-result':
      return <TestResultBody payload={artifact.payload as TestResultPayload} />;
    default:
      return <pre className="text-xs text-slate-400">{JSON.stringify(artifact.payload, null, 2)}</pre>;
  }
}

function PlanBody({ payload }: { payload: PlanPayload }) {
  return <p className="whitespace-pre-wrap text-sm text-slate-200">{payload.summary}</p>;
}

function DiffBody({ payload }: { payload: DiffPayload }) {
  return (
    <div className="flex flex-col gap-3 text-sm text-slate-200">
      <p className="whitespace-pre-wrap">{payload.summary}</p>
      <div className="flex flex-wrap gap-3 font-mono text-xs text-slate-500">
        <span>base {payload.baseSha.slice(0, 8)}</span>
        <span>→</span>
        <span>commit {payload.commitSha.slice(0, 8)}</span>
      </div>
      {payload.filesChanged.length > 0 && (
        <div>
          <h3 className="mb-1 text-xs font-semibold uppercase text-slate-400">파일 변경</h3>
          <ul className="list-inside list-disc font-mono text-xs text-slate-300">
            {payload.filesChanged.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </div>
      )}
      {payload.patch && (
        <pre className="max-h-64 overflow-auto rounded bg-slate-950 p-2 text-[11px] text-slate-400">
          {payload.patch}
        </pre>
      )}
    </div>
  );
}

function ReviewBody({ payload }: { payload: ReviewPayload }) {
  return <p className="whitespace-pre-wrap text-sm text-slate-200">{payload.summary}</p>;
}

function TestResultBody({ payload }: { payload: TestResultPayload }) {
  return (
    <div className="flex flex-col gap-2 text-sm text-slate-200">
      <p>
        {payload.framework}: {payload.passed}/{payload.total} passed, {payload.failed} failed
      </p>
      {payload.failures.length > 0 && (
        <ul className="flex flex-col gap-1">
          {payload.failures.map((f, i) => (
            <li key={i} className="rounded border border-red-900 bg-red-950/40 p-2 text-xs">
              <p className="font-medium text-red-300">{f.name}</p>
              <p className="text-red-400">{f.message}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
