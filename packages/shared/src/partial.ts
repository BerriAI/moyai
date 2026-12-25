import { z } from "zod"

type WithoutDefault<T> = T extends z.ZodDefault<infer Inner> ? Inner : T

/**
 * Makes keys optional the way a partial update needs: a key the caller leaves out stays
 * out, even when its field has a default. Zod's own `.partial()` fills the default in,
 * which would overwrite the stored value.
 */
export function partialUpdate<S extends z.ZodRawShape, C extends z.core.$ZodObjectConfig, K extends keyof S = keyof S>(
  schema: z.ZodObject<S, C>, keys?: readonly K[],
) {
  const chosen = new Set<PropertyKey>(keys ?? Object.keys(schema.shape))
  const shape = Object.fromEntries(Object.entries(schema.shape).filter(([key]) => chosen.has(key)).map(([key, field]) =>
    [key, z.optional(field instanceof z.ZodDefault ? field.unwrap() : field)]))
  return schema.extend(shape as { [P in K]: z.ZodOptional<WithoutDefault<S[P]>> })
}
