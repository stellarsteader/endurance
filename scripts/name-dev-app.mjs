import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const electron = fileURLToPath(new URL('../node_modules/electron', import.meta.url))
const dist = join(electron, 'dist')
const stock = join(dist, 'Electron.app')
const pathFile = join(electron, 'path.txt')
const binary = 'Contents/MacOS/Electron'
const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
const read = file => readFileSync(file, 'utf8')

function developmentName() {
  const { development: { name } } = JSON.parse(read(new URL('../distribution.json', import.meta.url)))
  if (!name || basename(name) !== name) throw new Error('Invalid development bundle name')
  return name
}

function hasCurrentInstallation() {
  if (process.platform !== 'darwin' || existsSync(stock)) return false
  const overrides = ['ELECTRON_OVERRIDE_DIST_PATH', 'ELECTRON_INSTALL_PLATFORM', 'ELECTRON_INSTALL_ARCH', 'npm_config_platform', 'npm_config_arch']
  if (overrides.some(key => process.env[key])) return false
  try {
    const relative = join(developmentName() + '.app', binary)
    return existsSync(join(dist, relative)) && read(pathFile) === relative &&
      read(join(dist, 'version')) === JSON.parse(read(join(electron, 'package.json'))).version
  } catch {
    return false
  }
}

function register(flag, path) {
  try {
    execFileSync(lsregister, [flag, path], options)
  } catch (error) {
    console.warn('Could not update LaunchServices:', error.message)
  }
}

function prepare() {
  const name = developmentName()
  const relative = join(name + '.app', binary)
  const bundle = join(dist, name + '.app')
  const source = existsSync(stock) ? stock : bundle
  if (!existsSync(source)) return
  if (!existsSync(join(source, binary))) throw new Error('Missing Electron executable in ' + source)

  const moving = source !== bundle
  const plist = join(source, 'Contents', 'Info.plist')
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], options))
  const icon = new URL('../resources/icons/icon-dev.icns', import.meta.url)
  const destination = join(source, 'Contents', 'Resources', 'electron.icns')
  let changed = moving
  for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
    if (info[key] === name) continue
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', name, plist], options)
    changed = true
  }
  if (!existsSync(destination) || !readFileSync(icon).equals(readFileSync(destination))) {
    copyFileSync(icon, destination)
    changed = true
  }

  // A previous run may have written the metadata and then failed to sign.
  if (changed || spawnSync('/usr/bin/codesign', ['-v', source]).status !== 0) {
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', source], options)
    const now = new Date()
    utimesSync(source, now, now)
  }

  if (moving) {
    register('-u', stock)
    // A fresh extraction takes precedence over an older, already branded installation.
    if (existsSync(bundle)) rmSync(bundle, { recursive: true })
    renameSync(stock, bundle)
  }
  if (!existsSync(pathFile) || read(pathFile) !== relative) {
    writeFileSync(pathFile + '.tmp', relative)
    renameSync(pathFile + '.tmp', pathFile)
  }
  register('-f', bundle)
}

// Electron's installer accepts only its stock path.txt, even when the renamed binary is current.
if (process.argv.includes('--install') && !hasCurrentInstallation()) {
  const installed = spawnSync(process.execPath, [join(electron, 'install.js')], { stdio: 'inherit' })
  if (installed.status !== 0) process.exit(installed.status ?? 1)
}

if (process.platform === 'darwin') {
  try {
    prepare()
  } catch (error) {
    console.warn('Could not prepare the development app:', error.message)
  }
}
