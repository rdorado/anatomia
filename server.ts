/**
 * Web preview & production server bridge.
 * Launches the exact same local Python backend used by Electron and proxies
 * `/api/*` requests to it while serving the Vite app on port 3000.
 */

import express from 'express';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const isProd = process.env.NODE_ENV === 'production';

let pythonProc: ChildProcess | null = null;
let pythonPort: number | null = null;

function startPythonBackend(): Promise<number> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(__dirname, 'python_backend', 'server.py');
    const dataDir = process.env.ANATOMIA_DATA_DIR || path.join(__dirname, '.data');
    const pythonCmd = process.env.ANATOMIA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

    const child = spawn(
      pythonCmd,
      ['-u', scriptPath, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
      }
    );

    pythonProc = child;
    let buf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Timed out waiting for Python backend server.'));
      }
    }, 15000);

    child.stdout?.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const match = /^ANATOMIA_SERVER_READY\s+port=(\d+)\s*$/.exec(line.trim());
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          pythonPort = Number(match[1]);
          resolve(pythonPort);
        }
      }
    });

    child.stderr?.on('data', (chunk) => {
      process.stderr.write(`[python-backend] ${chunk.toString('utf8')}`);
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.on('exit', (code, signal) => {
      pythonProc = null;
      pythonPort = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Python backend exited early (code=${code}, signal=${signal}).`));
      }
    });
  });
}

function stopPythonBackend() {
  if (!pythonProc) return;
  const proc = pythonProc;
  pythonProc = null;
  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore
  }
}

function proxyToPython(req: express.Request, res: express.Response) {
  if (!pythonPort) {
    res.status(503).json({ error: 'Python backend is starting.' });
    return;
  }

  const upstream = http.request(
    {
      hostname: '127.0.0.1',
      port: pythonPort,
      path: req.originalUrl,
      method: req.method,
      headers: {
        'content-type': req.headers['content-type'] || 'application/json',
        ...(req.headers['content-length']
          ? { 'content-length': req.headers['content-length'] }
          : {}),
      },
    },
    (upstreamRes) => {
      res.status(upstreamRes.statusCode || 502);
      const contentType = upstreamRes.headers['content-type'];
      if (contentType) res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-store');
      upstreamRes.pipe(res);
    }
  );

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({ error: `Python backend unreachable: ${err.message}` });
    }
  });

  req.pipe(upstream);
}

async function boot() {
  await startPythonBackend();

  const app = express();
  app.disable('x-powered-by');
  app.use('/api', proxyToPython);

  if (!isProd && fs.existsSync(path.join(__dirname, 'vite.config.ts'))) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`Anatomia web server listening on http://localhost:${PORT} (Python backend on 127.0.0.1:${pythonPort})`);
  });

  const cleanup = () => {
    stopPythonBackend();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('exit', stopPythonBackend);
}

boot().catch((err) => {
  console.error('[anatomia] Failed to boot server:', err);
  stopPythonBackend();
  process.exit(1);
});
