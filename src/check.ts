// SPDX-License-Identifier: MIT
import Ajv from "ajv"

const ajv = new Ajv({ strict: false })

export const unseenIn = (schema: unknown, body: unknown, ids: Set<string>, at = "", dropping = false): Array<{ at: string; value: string }> => {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return []
  const s = schema as { "x-shown"?: boolean | "drop"; properties?: Record<string, unknown>; items?: unknown; anyOf?: unknown[]; oneOf?: unknown[]; allOf?: unknown[] }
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
  for (const branch of [...(s.anyOf ?? []), ...(s.oneOf ?? []), ...(s.allOf ?? [])]) {
    bad.push(...unseenIn(branch, body, ids, at, dropping))
  }
  return bad
}

export const shownIn = (schema: unknown, body: unknown, ids: Set<string>): string[] =>
  unseenIn(schema, body, ids).map((u) => `${u.at} ${JSON.stringify(u.value)} is not a row it was shown`)

export type SeqResolved = Array<{ at: string; seq: string; id: string }>
export const seqsToIds = (schema: unknown, body: unknown, bySeq: Map<string, string>, resolved: SeqResolved = [], at = ""): unknown => {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return body
  const s = schema as { "x-shown"?: boolean | "drop"; properties?: Record<string, unknown>; items?: unknown; anyOf?: unknown[]; oneOf?: unknown[]; allOf?: unknown[] }
  if (s["x-shown"] === true || s["x-shown"] === "drop") {
    const key = typeof body === "string" ? body : (typeof body === "number" && Number.isInteger(body) ? String(body) : undefined)
    if (key !== undefined) {
      const id = bySeq.get(key)
      if (id !== undefined) {
        resolved.push({ at: at || "/", seq: key, id })
        return id
      }
    }
    return body
  }
  let cur = body
  if (s.properties && typeof cur === "object" && cur !== null && !Array.isArray(cur)) {
    const out: Record<string, unknown> = { ...(cur as Record<string, unknown>) }
    for (const [k, sub] of Object.entries(s.properties)) if (k in out) out[k] = seqsToIds(sub, out[k], bySeq, resolved, `${at}/${k}`)
    cur = out
  }
  if (s.items && Array.isArray(cur)) cur = cur.map((v, i) => seqsToIds(s.items, v, bySeq, resolved, `${at}/${i}`))
  for (const branch of [...(s.anyOf ?? []), ...(s.oneOf ?? []), ...(s.allOf ?? [])]) {
    cur = seqsToIds(branch, cur, bySeq, resolved, at)
  }
  return cur
}

