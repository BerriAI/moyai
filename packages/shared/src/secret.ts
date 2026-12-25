import { z } from "zod"

/**
 * A credential that works outside the sandbox. A log or a JSON body gets "[secret]", and a
 * template string throws. Use `reveal` at the one place that sends it.
 */
export class Secret {
  readonly #value: string

  constructor(value: string) {
    this.#value = value
  }

  static reveal(secret: Secret): string {
    return secret.#value
  }

  toString(): never {
    throw new TypeError("A Secret has no string form. Call reveal() where it is sent.")
  }

  toJSON(): string {
    return "[secret]"
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[secret]"
  }
}

export const reveal = Secret.reveal

/** Wraps a credential where it is made. An empty or missing value has no secret to hold. */
export function seal(value: string | null | undefined): Secret | undefined {
  return value ? new Secret(value) : undefined
}

const held = z.instanceof(Secret)
const heldOrAbsent = held.optional()

/** A string on the wire and a `Secret` in code. `wire` validates the string. */
export function secret(wire: z.ZodType<string, string> = z.string().min(1)) {
  return z.codec(wire, held, { decode: value => new Secret(value), encode: reveal })
}

/** Like `secret`, for a field the sender may leave as an empty string. Empty reads as absent. */
export function secretOrEmpty() {
  return z.codec(z.string(), heldOrAbsent, {
    decode: value => value ? new Secret(value) : undefined,
    encode: value => value ? reveal(value) : "",
  })
}

/** Every secret inside a value, wherever it is. */
export function secretsIn(value: unknown): Secret[] {
  if (value instanceof Secret) return [value]
  return value && typeof value === "object" ? Object.values(value).flatMap(secretsIn) : []
}

const plainKinds = new Set(["string", "number", "boolean", "enum", "literal", "null", "unknown"])

/**
 * Where a schema holds secrets, as dotted paths. A record's values are listed under `*`.
 * Throws on a kind of schema it cannot look inside, so a secret is never missed in silence.
 */
export function secretPaths(schema: z.ZodType, path: string[] = []): string[] {
  const inside = (child: unknown, ...keys: string[]) => secretPaths(child as z.ZodType, [...path, ...keys])
  if (schema instanceof z.ZodCodec && (schema.out === held || schema.out === heldOrAbsent)) return [path.join(".")]
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) return inside(schema.unwrap())
  if (schema instanceof z.ZodObject) return Object.entries(schema.shape).flatMap(([key, field]) => inside(field, key))
  if (schema instanceof z.ZodRecord) return inside(schema.valueType, "*")
  if (schema instanceof z.ZodArray) return inside(schema.element, "*")
  if (schema instanceof z.ZodUnion) return [...new Set(schema.options.flatMap(option => inside(option)))]
  if (plainKinds.has(schema.type)) return []
  throw new Error(`secretPaths cannot look inside a ${schema.type} schema at "${path.join(".")}"`)
}
