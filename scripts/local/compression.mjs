// just-bash's browser entry imports node:zlib even for uncompressed input.
export const constants = {}
export function gzipSync() {
  throw new Error("Compression is unavailable in the browser sandbox")
}
export const gunzipSync = gzipSync
