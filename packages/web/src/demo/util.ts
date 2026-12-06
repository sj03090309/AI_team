/** Small helpers the demo fixture and scenario share. */

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * A 40-character hex string that looks like a git commit id. Derived from
 * `seed`, so the same run always shows the same commits.
 */
export function fakeSha(seed: string): string {
  let h = 2166136261 >>> 0;
  let out = '';
  for (let round = 0; out.length < 40; round++) {
    for (const ch of `${seed}:${round}`) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 16777619) >>> 0;
    }
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, 40);
}

export function folderName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

/** A short title from a free-text request: first line, trimmed to fit a row. */
export function titleFromPrompt(prompt: string): string {
  const first = prompt.trim().split('\n')[0] ?? '';
  return first.length > 40 ? `${first.slice(0, 39)}…` : first;
}

/**
 * A believable unified diff for a list of files. The wording of the changed
 * lines is generic on purpose — it only has to read as a diff in the viewer.
 */
export function syntheticPatch(files: { path: string; isNew?: boolean }[], seed: string): string {
  return files
    .map(({ path, isNew }, i) => {
      const before = fakeSha(`${seed}:${path}:a`).slice(0, 7);
      const after = fakeSha(`${seed}:${path}:b`).slice(0, 7);
      const name = path.split('/').pop() ?? path;
      const base = name.replace(/\.[^.]+$/, '');
      if (isNew) {
        return [
          `diff --git a/${path} b/${path}`,
          'new file mode 100644',
          `index 0000000..${after}`,
          '--- /dev/null',
          `+++ b/${path}`,
          '@@ -0,0 +1,8 @@',
          `+export function ${base.replace(/[^A-Za-z0-9]/g, '') || 'helper'}(input: string) {`,
          '+  const value = input.trim();',
          "+  if (value === '') return null;",
          '+  return value;',
          '+}',
          '+',
          `+export const ${(base.replace(/[^A-Za-z0-9]/g, '') || 'helper').toUpperCase()}_LIMIT = ${10 + i * 5};`,
          '+',
        ].join('\n');
      }
      return [
        `diff --git a/${path} b/${path}`,
        `index ${before}..${after} 100644`,
        `--- a/${path}`,
        `+++ b/${path}`,
        `@@ -${8 + i * 4},5 +${8 + i * 4},9 @@ ${base}`,
        ' export function update(state: State) {',
        '-  return state;',
        '+  const next = normalize(state);',
        '+  if (!isValid(next)) {',
        '+    return state;',
        '+  }',
        '+  return next;',
        ' }',
        ' ',
      ].join('\n');
    })
    .join('\n');
}
