import { access, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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

// The manifest template intentionally has a non-standard name so src/ and the
// project root cannot be mistaken for a loadable extension. Only dist/ is loadable.
await writeFile(join(dist, 'manifest.json'), await readFile(join(root, 'manifest.config.json')));
await cp(join(root, 'src/ui'), join(dist, 'ui'), { recursive: true });

// A raw manifest content script cannot be an ES module; fail here instead of
// letting the browser silently reject the injected file.
const contentBundle = await readFile(join(dist, 'content.js'), 'utf8');
if (/^\s*(?:import|export)\s/m.test(contentBundle)) {
  console.error('dist/content.js still contains ES module syntax; it must be a bundled IIFE');
  process.exit(1);
}

// Fail here rather than with a cryptic Chrome load error.
for (const file of ['manifest.json', 'sw.js', 'content.js', 'ui/popup.html', 'ui/popup.js']) {
  await access(join(dist, file));
}
console.log('built dist/ — load unpacked from dist/, not src/ or the project root');
