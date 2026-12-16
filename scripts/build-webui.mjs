#!/usr/bin/env node
/**
 * Bundles the modular ES sources in `webui-src/` into the single browser-ready ESM module
 * `webui/index.js` loaded by LuckyLilliaBot's WebUI import map.
 */
import { build } from 'esbuild'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entryFile = resolve(repoRoot, 'webui-src/index.js')
const outputFile = resolve(repoRoot, 'webui/index.js')

const EXTERNAL_IMPORTS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  '@luckylillia/plugin-sdk/webui',
  '@luckylillia-dev/plugin-sdk/webui',
]

await build({
  entryPoints: [entryFile],
  outfile: outputFile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: false,
  charset: 'utf8',
  external: EXTERNAL_IMPORTS,
  banner: {
    js: '// Generated from webui-src/ via scripts/build-webui.mjs — do not edit directly.',
  },
})
