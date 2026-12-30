import { z } from "zod"

// Media an agent shows inline in chat with send_file. Sizes match web uploads.
export const MAX_SHARED_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_SHARED_VIDEO_BYTES = 50 * 1024 * 1024
// Enough bytes to identify every supported format.
export const MEDIA_SNIFF_BYTES = 64

const types = {
  "image/png": { kind: "image", extension: "png" },
  "image/jpeg": { kind: "image", extension: "jpg" },
  "image/gif": { kind: "image", extension: "gif" },
  "image/webp": { kind: "image", extension: "webp" },
  "video/mp4": { kind: "video", extension: "mp4" },
  "video/webm": { kind: "video", extension: "webm" },
} as const
export type SharedMediaType = keyof typeof types
export type SharedMediaKind = (typeof types)[SharedMediaType]["kind"]

// ISO base media brands browsers play as video. Excludes audio-only (M4A),
// QuickTime and still-image (HEIF/AVIF) brands.
const videoBrands = new Set(["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash", "MSNV"])
// EBML DocType element (0x4282) with any length encoding of 4, then "webm".
// Matroska shares the EBML header, so the DocType keeps MKV out.
const webmDocType = /\x42\x82(?:\x84|\x40\x04|\x20\x00\x04|\x10\x00\x00\x04)webm/

// Derive the type from bytes only. Never let names or MIME hints select
// active content on the application's origin.
export function sharedMediaType(head: Uint8Array): SharedMediaType | undefined {
  const text = Array.from(head.subarray(0, MEDIA_SNIFF_BYTES), byte => String.fromCharCode(byte)).join("")
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png"
  if (text.startsWith("\xff\xd8\xff")) return "image/jpeg"
  if (/^GIF8[79]a/.test(text)) return "image/gif"
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp"
  if (text.slice(4, 8) === "ftyp" && videoBrands.has(text.slice(8, 12))) return "video/mp4"
  if (text.startsWith("\x1a\x45\xdf\xa3") && webmDocType.test(text)) return "video/webm"
}

/** Types the file panel plays or draws from a workspace path. Images have their own route. */
export const WORKSPACE_MEDIA_TYPES = ["application/pdf", "video/mp4", "video/webm"] as const
export type WorkspaceMediaType = (typeof WORKSPACE_MEDIA_TYPES)[number]

export function workspaceMediaType(head: Uint8Array): WorkspaceMediaType | undefined {
  if (String.fromCharCode(...head.subarray(0, 5)) === "%PDF-") return "application/pdf"
  const type = sharedMediaType(head)
  return type === "video/mp4" || type === "video/webm" ? type : undefined
}

export function sharedMediaInfo(type: SharedMediaType) {
  const { kind, extension } = types[type]
  return { kind, extension, maxBytes: kind === "video" ? MAX_SHARED_VIDEO_BYTES : MAX_SHARED_IMAGE_BYTES }
}

export const SharedMediaName = z.string().regex(/^[a-f0-9-]{36}\.(png|jpg|gif|webp|mp4|webm)$/)
export const SharedFile = z.object({
  name: SharedMediaName,
  kind: z.enum(["image", "video"]),
  mimeType: z.enum(Object.keys(types) as [SharedMediaType, ...SharedMediaType[]]),
  size: z.number().int().min(1).max(MAX_SHARED_VIDEO_BYTES),
  // The workspace file name, for display and downloads only.
  filename: z.string().min(1).max(255).regex(/^[^/\\\p{Cc}]+$/u),
  text: z.string().max(4000).optional(),
})
export type SharedFile = z.infer<typeof SharedFile>

// The runner sends a JSON prefix of this length, then the file bytes. JSON escapes a string unit to at most 6 bytes
// ("\u001f"), so the largest allowed caption, file name and request key fit with room to spare.
export const MAX_SHARED_FILE_PREFIX_BYTES = 32 * 1024
export const SharedFileUpload = z.object({
  writerEpoch: z.number().int().positive(),
  requestKey: z.string().min(1).max(200),
  filename: SharedFile.shape.filename,
  text: SharedFile.shape.text,
}).strict()
export type SharedFileUpload = z.infer<typeof SharedFileUpload>
