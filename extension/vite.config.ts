import { defineConfig, loadEnv } from 'vite';
import { crx } from '@crxjs/vite-plugin';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { copyFileSync, mkdirSync } from 'node:fs';
import manifest from './manifest.json' with { type: 'json' };

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Substitute `__COGNITO_DOMAIN__` / `__AWS_REGION__` placeholders in the
 * manifest's CSP string with values from `.env`. Keeps deployment-specific
 * hostnames out of source control while still producing a static manifest
 * for Chrome to load.
 */
function resolveManifest(env: Record<string, string>): typeof manifest {
  const domain = env['VITE_COGNITO_DOMAIN'] ?? '';
  const region = env['VITE_AWS_REGION'] ?? 'us-east-1';
  if (!domain) {
    throw new Error(
      'vite.config: VITE_COGNITO_DOMAIN is required. Copy extension/.env.example to extension/.env and fill in CDK outputs.',
    );
  }
  const csp = manifest.content_security_policy.extension_pages
    .replace(/__COGNITO_DOMAIN__/g, domain)
    .replace(/__AWS_REGION__/g, region);
  return {
    ...manifest,
    content_security_policy: {
      ...manifest.content_security_policy,
      extension_pages: csp,
    },
  };
}

/**
 * Vite plugin that copies ONNX runtime WASM files into dist/assets/
 * with their original names (no hash). This lets us set
 * `ort.env.wasm.wasmPaths` to the extension's assets/ URL so the
 * runtime loads from the extension bundle instead of cdn.jsdelivr.net
 * (which page CSPs block).
 */
function copyOnnxWasm() {
  return {
    name: 'copy-onnx-wasm',
    closeBundle() {
      const ortDist = resolve(__dirname, 'node_modules/onnxruntime-web/dist');
      const outAssets = resolve(__dirname, 'dist/assets');
      mkdirSync(outAssets, { recursive: true });
      for (const f of [
        'ort-wasm-simd-threaded.asyncify.mjs',
        'ort-wasm-simd-threaded.asyncify.wasm',
        'ort-wasm-simd-threaded.mjs',
        'ort-wasm-simd-threaded.wasm',
        'ort-wasm-simd-threaded.jsep.mjs',
        'ort-wasm-simd-threaded.jsep.wasm',
      ]) {
        try {
          copyFileSync(resolve(ortDist, f), resolve(outAssets, f));
        } catch { /* file may not exist for all variants */ }
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  // Load `.env` / `.env.<mode>` from the extension directory. Only keys
  // prefixed `VITE_` are exposed to `import.meta.env.*` in the bundle.
  const env = loadEnv(mode, __dirname, 'VITE_');
  return {
    plugins: [crx({ manifest: resolveManifest(env) }), copyOnnxWasm()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@content': resolve(__dirname, 'src/content'),
        '@background': resolve(__dirname, 'src/background'),
        '@popup': resolve(__dirname, 'src/popup'),
        '@options': resolve(__dirname, 'src/options'),
        '@upload': resolve(__dirname, 'src/upload'),
        '@auth': resolve(__dirname, 'src/auth'),
        // Use the WebGPU-capable ONNX runtime bundle. We set wasmPaths at
        // runtime to point to locally bundled WASM files so the runtime
        // never fetches from cdn.jsdelivr.net (which MV3 CSP blocks).
        'onnxruntime-web/webgpu': resolve(__dirname, 'node_modules/onnxruntime-web/dist/ort.webgpu.bundle.min.mjs'),
        'onnxruntime-web': resolve(__dirname, 'node_modules/onnxruntime-web/dist/ort.webgpu.bundle.min.mjs'),
      },
      dedupe: ['onnxruntime-web'],
    },
    optimizeDeps: {
      include: ['onnxruntime-web'],
    },
    build: {
      target: 'es2022',
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: true,
      rollupOptions: {
        input: {
          offscreen: resolve(__dirname, 'src/offscreen/offscreen.html'),
        },
      },
    },
  };
});
