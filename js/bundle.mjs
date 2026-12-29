import { build } from 'esbuild'

const [, , entry, outfile] = process.argv
if (!entry || !outfile) throw new Error('Usage: node bundle.mjs entry.ts output.cjs')
await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2020',
  legalComments: 'external',
})
