import { copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

function chunk(type, bytes) {
  const block = Buffer.alloc(12 + bytes.length)
  block.writeUInt32BE(bytes.length, 0)
  block.write(type, 4, 'ascii')
  bytes.copy(block, 8)
  block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4)
  return block
}

// 两端用同一组像素生成可解码的 PNG，允许不同 zlib 实现产生不同压缩字节。
export function gradient(width, height, level) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 2], 8)
  const pixels = Buffer.alloc((1 + width * 3) * height)
  for (let y = 0; y < height; y++) {
    let start = y * (1 + width * 3) + 1
    for (let x = 0; x < width; x++) {
      pixels[start++] = Math.round(255 * x / (width - 1))
      pixels[start++] = Math.round(255 * y / (height - 1))
      pixels[start++] = 64
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header), chunk('IDAT', deflateSync(pixels, { level })), chunk('IEND', Buffer.alloc(0)),
  ])
}

export async function writeSamples(directory) {
  for (const name of ['circle.png', 'square.jpg']) {
    await copyFile(new URL('./images/' + name, import.meta.url), join(directory, name))
  }
  // 大图不压缩，以便请求和响应都超过 1 MiB。小图只用作原生像素对照。
  await writeFile(join(directory, 'gradient.png'), gradient(768, 512, 0))
  await writeFile(join(directory, 'expected.png'), gradient(384, 216, 6))
}
