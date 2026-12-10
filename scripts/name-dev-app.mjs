import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const bundle = fileURLToPath(new URL('../node_modules/electron/dist/Electron.app', import.meta.url))
if (process.platform !== 'darwin' || !existsSync(bundle)) process.exit(0)

// The Dock reads the bundle name. Editing Info.plist invalidates the signature, so sign the bundle again.
const plist = join(bundle, 'Contents', 'Info.plist')
const keys = ['CFBundleName', 'CFBundleDisplayName']
const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
try {
  const { development } = JSON.parse(readFileSync(new URL('../distribution.json', import.meta.url), 'utf8'))
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], options))
  if (keys.every(key => info[key] === development.name)) process.exit(0)
  for (const key of keys) {
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', development.name, plist], options)
  }
} catch {
  console.warn('The development app could not be renamed.')
  process.exit(0)
}

try {
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle], options)
} catch {
  console.warn('The renamed development app could not be signed.')
}
