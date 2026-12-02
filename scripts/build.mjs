/**
 * Dual-surface build pipeline for `dsh-plugin-swarm`:
 *   1. `lib/index.js`      — Host-side Cordis Node plugin (ESM, Node 22+, built-in `node:sqlite`)
 *   2. `lib/mcp-bridge.js` — Lightweight stdio JSON-RPC MCP bridge for external Coding Pilots
 *   3. `lib/client.js`     — Browser-side DSH client module wrapped in
 *                            `window.__ModuleLoader__.load({ id, factory })` with inline CSS injection
 *   4. `lib/standalone-dashboard.js` — Self-contained standalone preview bundle (optional direct browser view)
 */
import { readFile, mkdir } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PKG = JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8'))
const PLUGIN_ID = PKG.name

// Exact DSH browser platform externals (from packages/client/web/src/platform.ts)
const DSH_CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

/** Inline plain `.css` imports as idempotent `<style data-plugin="...">` injectors. */
const inlineCssPlugin = {
  name: 'dsh-inline-css',
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, async (args) => {
      const css = await readFile(args.path, 'utf8')
      const tagId = `${PLUGIN_ID}/${basename(args.path)}`
      const contents = [
        `const css = ${JSON.stringify(css)};`,
        `const tagId = ${JSON.stringify(tagId)};`,
        `if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') === null) {`,
        `  const tag = document.createElement('style');`,
        `  tag.dataset.plugin = ${JSON.stringify(PLUGIN_ID)};`,
        `  tag.dataset.pluginCss = tagId;`,
        `  tag.textContent = css;`,
        `  document.head.appendChild(tag);`,
        `}`,
        `export default css;`,
      ].join('\n')
      return { contents, loader: 'js' }
    })
  },
}

await mkdir(resolve(ROOT, 'lib'), { recursive: true })

// 1. Host Cordis Node entry
await esbuild.build({
  entryPoints: [resolve(ROOT, 'src/host/index.ts')],
  outfile: resolve(ROOT, 'lib/index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external: ['node:*', '@deepseek-ai/*'],
})

// 2. Stdio MCP Bridge for external Coding Pilots
await esbuild.build({
  entryPoints: [resolve(ROOT, 'src/core/mcp-bridge.ts')],
  outfile: resolve(ROOT, 'lib/mcp-bridge.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  banner: { js: '#!/usr/bin/env node' },
  external: ['node:*'],
})

// 3. DSH Client Module Bundle (exact `window.__ModuleLoader__.load` contract)
await esbuild.build({
  entryPoints: [resolve(ROOT, 'src/client/index.tsx')],
  outfile: resolve(ROOT, 'lib/client.js'),
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  jsx: 'automatic',
  sourcemap: true,
  external: DSH_CLIENT_EXTERNALS,
  plugins: [inlineCssPlugin],
  banner: {
    js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`,
  },
  footer: {
    js: `return module.exports; } });`,
  },
})

// 4. Standalone Preview Bundle (bundles React for direct browser preview at /api/dsh-swarm/preview)
await esbuild.build({
  entryPoints: [resolve(ROOT, 'src/client/standalone.tsx')],
  outfile: resolve(ROOT, 'lib/standalone.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  jsx: 'automatic',
  minify: true,
  plugins: [inlineCssPlugin],
})

console.log(`Built ${PLUGIN_ID}: lib/index.js, lib/mcp-bridge.js, lib/client.js, lib/standalone.js`)
