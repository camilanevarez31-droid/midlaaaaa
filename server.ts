import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT) || 3000;
const PY_PORT = Number(process.env.MIDLA_PY_PORT) || 5050;
const isProduction = process.env.NODE_ENV === 'production';

let pythonProcess: ChildProcess | null = null;

function startPythonBackend(): void {
  const scriptPath = path.resolve(process.cwd(), 'backend.py');
  pythonProcess = spawn('python3', [scriptPath], {
    cwd: process.cwd(),
    env: { ...process.env, MIDLA_PY_PORT: String(PY_PORT) },
    stdio: 'inherit',
  });

  pythonProcess.on('exit', (code, signal) => {
    if (code !== null && code !== 0) {
      console.error(`[MIDLA] backend.py exited with code ${code} (${signal ?? 'none'})`);
    }
  });
}

function stopPythonBackend(): void {
  if (pythonProcess && !pythonProcess.killed) {
    pythonProcess.kill('SIGTERM');
    pythonProcess = null;
  }
}

async function waitForPythonBackend(timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(`http://127.0.0.1:${PY_PORT}/api/health`, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.setTimeout(400, () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 120));
  }
  console.warn('[MIDLA] Warning: Python backend did not respond before timeout.');
}

async function createApp(): Promise<void> {
  startPythonBackend();
  await waitForPythonBackend();

  const app = express();

  // Proxy /api/* requests directly to the Python backend on 127.0.0.1:PY_PORT
  app.use('/api', (req, res) => {
    const targetPath = req.originalUrl;
    const proxyHeaders: http.OutgoingHttpHeaders = { ...req.headers };
    delete proxyHeaders.host;

    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: PY_PORT,
        path: targetPath,
        method: req.method,
        headers: proxyHeaders,
      },
      (proxyRes) => {
        res.status(proxyRes.statusCode || 502);
        Object.entries(proxyRes.headers).forEach(([key, value]) => {
          if (value !== undefined) {
            res.setHeader(key, value);
          }
        });
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', (err) => {
      console.error('[MIDLA] Proxy error to Python backend:', err.message);
      if (!res.headersSent) {
        res.status(502).json({ error: 'El backend en Python no está disponible.' });
      }
    });

    req.pipe(proxyReq);
  });

  if (isProduction) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'mpa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[MIDLA] Server listening on http://0.0.0.0:${PORT} (Python API on ${PY_PORT})`);
  });

  const shutdown = () => {
    stopPythonBackend();
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', stopPythonBackend);
}

createApp().catch((err) => {
  console.error('[MIDLA] Failed to start server:', err);
  stopPythonBackend();
  process.exit(1);
});
