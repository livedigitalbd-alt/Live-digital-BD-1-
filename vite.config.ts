import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    base: './',
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
      {
        name: 'prune-unreferenced-aistudio-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distAistudio = path.resolve(__dirname, 'dist/assets/aistudio');
          if (!fs.existsSync(distAistudio)) {
            return;
          }
          // Collect all referenced /assets/aistudio/<name> paths from source files and index.html
          const referenced = new Set<string>();
          const scanPattern = /assets\/aistudio\/([A-Za-z0-9._-]+)/g;
          const scanFile = (filePath: string) => {
            try {
              const content = fs.readFileSync(filePath, 'utf8');
              let m: RegExpExecArray | null;
              while ((m = scanPattern.exec(content)) !== null) {
                referenced.add(m[1]);
              }
            } catch {
              // Ignore unreadable files
            }
          };
          const walk = (dir: string) => {
            if (!fs.existsSync(dir)) return;
            for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                walk(full);
              } else if (/\.(ts|tsx|js|jsx|html|css|json)$/.test(entry.name)) {
                scanFile(full);
              }
            }
          };
          scanFile(path.resolve(__dirname, 'index.html'));
          walk(path.resolve(__dirname, 'src'));
          walk(path.resolve(__dirname, 'server'));
          scanFile(path.resolve(__dirname, 'server.ts'));

          for (const entry of fs.readdirSync(distAistudio, {withFileTypes: true})) {
            if (entry.isFile() && !referenced.has(entry.name)) {
              fs.rmSync(path.join(distAistudio, entry.name), {force: true});
            }
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
