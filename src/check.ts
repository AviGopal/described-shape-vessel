// SPDX-License-Identifier: MIT
import Ajv from "ajv"

const ajv = new Ajv({ strict: false })
const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {}

type ShapeIn = { read: string; keys_of: string; also?: string[] }
export const shapeIn = (schema: unknown, body: unknown, reads: Array<{ type: string; answer: unknown }>, at = ""): string[] => {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return []
  const s = schema as { "x-shape-in"?: ShapeIn; properties?: Record<string, unknown>; items?: unknown }
  const bad: string[] = []
  const rule = s["x-shape-in"]
  if (rule && typeof body === "string") {
    const keys = String(rule.keys_of).split(".").reduce<unknown>(
      (v, k) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined),
      reads.find((r) => r.type === rule.read)?.answer)
    const inKeys = typeof keys === "object" && keys !== null && !Array.isArray(keys) && Object.hasOwn(keys, body)
    const inAlso = Array.isArray(rule.also) && rule.also.includes(body)
    if (!inKeys && !inAlso) bad.push(`${at || "/"} ${JSON.stringify(body)} is not in ${rule.read}.${rule.keys_of}`)
  }
  if (s.properties && typeof body === "object" && body !== null && !Array.isArray(body)) {
    for (const [k, sub] of Object.entries(s.properties)) {
      if (k in body) bad.push(...shapeIn(sub, (body as Record<string, unknown>)[k], reads, `${at}/${k}`))
    }
  }
  if (s.items && Array.isArray(body)) body.forEach((v, i) => bad.push(...shapeIn(s.items, v, reads, `${at}/${i}`)))
  return bad
}

export const unseenIn = (schema: unknown, body: unknown, ids: Set<string>, at = "", dropping = false): Array<{ at: string; value: string }> => {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return []
  const s = schema as { "x-shown"?: boolean | "drop"; properties?: Record<string, unknown>; items?: unknown }
  const bad: Array<{ at: string; value: string }> = []
  if ((s["x-shown"] === true || (dropping && s["x-shown"] === "drop")) && typeof body === "string" && !ids.has(body)) {
    bad.push({ at: at || "/", value: body })
  }
  if (s.properties && typeof body === "object" && body !== null && !Array.isArray(body)) {
    for (const [k, sub] of Object.entries(s.properties)) {
      if (k in body) bad.push(...unseenIn(sub, (body as Record<string, unknown>)[k], ids, `${at}/${k}`, dropping))
    }
  }
  if (s.items && Array.isArray(body)) body.forEach((v, i) => bad.push(...unseenIn(s.items, v, ids, `${at}/${i}`, dropping)))
  return bad
}

export const shownIn = (schema: unknown, body: unknown, ids: Set<string>): string[] =>
  unseenIn(schema, body, ids).map((u) => `${u.at} ${JSON.stringify(u.value)} is not a row it was shown`)

export type SeqResolved = Array<{ at: string; seq: string; id: string }>
export const seqsToIds = (schema: unknown, body: unknown, bySeq: Map<string, string>, resolved: SeqResolved = [], at = ""): unknown => {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return body
  const s = schema as { "x-shown"?: boolean | "drop"; properties?: Record<string, unknown>; items?: unknown }
  if ((s["x-shown"] === true || s["x-shown"] === "drop") && typeof body === "string") {
    const id = bySeq.get(body)
    if (id === undefined) return body
    resolved.push({ at: at || "/", seq: body, id })
    return id
  }
  if (s.properties && typeof body === "object" && body !== null && !Array.isArray(body)) {
    const out: Record<string, unknown> = { ...(body as Record<string, unknown>) }
    for (const [k, sub] of Object.entries(s.properties)) if (k in out) out[k] = seqsToIds(sub, out[k], bySeq, resolved, `${at}/${k}`)
    return out
  }
  if (s.items && Array.isArray(body)) return body.map((v, i) => seqsToIds(s.items, v, bySeq, resolved, `${at}/${i}`))
  return body
}

