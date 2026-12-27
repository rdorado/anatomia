/**
 * Electron development launcher.
 * Starts Vite dev server on an available loopback port, then launches Electron
 * pointed at it. Electron itself spawns the Python backend process.
 */

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 5173;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const open = await new Promise((resolve) => {
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (open) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for Vite dev server on port ${port}.`);
}

async function run() {
  const port = await findFreePort();
  const devUrl = `http://127.0.0.1:${port}`;
  const binDir = path.join(rootDir, 'node_modules', '.bin');
  const viteBin = path.join(binDir, process.platform === 'win32' ? 'vite.cmd' : 'vite');
  const electronBin = path.join(binDir, process.platform === 'win32' ? 'electron.cmd' : 'electron');

  const viteProc = spawn(viteBin, ['--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  const cleanup = () => {
    try {
      viteProc.kill('SIGTERM');
    } catch {
      // ignore
    }
  };

  viteProc.on('exit', (code) => {
    if (code && code !== 0) {
      process.exit(code);
    }
  });

  await waitForPort(port);

  const electronProc = spawn(electronBin, ['.'], {
    cwd: rootDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: devUrl,
    },
  });

  electronProc.on('exit', (code) => {
    cleanup();
    process.exit(code ?? 0);
  });

  process.on('SIGINT', () => {
    electronProc.kill('SIGTERM');
    cleanup();
  });
  process.on('SIGTERM', () => {
    electronProc.kill('SIGTERM');
    cleanup();
  });
}

run().catch((err) => {
  console.error('[electron:dev] Failed:', err);
  process.exit(1);
});
