import esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function resolveTargetTriple() {
  const envTriple = (
    process.env.CUC_TARGET_TRIPLE ||
    process.env.TAURI_ENV_TARGET_TRIPLE ||
    ''
  ).trim();
  if (envTriple) return envTriple;
  try {
    const out = execFileSync('rustc', ['-vV'], { encoding: 'utf-8' });
    const line = out.split(/\r?\n/).find((l) => l.startsWith('host:'));
    if (line) return line.replace('host:', '').trim();
  } catch {}
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  }
  if (process.platform === 'win32') return 'x86_64-pc-windows-msvc';
  return 'x86_64-unknown-linux-gnu';
}

function resolveBunTarget(triple) {
  if (triple === 'x86_64-pc-windows-msvc') return 'bun-windows-x64';
  if (triple === 'aarch64-apple-darwin') return 'bun-darwin-arm64';
  if (triple === 'x86_64-apple-darwin') return 'bun-darwin-x64';
  if (triple === 'x86_64-unknown-linux-gnu') return 'bun-linux-x64';
  return '';
}

function resolveBunBinary() {
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const candidates = [
    process.env.BUN_INSTALL ? path.join(process.env.BUN_INSTALL, 'bin', exe) : '',
    path.join(os.homedir(), '.bun', 'bin', exe),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return exe;
}

async function main() {
  const bundleOut = path.resolve(rootDir, 'dist-engine/cuc-engine.cjs');
  fs.mkdirSync(path.dirname(bundleOut), { recursive: true });

  // 1. Bundle engine/server.ts while aliasing 'electron' -> engine/electronRuntimeShim.ts!
  await esbuild.build({
    entryPoints: [path.resolve(rootDir, 'engine/server.ts')],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: false,
    alias: {
      '@shared': path.resolve(rootDir, 'shared'),
      electron: path.resolve(rootDir, 'engine/electronRuntimeShim.ts'),
    },
  });
  console.log('[build-engine] Bundled dist-engine/cuc-engine.cjs');

  // 2. Compile into standalone zero-dependency sidecar binary via Bun
  const triple = resolveTargetTriple();
  const ext = triple.includes('windows') ? '.exe' : '';
  const binDir = path.resolve(rootDir, 'src-tauri/binaries');
  fs.mkdirSync(binDir, { recursive: true });
  const binOut = path.join(binDir, `cuc-engine-${triple}${ext}`);

  const bunBin = resolveBunBinary();
  const bunTarget = resolveBunTarget(triple);
  const bunArgs = ['build', '--compile', '--minify'];
  if (bunTarget) {
    bunArgs.push(`--target=${bunTarget}`);
  }
  bunArgs.push(bundleOut, '--outfile', binOut);
  execFileSync(bunBin, bunArgs, {
    cwd: rootDir,
    stdio: 'inherit',
  });
  const stat = fs.statSync(binOut);
  console.log(
    `[build-engine] Compiled standalone sidecar: ${path.relative(rootDir, binOut)} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`
  );
}

main().catch((err) => {
  console.error('[build-engine] Failed:', err);
  process.exit(1);
});