export type ShownDropped = Array<{ at: string; value: string }>
const GONE = Symbol("dropped")
export const dropUnshown = (schema: unknown, body: unknown, ids: Set<string>, dropped: ShownDropped = []): unknown => {
  const go = (sub: unknown, val: unknown, at: string): unknown => {
    if (typeof sub !== "object" || sub === null || Array.isArray(sub)) return val
    const s = sub as { "x-shown"?: boolean | "drop"; properties?: Record<string, unknown>; items?: unknown; maxItems?: unknown }
    if (s["x-shown"] === "drop" && typeof val === "string" && !ids.has(val)) {
      dropped.push({ at: at || "/", value: val })
      return GONE
    }
    if (s.properties && typeof val === "object" && val !== null && !Array.isArray(val)) {
      const out: Record<string, unknown> = { ...(val as Record<string, unknown>) }
      for (const [k, child] of Object.entries(s.properties)) {
        if (!(k in out)) continue
        const v = go(child, out[k], `${at}/${k}`)
        if (v === GONE) delete out[k]
        else out[k] = v
      }
      return out
    }
    if (s.items && Array.isArray(val)) {
      const from = dropped.length
      const kept = val.map((v, i) => go(s.items, v, `${at}/${i}`)).filter((v) => v !== GONE)
      if (typeof s.maxItems === "number") dropped.splice(from + s.maxItems)
      return kept
    }
    return val
  }
  const out = go(schema, body, "")
  return out === GONE ? undefined : out
}

export const matches = (r: Record<string, unknown>, e: unknown): boolean => {
  if (typeof e === "string") return String(r.shape) === e
  if (typeof e !== "object" || e === null) return false
  const { shape, where } = e as { shape?: unknown; where?: Record<string, unknown> }
  return String(r.shape) === String(shape) && Object.entries(where ?? {}).every(([k, v]) =>
    v === null ? (r[k] === undefined || r[k] === null) : Array.isArray(v) ? v.includes(r[k]) : r[k] === v)
}

export const check = (schema: object, body: unknown): { ok: boolean; errors: string } => {
  const validate = ajv.compile(schema)
  return validate(body) ? { ok: true, errors: "" } : { ok: false, errors: ajv.errorsText(validate.errors) }
}

const NON_CONSTITUTIONAL_FORBIDDEN = new Set([
  "answer", "due", "request", "world_changed", "owner_seeded",
  "outcome", "activity_template", "gap", "gapObservation", "stability", "person_wait", "ask_state",
  "authentication", "failure", "hop", "posterior", "record_lapsed", "record_read",
  "record_summary", "record_wait", "record_wait_exact", "record_write", "selection",
  "channel", "shape_schema", "shape_description", "arm", "prior", "requires", "credits",
  "repository", "rhythm", "failure_rule", "infra_window", "hold_fact", "wait_bound",
])

export const nonConstitutionalTargetIn = (schema: unknown, body: unknown, extraReserved?: ReadonlySet<string>): string[] => {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema) || (schema as Record<string, unknown>)["x-non-constitutional-target"] !== true) return []
  const b = asRecord(body)
  const bad: string[] = []
  const target = typeof b.target === "string" ? b.target.trim() : ""
  if (target === "" || NON_CONSTITUTIONAL_FORBIDDEN.has(target) || extraReserved?.has(target) === true) {
    bad.push(`/target ${JSON.stringify(b.target ?? null)} is a constitutional shape reserved for owner schemas`)
  }
  if (b.ask === true || [b.inputs ?? []].flat().some((e) => typeof e === "object" && e !== null && (e as { ask?: unknown }).ask === true)) {
    bad.push("/inputs open shape_schema may not declare ask: true")
  }
  if (typeof b.schema !== "object" || b.schema === null || Array.isArray(b.schema)) {
    bad.push("/schema must be a JSON Schema object")
  } else {
    try {
      if (!ajv.validateSchema(b.schema as object)) bad.push(`/schema invalid JSON Schema: ${ajv.errorsText(ajv.errors)}`)
      else ajv.compile(b.schema as object)
    } catch (e) {
      bad.push(`/schema invalid JSON Schema: ${String((e as Error)?.message ?? e)}`)
    }
  }
  return bad
}
