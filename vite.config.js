import { defineConfig } from 'vite';
export default defineConfig({
  // Root-relative assets are needed for Vercel SPA rewrites; Capacitor keeps
  // relative assets so the generated bundle still works from its webview root.
  base: process.env.VERCEL ? '/' : './',
  server: { proxy: { '/api': 'http://localhost:4000' } }
});
