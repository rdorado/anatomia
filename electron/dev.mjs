/**
 * Electron development launcher.
 * Starts Vite dev server on an available loopback port, then launches Electron
 * pointed at it. Electron itself spawns the Python backend process.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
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
  const viteEntry = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
  const electronBinary = require('electron');

  // Spawn Vite via the current Node binary and Electron via its native executable
  // so Windows never tries to spawn .cmd shims directly (which causes EINVAL on Node 20.12+/22+).
  const viteProc = spawn(
    process.execPath,
    [viteEntry, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: rootDir,
      stdio: 'inherit',
    }
  );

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

  const electronProc = spawn(electronBinary, ['.'], {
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

  const stopAll = () => {
    try {
      electronProc.kill('SIGTERM');
    } catch {
      // ignore
    }
    cleanup();
  };

  process.on('SIGINT', stopAll);
  process.on('SIGTERM', stopAll);
}

run().catch((err) => {
  console.error('[electron:dev] Failed:', err);
  process.exit(1);
});
