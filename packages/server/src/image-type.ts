// Preview raster formats only. Never let file names or MIME hints select
// active content on the application's origin.
export function imageType(head: Buffer) {
  if (head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png"
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg"
  if (/^GIF8[79]a$/.test(head.toString("latin1", 0, 6))) return "image/gif"
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp"
}
