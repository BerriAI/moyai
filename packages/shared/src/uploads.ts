import { z } from "zod"

export const MAX_UPLOADS = 8
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
/** What a send answers when the server no longer holds a file it names. The composer then uploads its files again. */
export const UPLOAD_UNAVAILABLE = "An attachment expired or is unavailable. Remove it and attach it again."
export const UPLOAD_CONTENT_TYPE = "application/vnd.moyai.upload"
export const ATTACHMENT_PROMPT = "Please inspect the attached files."
export const Upload = z.object({ id: z.string().min(1), name: z.string(), size: z.number().int().positive() })
export type Upload = z.infer<typeof Upload>
export const UploadIds = z.array(z.string().uuid()).min(1).max(MAX_UPLOADS)
  .refine(ids => new Set(ids).size === ids.length, "Attach each file once.").optional()

export const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif)$/i
export const VIDEO_EXTENSIONS = /\.(mp4|m4v|webm)$/i
export const TEXT_EXTENSIONS = /\.(txt|text|md|markdown|mdx|csv|tsv|json|jsonl|ndjson|log|xml|yaml|yml|toml|ini|sql|diff|patch|css|html?|js|jsx|mjs|cjs|ts|tsx|py|go|rs|rb|java|kt|swift|sh|bash|zsh|c|cc|cpp|h|hpp|cs|php|vue|svelte|r|scala|lua|ipynb)$/i

export function uploadError({ name, size }: Pick<Upload, "name" | "size">) {
  if (!size) return "Choose a non-empty file."
  if (size > MAX_UPLOAD_BYTES) return "Choose a file up to 50 MiB."
  if (!name.trim() || name.length > 255 || /[\\/\p{Cc}]/u.test(name)) return "Choose a valid filename."
  if (!IMAGE_EXTENSIONS.test(name) && !TEXT_EXTENSIONS.test(name) && !/\.(zip|pdf)$/i.test(name)) {
    return "Choose a PNG, JPEG, WebP, GIF, PDF, ZIP, text or source file."
  }
}
