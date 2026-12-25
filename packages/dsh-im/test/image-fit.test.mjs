import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from '../../../test/tmp.mjs'

const { shouldShrinkImage, shrinkImage } = await import('../lib/image-fit.js')

test('only oversized static images are selected for shrinking', () => {
  assert.equal(shouldShrinkImage({ mime: 'image/png', bytes: 18 * 1024 * 1024 }), true)
  assert.equal(shouldShrinkImage({ mime: 'image/webp', bytes: 5 * 1024 * 1024 }), true)
  assert.equal(shouldShrinkImage({ mime: 'image/png', bytes: 1024 }), false)
  assert.equal(shouldShrinkImage({ mime: 'image/gif', bytes: 18 * 1024 * 1024 }), false)
  assert.equal(shouldShrinkImage({ mime: 'application/pdf', bytes: 18 * 1024 * 1024 }), false)
})

test('shrinkImage retries resize and quality steps until the image fits', async () => {
  const outDir = tempDir('ouk-image-fit-')
  const calls = []
  const run = async (command, args) => {
    calls.push({ command, args })
    const output = args.at(-1)
    await fsp.writeFile(output, Buffer.alloc(calls.length === 1 ? 200 : 50))
  }
  const result = await shrinkImage(path.join(outDir, '源图.png'), { outDir, targetBytes: 100, run })
  assert.equal(calls.length, 2)
  assert.ok(calls.every((call) => call.command === 'magick'))
  assert.match(calls[0].args.join(' '), /-resize 2560x2560>/)
  assert.equal(result.name, '源图.jpg')
  assert.equal(result.mime, 'image/jpeg')
  assert.equal(result.bytes, 50)
  assert.equal(fs.existsSync(result.path), true)
})

test('shrinkImage removes its temporary output when it cannot get under the target', async () => {
  const outDir = tempDir('ouk-image-fit-')
  const run = async (_command, args) => {
    await fsp.writeFile(args.at(-1), Buffer.alloc(200))
  }
  await assert.rejects(
    () => shrinkImage(path.join(outDir, 'source.png'), { outDir, targetBytes: 100, run }),
    /图片压缩后仍有/,
  )
  assert.deepEqual(fs.readdirSync(outDir), [])
})
