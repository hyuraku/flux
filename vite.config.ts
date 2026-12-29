import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

export default defineConfig(({ command }) => {
  // 本番ビルドでシグナリングサーバーのホストが未設定だと、実行時に localhost へ黙って
  // フォールバックして「繋がらないのにエラーも出ない」状態になる。
  // そうしたバンドルをそもそもデプロイできないよう、ビルド時に失敗させる。
  // （ローカルで `vite build` する場合も VITE_SIGNALING_HOST の指定が必要）
  if (command === 'build' && !process.env.VITE_SIGNALING_HOST) {
    throw new Error(
      'VITE_SIGNALING_HOST must be set for production builds. ' +
        'Set it to your signaling server host (e.g. flux-signaling.<subdomain>.workers.dev), ' +
        'or "localhost:1999" for a local preview build.'
    );
  }

  return {
    plugins: [react()],
    base: process.env.GITHUB_PAGES ? '/flux/' : '/',
    resolve: {
      alias: {
        '@': resolve(import.meta.dirname, './src/client'),
      },
    },
    build: {
      target: 'es2022',
      minify: 'terser',
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor',
                test: /node_modules[\\/](react|react-dom)/,
              },
              {
                name: 'state',
                test: /node_modules[\\/]zustand/,
              },
            ],
          },
        },
      },
    },
  };
});