export type ShownDropped = Array<{ at: string; value: string }>
const GONE = Symbol("dropped")
export const dropUnshown = (schema: unknown, body: unknown, ids: Set<string>, dropped: ShownDropped = []): unknown => {
  const go = (sub: unknown, val: unknown, at: string): unknown => {
    if (typeof sub !== "object" || sub === null || Array.isArray(sub)) return val
    const s = sub as { "x-shown"?: boolean | "drop"; properties?: Record<string, unknown>; items?: unknown; maxItems?: unknown; anyOf?: unknown[]; oneOf?: unknown[]; allOf?: unknown[] }
    if (s["x-shown"] === "drop" && (typeof val !== "string" || !ids.has(val))) {
      dropped.push({ at: at || "/", value: typeof val === "string" ? val : JSON.stringify(val) })
      return GONE
    }
    let cur = val
    if (s.properties && typeof cur === "object" && cur !== null && !Array.isArray(cur)) {
      const out: Record<string, unknown> = { ...(cur as Record<string, unknown>) }
      for (const [k, child] of Object.entries(s.properties)) {
        if (!(k in out)) continue
        const v = go(child, out[k], `${at}/${k}`)
        if (v === GONE) delete out[k]
        else out[k] = v
      }
      cur = out
    }
    if (s.items && Array.isArray(cur)) {
      const from = dropped.length
      const kept = cur.map((v, i) => go(s.items, v, `${at}/${i}`)).filter((v) => v !== GONE)
      if (typeof s.maxItems === "number") dropped.splice(from + s.maxItems)
      cur = kept
    }
    for (const branch of [...(s.anyOf ?? []), ...(s.oneOf ?? []), ...(s.allOf ?? [])]) {
      cur = go(branch, cur, at)
      if (cur === GONE) return GONE
    }
    return cur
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

export const RESERVED_SERVICE_CALLS = new Set([
  "activity_template", "interpolate", "produce", "llm_completion",
  "llmModelPolicy", "llmModelPolicy_write", "shapeDescriptions", "shapeProducers",
  "vesselCapability", "vesselEndpoint", "vesselHealth", "vesselList", "vesselRegistry",
  "conceptSearch", "record_lapsed", "record_read", "record_summary", "record_wait",
  "record_wait_exact", "record_write", "posterior",
])
export const RESERVED_OPEN_TARGETS = new Set([
  "answer", "due", "request", "world_changed", "request_acts", "owner_seeded",
  "owner_template_seed", "outcome", "gap", "gapObservation", "gap_observation",
  "stability", "person_wait", "ask_state", "authentication", "failure", "hop",
  "selection", "channel", "shape_schema", "shape_description", "arm", "prior",
  "requires", "credits", "repository", "rhythm", "failure_rule", "infra_window",
  "hold_fact", "wait_bound", "stall_rule", "suite_bound", "land_verdict",
  "attempt_explanation", "change_wanted", "capabilityObservation",
  "surface_watch", "target_watch", "target_probe", "uiView_write",
  "dispatch_id", "shell", "bash", "bounded_shell", "fs_read", "fs_write", "fs_edit",
  "git_status", "git_diff", "git_commit", "git_worktree", "git_land", "gap_check",
  "gap_recheck", "walk_trees_reclaim", "walk_failure_detect", "trace_compile",
  "posterior_drift_check", "code_search", "code_find_function", "code_find_import",
  "code_insert_after_line", "code_replace_lines", "code_read_lines", "code_add_import",
  "code_verify_typecheck", "web_search", "shellResult", "boundedShellResult",
  "fileContent", "fileWriteResult", "fileEditResult", "gitStatus", "gitDiff",
  "gitCommitResult", "gitWorktree", "gitLand", "walkTreesReclaim", "walkFailureReport",
  "traceCompileResult", "posteriorDriftReport", "codeSearchResult",
  "codeFindFunctionResult", "codeFindImportResult", "codeInsertResult",
  "codeReplaceResult", "codeReadResult", "codeAddImportResult", "codeTypecheckResult",
  "webSearchResult", "scriptRunResult", "recordReadResult", "recordSummary", "posteriorResult",
  ...RESERVED_SERVICE_CALLS,
])
export const NON_PROJECTABLE_INPUTS = new Set([...RESERVED_OPEN_TARGETS, "cwd", "event_ref", "string", "number", "integer", "boolean", "object", "array", "null", "undefined", "pool", "repo", "evidence_refs", "commit_message"].filter((x) => x !== "world_changed"))
const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"])
const TARGET_RE = /^[a-z][a-z0-9_]{2,63}$/
const INPUT_SHAPE_RE = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/
const HEX_ID_RE = /^[0-9a-f]{16,}$/i
const FIELD_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/
export const isValidOpenTarget = (t: string): boolean => TARGET_RE.test(t) && !RESERVED_OPEN_TARGETS.has(t)
export const isValidOpenInput = (sh: string): boolean => INPUT_SHAPE_RE.test(sh) && !HEX_ID_RE.test(sh) && !NON_PROJECTABLE_INPUTS.has(sh)
const inputShapeOf = (e: unknown): string | null =>
  typeof e === "string" ? e.trim()
  : typeof e === "object" && e !== null && !Array.isArray(e) && (e as { ask?: unknown }).ask !== true && typeof (e as { shape?: unknown }).shape === "string"
    ? String((e as { shape: string }).shape).trim()
    : null
export const isValidOpenSchema = (r: Record<string, unknown>): boolean => {
  if (r.retired === true || r.ask === true) return false
  if (!isValidOpenTarget(typeof r.target === "string" ? r.target.trim() : "")) return false
  if (!Array.isArray(r.inputs) || r.inputs.length === 0) return false
  return r.inputs.every((e) => { const sh = inputShapeOf(e); return sh !== null && isValidOpenInput(sh) })
}

export const check = (schema: object, body: unknown): { ok: boolean; errors: string } => {
  const validate = ajv.compile(schema)
  if (!validate(body)) return { ok: false, errors: ajv.errorsText(validate.errors) }
  if ((schema as Record<string, unknown>)["x-non-constitutional-target"] === true && typeof body === "object" && body !== null && !Array.isArray(body)) {
    const b = body as Record<string, unknown>
    const tgt = typeof b.target === "string" ? b.target.trim() : ""
    if (!isValidOpenTarget(tgt)) return { ok: false, errors: `target ${JSON.stringify(b.target)} must be a non-constitutional snake_case identifier` }
    if (b.ask === true) return { ok: false, errors: "shape_schema must not declare ask: true" }
    const ins = Array.isArray(b.inputs) ? b.inputs : []
    if (ins.length === 0 || ins.some((e) => { const sh = inputShapeOf(e); return sh === null || !isValidOpenInput(sh) })) {
      return { ok: false, errors: "inputs must list valid open input shape names (never constitutional, bookkeeping, tool, or hex ids) and never set ask: true" }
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
      if (supList === null || supList.some((x) => !isValidOpenTarget(x.trim()))) {
        return { ok: false, errors: "supersedes must be a non-constitutional snake_case target name or non-empty array of target names" }
      }
    }
    try { ajv.compile(sub) } catch (e) { return { ok: false, errors: `invalid JSON Schema in schema: ${String(e)}` } }
  }
  return { ok: true, errors: "" }
}
