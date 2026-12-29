import { bindings, defineConfig, exports } from 'cf/config';
import * as entrypoint from '../src/party/server.ts' with { type: 'cf-worker' };

// シグナリングサーバーだけの Worker。画面は GitHub Pages から配信する。
// ルートに置くと画面の index.html と public/ まで Worker に入るので、フォルダを分けている
const name = 'flux-signaling';

export default defineConfig({
  worker: {
    name,
    compatibilityDate: '2026-12-17',
    entrypoint,
    env: {
      // この名前が URL の /parties/main/:room の main になる
      Main: bindings.durableObject({ worker: name, exportName: 'TransferServer' }),
    },
    exports: {
      TransferServer: exports.durableObject({ storage: 'sqlite' }),
    },
  },
});
