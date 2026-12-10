import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: '/',
  publicDir: '../assets',
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom', '@radix-ui/react-dialog', 'lucide-react', 'uqr'],
  },
  server: {
    fs: {
      allow: ['..'],
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
