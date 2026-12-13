import { cp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const root = import.meta.dir;
const dist = join(root, 'dist');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const builds = await Promise.all([
  Bun.build({
    entrypoints: [join(root, 'src/sw.js')],
    outdir: dist,
    target: 'browser',
    format: 'esm',
    naming: '[name].js',
  }),
  Bun.build({
    entrypoints: [join(root, 'src/content.js')],
    outdir: dist,
    target: 'browser',
    format: 'iife',
    naming: '[name].js',
  }),
]);

for (const build of builds) {
  if (build.success) continue;
  for (const log of build.logs) console.error(log);
  process.exit(1);
}

await cp(join(root, 'manifest.json'), join(dist, 'manifest.json'));
await cp(join(root, 'src/ui'), join(dist, 'ui'), { recursive: true });
console.log('built dist/');
