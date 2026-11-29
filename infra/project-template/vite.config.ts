import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Run vite with --configLoader runner (package.json scripts): the default loader writes this file,
// bundled, into the nearest node_modules, which is /node_modules on a read-only root filesystem.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // lp-runtime keeps every dependency in /node_modules, outside the mounted /workspace.
  server: { fs: { allow: ['.', '/node_modules'] } },
  // The dev server mounts /workspace read-only (P10.7 F1); /tmp is the container's tmpfs.
  cacheDir: '/tmp/vite',
});
