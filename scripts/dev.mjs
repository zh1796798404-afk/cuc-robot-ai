import { spawn } from 'node:child_process';
import { createServer } from 'vite';
import { buildElectron } from './build-electron.mjs';
import electronPath from 'electron';

async function start() {
  const server = await createServer({
    server: { port: 5173, strictPort: true },
  });
  await server.listen();
  const url = server.resolvedUrls?.local?.[0] || 'http://localhost:5173';
  console.log(`[dev] Vite running at ${url}`);

  await buildElectron();

  const child = spawn(String(electronPath), ['.'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: url,
    },
  });

  child.on('close', async (code) => {
    await server.close();
    process.exit(code ?? 0);
  });
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
