// Token estimates. Everything here is approximate and shown with "≈"; the
// report scales item estimates so their sum matches the engine's own
// `Messages` figure from /context (see calibrate).

/** Text: ≈4 characters per token. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4)

/** Used when an image's size can't be read from its header. */
export const IMAGE_FALLBACK_TOKENS = 1600
/** Images are downscaled to this long edge before the model sees them. */
const MAX_EDGE = 1568
/** ...and to at most about this many pixels. */
const MAX_PIXELS = 1_150_000

/** Tokens for an image of w×h pixels, after the API's downscaling (≈ w·h/750). */
export function imageTokensForSize(width: number, height: number): number {
  if (!(width > 0 && height > 0)) return IMAGE_FALLBACK_TOKENS
  let w = width
  let h = height
  const edge = Math.min(1, MAX_EDGE / Math.max(w, h))
  w *= edge
  h *= edge
  if (w * h > MAX_PIXELS) {
    const s = Math.sqrt(MAX_PIXELS / (w * h))
    w *= s
    h *= s
  }
  return Math.ceil((w * h) / 750)
}

/** Decode the first `bytes` bytes of a base64 string. */
function headBytes(base64: string, bytes: number): Uint8Array {
  const chars = Math.min(base64.length, Math.ceil(bytes / 3) * 4)
  let bin: string
  try {
    bin = atob(base64.slice(0, chars - (chars % 4)))
  } catch {
    return new Uint8Array()
  }
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

const be16 = (b: Uint8Array, i: number) => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0)
const be32 = (b: Uint8Array, i: number) => ((be16(b, i) << 16) | be16(b, i + 2)) >>> 0
const le16 = (b: Uint8Array, i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8)

/** Width and height from a PNG, GIF or JPEG header, or undefined. */
export function imageSize(base64: string): { width: number; height: number } | undefined {
  const b = headBytes(base64, 32)
  // PNG: \x89PNG, IHDR width/height at 16 and 20.
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { width: be32(b, 16), height: be32(b, 20) }
  }
  // GIF: "GIF8", little-endian width/height at 6 and 8.
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { width: le16(b, 6), height: le16(b, 8) }
  }
  // JPEG: walk the segments to a start-of-frame marker.
  if (b[0] === 0xff && b[1] === 0xd8) {
    const j = headBytes(base64, 128 * 1024)
    let i = 2
    while (i + 9 < j.length) {
      if (j[i] !== 0xff) return undefined
      const marker = j[i + 1] ?? 0
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof) return { width: be16(j, i + 7), height: be16(j, i + 5) }
      i += 2 + be16(j, i + 2)
    }
  }
  return undefined
}

/** Tokens for a base64 image block's data. */
export function imageTokens(base64: string): number {
  const size = imageSize(base64)
  return size ? imageTokensForSize(size.width, size.height) : IMAGE_FALLBACK_TOKENS
}

/**
 * Scale factor that makes our per-item estimates add up to the engine's
 * Messages figure. Clamped, so a bad reading can't distort the view much;
 * 1 when there's nothing to calibrate against.
 */
export function calibrate(ourTotal: number, engineMessagesTokens: number | undefined): number {
  if (!engineMessagesTokens || ourTotal <= 0) return 1
  return Math.min(2, Math.max(0.5, engineMessagesTokens / ourTotal))
}
