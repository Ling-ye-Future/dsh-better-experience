import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ALL_RELEASE_DIRS,
  SUBPACKAGE_DIRS,
  distDir,
  packWorkspacePackage,
  readPackageMeta,
  repoRoot,
  sha256OfFile,
} from './lib/pack-helper.mjs';

const reuseStaged = process.argv.includes('--reuse-staged');

if (!reuseStaged) {
  await rm(distDir, { recursive: true, force: true });
}
await mkdir(distDir, { recursive: true });

if (reuseStaged) {
  // Pack any subpackage missing from dist/ (normally all 10 were already packed by stage-vendors.mjs)
  await Promise.all(
    SUBPACKAGE_DIRS.map(async (dirName) => {
      const meta = await readPackageMeta(dirName);
      const expectedTgz = path.join(distDir, meta.outName);
      if (!existsSync(expectedTgz)) {
        await packWorkspacePackage(meta.pkgDir, distDir);
      }
    }),
  );
  // Pack the newly built aggregate suite tarball
  await packWorkspacePackage(path.join(repoRoot, 'packages', 'dsh-better-experience'), distDir);
} else {
  await Promise.all(
    ALL_RELEASE_DIRS.map(dirName => packWorkspacePackage(path.join(repoRoot, 'packages', dirName), distDir)),
  );
}

const checksumLines = [];
for (const dirName of ALL_RELEASE_DIRS) {
  const meta = await readPackageMeta(dirName);
  const tgzPath = path.join(distDir, meta.outName);
  const sha256 = await sha256OfFile(tgzPath);
  checksumLines.push(`${sha256}  ${meta.outName}`);
}

await writeFile(path.join(distDir, 'SHA256SUMS.txt'), checksumLines.join('\n') + '\n');
console.log(`Packed ${checksumLines.length} release tarballs into dist/:\n` + checksumLines.map(l => '  ' + l).join('\n'));
