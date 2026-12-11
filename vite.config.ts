import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
      dedupe: [
        'firebase',
        '@firebase/app',
        '@firebase/app-types',
        '@firebase/auth',
        '@firebase/component',
        '@firebase/firestore',
        '@firebase/storage',
        '@firebase/util',
      ],
    },
    optimizeDeps: {
      include: [
        'firebase/app',
        'firebase/auth',
        'firebase/firestore',
        'firebase/storage',
      ],
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: {
        output: {
          manualChunks(id) {
            const normalizedId = id.replace(/\\/g, '/');
            if (!normalizedId.includes('node_modules')) return;
            if (
              normalizedId.includes('/node_modules/react/') ||
              normalizedId.includes('/node_modules/react-dom/') ||
              normalizedId.includes('/node_modules/scheduler/')
            ) {
              return 'vendor-react';
            }
            if (
              normalizedId.includes('/node_modules/firebase/firestore') ||
              normalizedId.includes('/node_modules/@firebase/firestore')
            ) {
              return 'vendor-firestore';
            }
            if (
              normalizedId.includes('/node_modules/firebase/') ||
              normalizedId.includes('/node_modules/@firebase/')
            ) {
              return 'vendor-firebase';
            }
            if (
              normalizedId.includes('/node_modules/recharts/') ||
              normalizedId.includes('/node_modules/d3-') ||
              normalizedId.includes('/node_modules/victory-vendor/')
            ) {
              return 'vendor-charts';
            }
            if (
              normalizedId.includes('/node_modules/motion/') ||
              normalizedId.includes('/node_modules/framer-motion/')
            ) {
              return 'vendor-motion';
            }
            if (normalizedId.includes('/node_modules/lucide-react/')) {
              return 'vendor-icons';
            }
            if (normalizedId.includes('/node_modules/qrcode/')) {
              return 'vendor-qrcode';
            }
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
