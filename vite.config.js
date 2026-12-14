import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      // 开发时把 /api 转给本地 Node 后端（npm run server）
      '/api': 'http://localhost:3000',
    },
  },
});
