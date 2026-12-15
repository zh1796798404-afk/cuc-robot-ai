import esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const sharedConfig = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: true,
  external: ['electron'],
  alias: {
    '@shared': path.resolve(rootDir, 'shared'),
  },
};

export async function buildElectron() {
  await Promise.all([
    esbuild.build({
      ...sharedConfig,
      entryPoints: [path.resolve(rootDir, 'electron/main.ts')],
      outfile: path.resolve(rootDir, 'dist-electron/main.cjs'),
    }),
    esbuild.build({
      ...sharedConfig,
      entryPoints: [path.resolve(rootDir, 'electron/preload.ts')],
      outfile: path.resolve(rootDir, 'dist-electron/preload.cjs'),
    }),
    esbuild.build({
      ...sharedConfig,
      entryPoints: [path.resolve(rootDir, 'electron/webStealthPreload.ts')],
      outfile: path.resolve(rootDir, 'dist-electron/web-stealth-preload.cjs'),
    }),
  ]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildElectron()
    .then(() => console.log('[build-electron] Built main.cjs, preload.cjs & web-stealth-preload.cjs'))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
