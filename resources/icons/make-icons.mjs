// Regenerate the macOS development icon with `node resources/icons/make-icons.mjs`.
// Requires macOS iconutil and ImageMagick. Reuse each release frame so its size-specific artwork is preserved.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const icons = fileURLToPath(new URL('./', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'endurance-dev-icon-'))
const release = join(work, 'release.iconset')
const dev = join(work, 'dev.iconset')

// Map the black tile and port to Cobalt, preserving white and the alpha channel.
function recolourFrame(source, destination) {
  // iconutil stores the 16 and 32 pt 1x frames as premultiplied ARGB. Other frames retain their PNG encoding.
  const legacyFrame = source.endsWith('/icon_16x16.png') || source.endsWith('/icon_32x32.png')
  const premultiply = legacyFrame ? ['-fx', 'u * u.a'] : []
  execFileSync('magick', [source, '-channel', 'RGB', '+level-colors', '#225CC0,white',
    ...premultiply, '+channel', '-strip', '-define', 'png:color-type=6', destination])
}

try {
  execFileSync('iconutil', ['-c', 'iconset', join(icons, 'icon.icns'), '-o', release])
  mkdirSync(dev)
  for (const frame of readdirSync(release)) recolourFrame(join(release, frame), join(dev, frame))
  const icns = join(work, 'icon-dev.icns')
  execFileSync('iconutil', ['-c', 'icns', dev, '-o', icns])
  copyFileSync(icns, join(icons, 'icon-dev.icns'))
  copyFileSync(join(dev, 'icon_512x512@2x.png'), join(icons, 'icon-dev.png'))
} finally {
  rmSync(work, { recursive: true, force: true })
}
