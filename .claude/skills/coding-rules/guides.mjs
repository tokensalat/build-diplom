#!/usr/bin/env node
// The language guides that fit these files. bead.mjs imports it; anyone else runs: node guides.mjs <file>...
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const GUIDES = { 'ts.md': /\.[cm]?[jt]sx?$/ }

export const guides = files => Object.entries(GUIDES)
  .filter(([, fits]) => files.some(f => fits.test(f)))
  .map(([name]) => readFileSync(new URL(name, import.meta.url), 'utf8'))

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(guides(process.argv.slice(2)).join('\n'))
