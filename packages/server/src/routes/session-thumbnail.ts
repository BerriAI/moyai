import sharp from "sharp"

/** Twice the size the sidebar draws it, for sharp screens. */
const THUMBNAIL_SIZE = 64

/** A small square still of an image, or nothing when the bytes are not an image sharp can read. */
export async function sessionThumbnail(bytes: Buffer): Promise<Buffer | undefined> {
  try {
    return await sharp(bytes, { limitInputPixels: 64_000_000 })
      .rotate()
      .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: "cover", position: "top" })
      .webp({ quality: 72 })
      .toBuffer()
  } catch {
    return undefined
  }
}
