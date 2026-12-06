import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The SDK has no public options for these official exec flags. A private,
 * short-lived launcher passes them to the same bundled CLI without editing
 * user configuration, copying auth, or requiring a globally installed CLI.
 */
export function createIsolatedCodexLauncher(cliLauncher: string): { path: string; cleanup: () => void } {
  const directory = mkdtempSync(join(tmpdir(), 'aiteam-codex-runtime-'));
  const path = join(directory, 'codex');
  const script = [
    '#!/bin/sh',
    `exec ${shellQuote(process.execPath)} ${shellQuote(cliLauncher)} "$@" --ignore-user-config --ignore-rules --ephemeral`,
    '',
  ].join('\n');
  try {
    writeFileSync(path, script, { mode: 0o700 });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return { path, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}
