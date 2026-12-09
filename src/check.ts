// SPDX-License-Identifier: MIT
import Ajv from "ajv"

const ajv = new Ajv({ strict: false })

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

export const matches = (r: Record<string, unknown>, e: unknown, answersOf?: (r: Record<string, unknown>) => boolean): boolean => {
  if (typeof e === "string") return String(r.shape) === e
  if (typeof e !== "object" || e === null) return false
  const { shape, where, answers_a_call } = e as { shape?: unknown; where?: Record<string, unknown>; answers_a_call?: unknown }
  const okShape = answers_a_call === true ? answersOf?.(r) === true : String(r.shape) === String(shape)
  return okShape && Object.entries(where ?? {}).every(([k, v]) =>
    v === null ? (r[k] === undefined || r[k] === null) : Array.isArray(v) ? v.includes(r[k]) : r[k] === v)
}

const CONSTITUTIONAL_TARGETS = new Set([
  "answer", "due", "request", "world_changed", "request_acts", "owner_seeded",
  "outcome", "activity_template", "gap", "gapObservation", "gap_observation",
  "stability", "person_wait", "ask_state", "authentication", "failure", "hop",
  "posterior", "record_lapsed", "record_read", "record_summary", "record_wait",
  "record_wait_exact", "record_write", "selection", "channel", "shape_schema",
  "shape_description", "arm", "prior", "requires", "credits", "repository",
  "rhythm", "failure_rule", "infra_window", "hold_fact", "wait_bound",
  "stall_rule", "suite_bound", "land_verdict", "interpolate",
])
const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"])
const TARGET_RE = /^[a-z][a-z0-9_]{2,63}$/
const FIELD_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/

export const check = (schema: object, body: unknown): { ok: boolean; errors: string } => {
  const validate = ajv.compile(schema)
  if (!validate(body)) return { ok: false, errors: ajv.errorsText(validate.errors) }
  if ((schema as Record<string, unknown>)["x-non-constitutional-target"] === true && typeof body === "object" && body !== null && !Array.isArray(body)) {
    const b = body as Record<string, unknown>
    const tgt = typeof b.target === "string" ? b.target.trim() : ""
    if (!TARGET_RE.test(tgt) || CONSTITUTIONAL_TARGETS.has(tgt)) return { ok: false, errors: `target ${JSON.stringify(b.target)} must be a non-constitutional snake_case identifier` }
    if (b.ask === true) return { ok: false, errors: "shape_schema must not declare ask: true" }
    const ins = Array.isArray(b.inputs) ? b.inputs : []
    if (ins.length === 0 || ins.some((e) => typeof e === "string" ? e.trim() === "" : !(typeof e === "object" && e !== null && typeof (e as { shape?: unknown }).shape === "string" && String((e as { shape: string }).shape).trim() !== "" && (e as { ask?: unknown }).ask !== true))) {
      return { ok: false, errors: "inputs must list non-empty input shape names and never set ask: true" }
    }
    const sub = b.schema as Record<string, unknown> | undefined
    if (typeof sub !== "object" || sub === null || Array.isArray(sub) || sub.type !== "object") return { ok: false, errors: "schema must be a JSON Schema object with type: \"object\"" }
    const props = sub.properties as Record<string, unknown> | undefined
    if (typeof props !== "object" || props === null || Array.isArray(props)) return { ok: false, errors: "schema.properties must be an object with at least one extracted scalar property" }
    const dataKeys = Object.keys(props).filter((k) => k !== "uses")
    if (dataKeys.length === 0) return { ok: false, errors: "schema.properties must define at least one non-uses extracted property" }
    for (const k of dataKeys) {
      if (!FIELD_KEY_RE.test(k)) return { ok: false, errors: `property key ${JSON.stringify(k)} must match /^[A-Za-z_][A-Za-z0-9_-]*$/` }
      const p = props[k] as { type?: unknown } | null | undefined
      if (typeof p !== "object" || p === null || typeof p.type !== "string" || !SCALAR_TYPES.has(p.type)) {
        return { ok: false, errors: `property ${JSON.stringify(k)} must be a flat scalar (string|number|integer|boolean)` }
      }
    }
    if (Array.isArray(sub.required) && sub.required.some((k) => k !== "uses")) {
      return { ok: false, errors: "projection schema properties must all be optional (do not list extracted fields in schema.required) so absent fields are omitted" }
    }
    if (b.supersedes !== undefined) {
      const supList = typeof b.supersedes === "string"
        ? [b.supersedes]
        : Array.isArray(b.supersedes) && b.supersedes.length > 0 && b.supersedes.every((x) => typeof x === "string")
          ? (b.supersedes as string[])
          : null
      if (supList === null || supList.some((x) => !TARGET_RE.test(x.trim()) || CONSTITUTIONAL_TARGETS.has(x.trim()))) {
        return { ok: false, errors: "supersedes must be a non-constitutional snake_case target name or non-empty array of target names" }
      }
    }
    try { ajv.compile(sub) } catch (e) { return { ok: false, errors: `invalid JSON Schema in schema: ${String(e)}` } }
  }
  return { ok: true, errors: "" }
}
