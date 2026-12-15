import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Built into web/dist and served same-origin by the Engine (ADR-0010 §1). No CDN, no runtime config.
export default defineConfig({
  root: __dirname,
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
});
