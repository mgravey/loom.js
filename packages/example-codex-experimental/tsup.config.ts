import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts', 'src/quickjs.ts', 'src/brand-animation.ts', 'src/chatgpt-callback.ts'],
  format: ['esm'],
  platform: 'browser',
  target: 'es2022',
  outDir: 'dist',
  clean: true,
  splitting: false,
  noExternal: [
    'marked',
    /^highlight[.]js/u,
    /^@jitl\//u,
    'quickjs-emscripten-core',
    /^@mgravey\/loom-/,
    /^lottie-web(?:\/|$)/u,
    /^jose(?:\/|$)/u,
  ],
  tsconfig: 'tsconfig.build.json',
});
