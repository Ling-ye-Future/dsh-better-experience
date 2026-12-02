import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseChktexOutput } from '../shared/log-parser.js';
import type { LatexDiagnostic } from '../shared/types.js';

const execFileAsync = promisify(execFile);

let chktexAvailable: boolean | null = null;

export async function runChktexOnFile(
  cwd: string,
  fileAbs: string,
  fileRel: string,
): Promise<LatexDiagnostic[]> {
  if (chktexAvailable === false) return [];
  try {
    const { stdout } = await execFileAsync(
      'chktex',
      ['-q', '-n22', '-n30', '-n3', '-f', '%l:%c:%d:%k:%n:%m\n', fileAbs],
      { cwd, timeout: 5000, maxBuffer: 512 * 1024 },
    );
    chktexAvailable = true;
    return parseChktexOutput(stdout, fileRel);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      chktexAvailable = false;
      return [];
    }
    // ChkTeX exits with non-zero code (e.g., 1 or 2) when warnings/errors are found!
    if (typeof err?.stdout === 'string' && err.stdout.trim()) {
      chktexAvailable = true;
      return parseChktexOutput(err.stdout, fileRel);
    }
    return [];
  }
}

export function resetChktexProbeCache(): void {
  chktexAvailable = null;
}
