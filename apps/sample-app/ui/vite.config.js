import { defineConfig } from 'vite';

const upstream = 'http://127.0.0.1:38080';

export default defineConfig({
  base: '/ui/',
  server: {
    host: '127.0.0.1',
    proxy: { '^/$': upstream, '^/api/work$': upstream }
  }
});
