import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { axtapeVitePlugin } from 'axtape/vite';

export default defineConfig({
  plugins: [
    react(),
    axtapeVitePlugin({
      remote: process.env.AXTAPE_LAN === '1',
    }),
  ],
});
