import { z } from "zod"

export const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024
export const ArtifactPath = z.string().min(1).max(1024).refine(path =>
  !/[\\\p{Cc}]/u.test(path) && path.split("/").every(part => part && part !== "." && part !== ".."))
export const ArtifactPublication = z.object({
  id: z.string().guid(),
  name: z.string().min(1).max(255).regex(/^[^/\\\p{Cc}]+$/u),
  size: z.number().int().min(0).max(MAX_ARTIFACT_BYTES),
  path: ArtifactPath,
})
export const PreviewPort = z.number().int().min(1024).max(65535)
  .refine(port => ![8787, 8788, 8789, 18080, 44772].includes(port), "Choose an application port.")
export const PreviewPorts = z.array(PreviewPort).min(1).max(8)
  .refine(ports => new Set(ports).size === ports.length, "Choose distinct ports.")
export const PreviewName = z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/)
export const PreviewPublication = z.object({
  id: z.string().regex(/^[a-f0-9]{32}-[a-f0-9]{16}$/),
  name: PreviewName,
  port: PreviewPort,
  ports: PreviewPorts.optional(),
})
export type ArtifactPublication = z.infer<typeof ArtifactPublication>
export type PreviewPublication = z.infer<typeof PreviewPublication>
