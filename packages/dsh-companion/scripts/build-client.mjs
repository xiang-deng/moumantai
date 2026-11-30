/**
 * Bundle `src/client.tsx` into DSH `0.2.2`'s lazy-CJS browser plugin format:
 *
 *   window.__ModuleLoader__.load({
 *     id: "@moumantai/dsh-companion",
 *     factory: (require) => {
 *       var module = { exports: {} };
 *       var exports = module.exports;
 *       ...bundled CJS...
 *       return module.exports;
 *     }
 *   });
 *
 * Every module in DSH's seeded `PLATFORM_MODULES` table stays external so the
 * bundle shares the exact React, Cordis, and Slot registry instances with DSH
 * Desktop / DSH Web.
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const PKG_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const ENTRY = path.join(PKG_DIR, 'src', 'client.tsx')
const OUT_FILE = path.join(PKG_DIR, 'lib', 'client.js')
const PKG_ID = '@moumantai/dsh-companion'

const PLATFORM_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

const result = await build({
  entryPoints: [ENTRY],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  loader: { '.css': 'text' },
  sourcemap: false,
  minify: true,
  external: PLATFORM_EXTERNALS,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
})

const code = result.outputFiles[0]?.text ?? ''
const wrapped =
  `window.__ModuleLoader__.load({id:${JSON.stringify(PKG_ID)},factory:function(require){\n` +
  `var module={exports:{}};\nvar exports=module.exports;\n` +
  code +
  `\nreturn module.exports;\n}});\n`

mkdirSync(path.dirname(OUT_FILE), { recursive: true })
writeFileSync(OUT_FILE, wrapped, 'utf8')
console.log(`built ${path.relative(PKG_DIR, OUT_FILE)} (${wrapped.length} bytes)`)
