import { z } from "zod"

export const MAX_UPLOADS = 8
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
export const ATTACHMENT_PROMPT = "Please inspect the attached files."
export const UploadIds = z.array(z.string().uuid()).min(1).max(MAX_UPLOADS)
  .refine(ids => new Set(ids).size === ids.length, "Each attachment must be unique.")
export const Upload = z.object({ id: z.string().uuid(), name: z.string(), size: z.number().int().positive() })
export type Upload = z.infer<typeof Upload>

export const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif)$/i
const textExtensions = /\.(txt|text|md|markdown|mdx|csv|tsv|json|jsonl|ndjson|log|xml|yaml|yml|toml|ini|sql|diff|patch|css|html?|js|jsx|mjs|cjs|ts|tsx|py|go|rs|rb|java|kt|swift|sh|bash|zsh|c|cc|cpp|h|hpp|cs|php|vue|svelte|r|scala|lua|ipynb)$/i

export function uploadError({ name, size }: Pick<Upload, "name" | "size">) {
  if (!size) return "Choose a non-empty file."
  if (size > MAX_UPLOAD_BYTES) return "Choose a file up to 20 MiB."
  if (!name.trim() || name.length > 255 || /[\\/\p{Cc}]/u.test(name)) return "Choose a valid filename."
  if (!IMAGE_EXTENSIONS.test(name) && !textExtensions.test(name) && !/\.(zip|pdf)$/i.test(name)) {
    return "Choose a PNG, JPEG, WebP, GIF, PDF, ZIP, text or source file."
  }
}
