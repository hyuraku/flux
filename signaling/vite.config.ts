import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

// ビルドは cf が呼ぶ。Worker の設定は cloudflare.config.ts に書く
export default defineConfig({
  plugins: [cloudflare()],
  server: { port: 1999, strictPort: true },
});
