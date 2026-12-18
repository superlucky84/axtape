import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { bugtapeVitePlugin } from '@bugtape/vite';

export default defineConfig({
  plugins: [
    react(),
    bugtapeVitePlugin({
      remote: process.env.BUGTAPE_LAN === '1',
    }),
  ],
});
