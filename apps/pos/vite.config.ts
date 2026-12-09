import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    // Locally the API shares this address. In production VITE_API_URL points to it.
    proxy: { '/v1': 'http://127.0.0.1:4000' },
  },
  // The built app with its service worker, for the offline browser test.
  preview: { port: 5176, strictPort: true, proxy: { '/v1': 'http://127.0.0.1:4000' } },
});
