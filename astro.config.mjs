import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const site = process.env.ASTRO_SITE || 'https://jperalta19.github.io';
const base = process.env.ASTRO_BASE || '/';

function devBotPlugin() {
  let runningPromise = null;

  return {
    name: 'todo-ofertas-dev-bot',
    configureServer(server) {
      server.middlewares.use('/__bot/refresh', (req, res, next) => {
        if (req.method !== 'POST') return next();

        if (!runningPromise) {
          const scriptPath = path.resolve(__dirname, 'scripts/verify-deals.mjs');
          runningPromise = new Promise((resolve) => {
            const child = spawn(process.execPath, [scriptPath], {
              cwd: __dirname,
              env: process.env,
              stdio: 'pipe',
            });

            let output = '';
            child.stdout?.on('data', (chunk) => {
              output += chunk.toString();
            });
            child.stderr?.on('data', (chunk) => {
              output += chunk.toString();
            });

            child.on('close', (code) => {
              runningPromise = null;
              resolve({ ok: code === 0, code, output: output.trim() });
            });

            child.on('error', (err) => {
              runningPromise = null;
              resolve({ ok: false, code: 1, output: err.message });
            });
          });
        }

        runningPromise.then((result) => {
          res.statusCode = result.ok ? 200 : 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify(result));
        });
      });
    },
  };
}

export default defineConfig({
  site,
  base,
  output: 'static',
  build: {
    format: 'file',
  },
  vite: {
    plugins: [tailwindcss(), devBotPlugin()],
  },
});
