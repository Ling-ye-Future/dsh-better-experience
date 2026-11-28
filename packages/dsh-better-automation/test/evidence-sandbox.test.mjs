import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildWorkspaceBrief,
  executeEvidenceBatch,
  executeEvidenceQuery,
  resolveSafeWorkspacePath,
  verifyEvidenceCitations,
} from '../src/evidence.js';

test('Read-only evidence sandbox blocks path traversal and sensitive files, and catches fake citations', async () => {
  const rootParent = await mkdtemp(path.join(os.tmpdir(), 'dad-ev-parent-'));
  const cwd = path.join(rootParent, 'repo');
  await mkdir(path.join(cwd, 'models'), { recursive: true });
  await mkdir(path.join(cwd, 'logs'), { recursive: true });

  await writeFile(path.join(rootParent, 'outside-secret.txt'), 'TOP_SECRET', 'utf8');
  await writeFile(path.join(cwd, '.env'), 'API_KEY=12345', 'utf8');
  await writeFile(
    path.join(cwd, 'models', 'attention.py'),
    [
      'import torch',
      'class SparseAttention(torch.nn.Module):',
      '    def forward(self, q, k, v):',
      '        scale = q.shape[-1] ** -0.5',
      '        return torch.softmax(q @ k.transpose(-2, -1) * scale, dim=-1) @ v',
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    path.join(cwd, 'logs', 'train.log'),
    'epoch=1 loss=1.42\nepoch=2 loss=0.98 val_acc=74.5%\n',
    'utf8',
  );

  try {
    const traversal = await resolveSafeWorkspacePath(cwd, '../outside-secret.txt');
    assert.equal(traversal.ok, false);
    assert.equal(traversal.error, 'path-traversal-blocked');

    const envAttempt = await resolveSafeWorkspacePath(cwd, '.env');
    assert.equal(envAttempt.ok, false);
    assert.equal(envAttempt.error, 'sensitive-file-blocked');

    const batch = await executeEvidenceBatch(cwd, [
      { kind: 'read', path: 'models/attention.py', startLine: 1, endLine: 5 },
      { kind: 'grep', pattern: 'softmax' },
      { kind: 'tail_log', path: 'logs/train.log', tailLines: 5 },
    ], 3);

    assert.equal(batch.traces.length, 3);
    assert.match(batch.formattedBlock, /SparseAttention/);
    assert.match(batch.formattedBlock, /val_acc=74\.5%/);

    const rawAgentClaim = [
      '当前注意力未做因果掩码 [Verified: models/attention.py#L3-L5]，',
      '且日志最终精度为 74.5% [Verified: logs/train.log#L2]；',
      '但我猜测 `models/nonexistent_trick.py` 里有归一化 Bug [Verified: models/nonexistent_trick.py#L99]！',
    ].join('');

    const checked = verifyEvidenceCitations(rawAgentClaim, batch.traces, []);
    assert.equal(checked.verifiedCitations.length, 2);
    assert.equal(checked.unverifiedClaims.length, 1);
    assert.equal(checked.unverifiedClaims[0].path, 'models/nonexistent_trick.py');
    assert.match(checked.sanitizedText, /\[Verified: models\/attention\.py#L3-L5\]/);
    assert.match(checked.sanitizedText, /\[Unverified-Claim: models\/nonexistent_trick\.py#L99\]/);

    // Allowlist patrol queries: file_stat, process_list, gpu_status, and unsupported command rejection
    const statExisting = await executeEvidenceQuery(cwd, { kind: 'file_stat', path: 'logs/train.log' });
    assert.equal(statExisting.ok, true);
    assert.equal(statExisting.exists, true);
    assert.match(statExisting.content, /exists: true/);

    const statMissing = await executeEvidenceQuery(cwd, { kind: 'file_stat', path: 'outputs/final.ckpt' });
    assert.equal(statMissing.ok, true);
    assert.equal(statMissing.exists, false);

    const procList = await executeEvidenceQuery(cwd, { kind: 'process_list', filter: 'node' });
    assert.equal(procList.ok, true);
    assert.match(procList.content.toLowerCase(), /node/);

    const rejectedShell = await executeEvidenceQuery(cwd, { kind: 'exec', cmd: 'rm -rf /' });
    assert.equal(rejectedShell.ok, false);
    assert.match(rejectedShell.error, /unsupported-evidence-kind/);

    const brief = await buildWorkspaceBrief(cwd, [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { name: 'edit_file', args: { path: 'models/attention.py' } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
    ]);
    assert.match(brief, /主对话状态: 空闲/);
    assert.match(brief, /edit_file\(models\/attention\.py\)/);
  } finally {
    await rm(rootParent, { recursive: true, force: true });
  }
});
