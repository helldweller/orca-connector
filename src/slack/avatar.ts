import { createHash } from 'node:crypto'
import { z } from 'zod'

export const AVATAR_REQUEST_BYTES = 3 * 1024 * 1024
const Avatar = z.discriminatedUnion('kind', [
  z.object({ v: z.literal(1), kind: z.literal('mascot'), id: z.string().min(1) }),
  z.object({ v: z.literal(1), kind: z.literal('upload'), version: z.string().min(1), png: z.string() })
])
/** The signature, then the length and name of the header chunk. */
const PNG_START = Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 'latin1')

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

/** No stricter than Orca's own check: it sends a picture refused here again every minute. Slack decodes it. */
function slackPng(png: Buffer): boolean {
  if (png.length < 24 || !png.subarray(0, 16).equals(PNG_START)) {
    return false
  }
  return [png.readUInt32BE(16), png.readUInt32BE(20)].every((side) => side >= 512 && side <= 2000)
}
