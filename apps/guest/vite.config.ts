import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [tailwindcss()],
  // Guests open this on mobile data. Preact does what this app needs from React in a tenth of the size.
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  resolve: {
    alias: [
      { find: /^react\/jsx(-dev)?-runtime$/, replacement: 'preact/jsx-runtime' },
      { find: /^react-dom\/client$/, replacement: 'preact/compat/client' },
      { find: /^react(-dom)?$/, replacement: 'preact/compat' },
    ],
  },
  // Guests bring any phone. This is iOS 15.4, from 2022, and Chrome of the same time.
  build: { target: ['es2022', 'safari15.4', 'chrome99'] },
  server: {
    port: 5175,
    strictPort: true,
    // Locally the API shares this address. In production VITE_API_URL points to it.
    proxy: { '/v1': 'http://127.0.0.1:4000' },
  },
});
