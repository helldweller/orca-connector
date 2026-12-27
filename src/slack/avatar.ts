import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { z } from 'zod'

export const AVATAR_REQUEST_BYTES = 3 * 1024 * 1024
const Avatar = z.discriminatedUnion('kind', [
  z.object({ v: z.literal(1), kind: z.literal('mascot'), id: z.string().min(1) }),
  z.object({ v: z.literal(1), kind: z.literal('upload'), version: z.string().min(1).max(128), png: z.string() })
])
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const PNG_DEPTHS: Partial<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16]
}

export type AvatarUpload = { kind: 'upload'; version: string; png: Buffer<ArrayBuffer> }

export function readAvatar(body: unknown): AvatarUpload | { kind: 'mascot' } | undefined {
  const parsed = Avatar.safeParse(body)
  if (!parsed.success) {
    return undefined
  }
  const { data } = parsed
  if (data.kind === 'mascot') {
    return { kind: 'mascot' }
  }
  const png = Buffer.from(data.png, 'base64')
  if (png.toString('base64') !== data.png || !slackPng(png)) {
    return undefined
  }
  // Keep the version's fingerprint so the database only gets a bounded marker.
  return { kind: 'upload', png, version: createHash('sha256').update(data.version).digest('hex') }
}

/** Checks the PNG container and Slack's dimensions. Slack decodes the pixels. */
function slackPng(png: Buffer): boolean {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.readUInt32BE(8) !== 13 ||
      png.toString('latin1', 12, 16) !== 'IHDR') {
    return false
  }
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width < 512 || width > 2000 || height < 512 || height > 2000 ||
      !PNG_DEPTHS[png[25]!]?.includes(png[24]!) || png[26] !== 0 || png[27] !== 0 || png[28]! > 1) {
    return false
  }
  let imageBytes = 0
  for (let at = 8; at + 12 <= png.length;) {
    const size = png.readUInt32BE(at)
    const end = at + 8 + size
    if (end + 4 > png.length || crc32(png.subarray(at + 4, end)) !== png.readUInt32BE(end)) {
      return false
    }
    switch (png.toString('latin1', at + 4, at + 8)) {
      case 'IHDR':
        if (at !== 8) return false
        break
      case 'IDAT':
        imageBytes += size
        break
      case 'IEND':
        return size === 0 && imageBytes > 0 && end + 4 === png.length
    }
    at = end + 4
  }
  return false
}
