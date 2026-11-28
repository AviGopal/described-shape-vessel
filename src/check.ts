// SPDX-License-Identifier: MIT
import Ajv from "ajv"

const ajv = new Ajv({ strict: false })

// A schema property may say its value must be a key of what one of the schema's reads returned:
// "x-shape-in": {"read": <the read's type>, "keys_of": <the dotted path, in that read's answer, of the object whose keys
// count>}.
// The schema's owner writes the rule; this only enforces it, against the answer the prompt was built from.
type ShapeIn = { read: string; keys_of: string; also?: string[] }
export const shapeIn = (schema: unknown, body: unknown, reads: Array<{ type: string; answer: unknown }>, at = "") : string[] => {
  if (typeof schema !== "object" || schema === null) return []
  const s = schema as { "x-shape-in"?: ShapeIn; properties?: Record<string, unknown>; items?: unknown }
  const bad: string[] = []
  const rule = s["x-shape-in"]
  if (rule && typeof body === "string") {
    const keys = String(rule.keys_of).split(".").reduce<unknown>(
      (v, k) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined),
      reads.find((r) => r.type === rule.read)?.answer)
    const inKeys = typeof keys === "object" && keys !== null && Object.hasOwn(keys, body)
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

// A schema property may say its value must be the id of a row the producer was shown ("x-shown": true): an answer that
// cites a row it was never given is refused, by name, rather than written with a reference no reader can resolve.
// unseenIn names each such value and where it sits (with dropping, the values a "drop" mark holds too); shownIn says it.
export const unseenIn = (schema: unknown, body: unknown, ids: Set<string>, at = "", dropping = false): Array<{ at: string; value: string }> => {
  if (typeof schema !== "object" || schema === null) return []
  const s = schema as { "x-shown"?: boolean | "drop"; properties?: Record<string, unknown>; items?: unknown }
  const bad: Array<{ at: string; value: string }> = []
  if ((s["x-shown"] === true || (dropping && s["x-shown"] === "drop")) && typeof body === "string" && !ids.has(body)) bad.push({ at: at || "/", value: body })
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
// Such a value may name a shown row by the seq the prompt showed for it as well as by its id: it is stored as the id
// (bySeq: each shown row's seq, as its decimal, to its id), so what is written cites rows by id alone.
// Each value so resolved is said in `resolved` (where it sat, the seq cited, the id stored), so what was cited by seq can be
// read back.
export type SeqResolved = Array<{ at: string; seq: string; id: string }>
export const seqsToIds = (schema: unknown, body: unknown, bySeq: Map<string, string>, resolved: SeqResolved = [], at = ""): unknown => {
  if (typeof schema !== "object" || schema === null) return body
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

// A schema property may instead say "x-shown": "drop": a value naming no row it was shown is left out of what is written,
// not refused, and said in `dropped` (where it sat, the value). For what an answer relied on (uses): an id copied from a
// shown row's own references is no reason to refuse the answer, and an id left out passes no credit, as one never named.
// A list says no more of what it dropped than its schema lets it hold (maxItems): what is said is bounded by the owner's
// own rule for the field, and with none, by the answer itself, whose values these are.
// A maxItems that is not a whole number of at least 0 fails the schema's own compile (check), so no such row is written.
export type ShownDropped = Array<{ at: string; value: string }>
const GONE = Symbol("dropped")
export const dropUnshown = (schema: unknown, body: unknown, ids: Set<string>, dropped: ShownDropped = []): unknown => {
  const go = (schema: unknown, body: unknown, at: string): unknown => {
    if (typeof schema !== "object" || schema === null) return body
    const s = schema as { "x-shown"?: boolean | "drop"; properties?: Record<string, unknown>; items?: unknown; maxItems?: unknown }
    if (s["x-shown"] === "drop" && typeof body === "string" && !ids.has(body)) {
      dropped.push({ at: at || "/", value: body })
      return GONE
    }
    if (s.properties && typeof body === "object" && body !== null && !Array.isArray(body)) {
      const out: Record<string, unknown> = { ...(body as Record<string, unknown>) }
      for (const [k, sub] of Object.entries(s.properties)) {
        if (!(k in out)) continue
        const v = go(sub, out[k], `${at}/${k}`)
        if (v === GONE) delete out[k]
        else out[k] = v
      }
      return out
    }
    if (s.items && Array.isArray(body)) {
      const from = dropped.length
      const kept = body.map((v, i) => go(s.items, v, `${at}/${i}`)).filter((v) => v !== GONE)
      if (typeof s.maxItems === "number") dropped.splice(from + s.maxItems)
      return kept
    }
    return body
  }
  const out = go(schema, body, "")
  return out === GONE ? undefined : out
}

// A schema property may say its value must be ONE OF what the rows of a shape hold at a path, among the rows the
// owner's marked reads returned (produce.ts): "x-in": {"shape": <shape>, "path": <dotted path>}. A list the owner keeps as
// rows (the names a retrospective may give a cause) is then read at use time, never written into the schema. With no
// such row of the shape, nothing is allowed. The match is exact.
type InIn = { shape: string; path: string }
export const inIn = (schema: unknown, body: unknown, rows: Array<Record<string, unknown>>, at = ""): string[] => {
  if (typeof schema !== "object" || schema === null) return []
  const s = schema as { "x-in"?: InIn; properties?: Record<string, unknown>; items?: unknown }
  const bad: string[] = []
  const rule = s["x-in"]
  if (rule && body !== null && body !== undefined) {
    const held = new Set(rows.filter((r) => String(r.shape) === String(rule.shape)).map((r) => JSON.stringify(at_(r, rule.path))))
    if (!held.has(JSON.stringify(body))) {
      bad.push(`${at || "/"} ${JSON.stringify(body)} is not one of what the ${rule.shape} rows shown hold at ${rule.path} (${[...held].join(" | ") || "none shown"})`)
    }
  }
  if (s.properties && typeof body === "object" && body !== null && !Array.isArray(body)) {
    for (const [k, sub] of Object.entries(s.properties)) {
      if (k in body) bad.push(...inIn(sub, (body as Record<string, unknown>)[k], rows, `${at}/${k}`))
    }
  }
  if (s.items && Array.isArray(body)) body.forEach((v, i) => bad.push(...inIn(s.items, v, rows, `${at}/${i}`)))
  return bad
}

// A schema property may say its value must be what a row the producer was shown holds:
// "x-equals": {"shape": <the shown rows' shape>, "path": <the dotted path in those rows>}. A grader then cannot state a
// fact about its inputs (whether a check ran, say) that the input does not hold. With no shown row of the shape, or
// shown rows that disagree at the path, the value is refused too: there is nothing it could equal.
type EqualsIn = { shape: string; path: string }
const at_ = (v: unknown, path: string): unknown =>
  String(path).split(".").reduce<unknown>((x, k) => (typeof x === "object" && x !== null ? (x as Record<string, unknown>)[k] : undefined), v)
export const equalsIn = (schema: unknown, body: unknown, rows: Array<Record<string, unknown>>, at = ""): string[] => {
  if (typeof schema !== "object" || schema === null) return []
  const s = schema as { "x-equals"?: EqualsIn; properties?: Record<string, unknown>; items?: unknown }
  const bad: string[] = []
  const rule = s["x-equals"]
  if (rule) {
    const held = [...new Set(rows.filter((r) => String(r.shape) === String(rule.shape)).map((r) => JSON.stringify(at_(r, rule.path))))]
    if (held.length !== 1 || held[0] !== JSON.stringify(body)) {
      bad.push(`${at || "/"} ${JSON.stringify(body)} is not what the ${rule.shape} row shown holds at ${rule.path} (${held.join(" | ") || "none shown"})`)
    }
  }
  if (s.properties && typeof body === "object" && body !== null && !Array.isArray(body)) {
    for (const [k, sub] of Object.entries(s.properties)) {
      if (k in body) bad.push(...equalsIn(sub, (body as Record<string, unknown>)[k], rows, `${at}/${k}`))
    }
  }
  if (s.items && Array.isArray(body)) body.forEach((v, i) => bad.push(...equalsIn(s.items, v, rows, `${at}/${i}`)))
  return bad
}

// A schema property may say its value must quote what a row the producer was shown holds:
// "x-quotes": {"shape": <the shown rows' shape>, "paths": [<dotted paths in those rows>], "min": <chars>}. The value must
// contain, character for character, a run of at least min characters that one of those rows holds as text at one of
// those paths. With no paths, any text the row holds counts, at any depth: a row says what failed in whichever of its
// fields it ran in (a check's output, a typecheck's, the suite's regressed names), and a list of the fields that may say
// it refuses the one the list left out. An explanation of a failure then carries the failure's own words (a failing assertion from a check's
// output), never only a restatement of them, which loses what the next attempt needs. With no shown row holding text at
// those paths, the value is refused: there is nothing it could quote.
// Bind it to an input's shape only. The full row is read, as shown for an input; a context row is clipped when large, so a
// quote from its hidden tail would pass, and a context row the budget leaves out is not shown at all, so every value is
// refused and the produce stays on offer, asked again with nothing new.
type QuotesIn = { shape: string; paths?: string[]; min: number }
const textsOf = (v: unknown): string[] =>
  typeof v === "string" ? [v] : typeof v === "object" && v !== null ? Object.values(v).flatMap(textsOf) : []
const quotes = (value: string, text: string, min: number): boolean => {
  for (let i = 0; i + min <= value.length; i++) if (text.includes(value.slice(i, i + min))) return true
  return false
}
export const quotesIn = (schema: unknown, body: unknown, rows: Array<Record<string, unknown>>, at = ""): string[] => {
  if (typeof schema !== "object" || schema === null) return []
  const s = schema as { "x-quotes"?: QuotesIn; properties?: Record<string, unknown>; items?: unknown }
  const bad: string[] = []
  const rule = s["x-quotes"]
  // A min that is not a positive whole number is the owner's rule written wrong: refused, never read as 1, which would
  // pass any value sharing one character with the row and so check nothing.
  // Every value under the rule is checked, null too: only a string can quote, so any other value is refused.
  if (rule && !(Number.isInteger(rule.min) && rule.min > 0)) {
    bad.push(`${at || "/"} x-quotes min must be a positive integer, not ${JSON.stringify(rule.min ?? null)}`)
  } else if (rule) {
    const min = rule.min
    const texts = rows.filter((r) => String(r.shape) === String(rule.shape))
      .flatMap((r) => rule.paths === undefined ? textsOf(r) : [rule.paths].flat().map((p) => at_(r, String(p)))).filter((t): t is string => typeof t === "string")
    if (typeof body !== "string" || !texts.some((t) => quotes(body, t, min))) {
      bad.push(`${at || "/"} quotes no run of ${min} characters from what the ${rule.shape} row shown holds${rule.paths === undefined ? "" : ` at ${[rule.paths].flat().join(" or ")}`}${texts.length === 0 ? " (none shown)" : ""}`)
    }
  }
  if (s.properties && typeof body === "object" && body !== null && !Array.isArray(body)) {
    for (const [k, sub] of Object.entries(s.properties)) {
      if (k in body) bad.push(...quotesIn(sub, (body as Record<string, unknown>)[k], rows, `${at}/${k}`))
    }
  }
  if (s.items && Array.isArray(body)) body.forEach((v, i) => bad.push(...quotesIn(s.items, v, rows, `${at}/${i}`)))
  return bad
}

// Whether a row is one an inputs or context entry names: a shape, or {shape, where} with each where field equal to the
// row's (null: absent or null; a list: any of its values).
// An entry names a shape, or a relation in its place: {answers_a_call: true} admits the answer of a tool call this
// request's root made, success or failure alike, whatever its shape (answersOf, produce.ts). Either way its where fields
// must hold too. Without answersOf a relational entry admits nothing.
export const matches = (r: Record<string, unknown>, e: unknown, answersOf?: (r: Record<string, unknown>) => boolean): boolean => {
  if (typeof e === "string") return String(r.shape) === e
  if (typeof e !== "object" || e === null) return false
  const { shape, where, answers_a_call } = e as { shape?: unknown; where?: Record<string, unknown>; answers_a_call?: unknown }
  const admitted = answers_a_call === true ? answersOf?.(r) === true : String(r.shape) === String(shape)
  return admitted && Object.entries(where ?? {}).every(([k, v]) =>
    v === null ? (r[k] === undefined || r[k] === null) : Array.isArray(v) ? v.includes(r[k]) : r[k] === v)
}

export const check = (schema: object, body: unknown): { ok: boolean; errors: string } => {
  const validate = ajv.compile(schema)
  const valid = validate(body)
  if (!valid) {
    return { ok: false, errors: ajv.errorsText(validate.errors) }
  }
  return { ok: true, errors: "" }
}

// AN ASK'S TARGET, AND REACH JUDGED ON IT. The owner's row a request's targets live in (x-target / x-reach: {from, field}:
// the request's newest row of shape `from`, its field `field`) lists what would show the ask was met: rows of a shape,
// holding values (where: dotted paths to plain values). Read as written, never filtered: what a target may be and how
// many are allowed is the producing schema's (items, maxItems), and a row breaking it is refused when it is made, so the
// row a person is shown and the targets a grade is held to are the same list.
export type Target = { shape: string; where?: Record<string, unknown> }
export type TargetSource = { from: string; field: string }
export const targetSourceOf = (x: unknown): TargetSource | undefined => {
  const o = typeof x === "object" && x !== null && !Array.isArray(x) ? x as Record<string, unknown> : undefined
  return o && typeof o.from === "string" && typeof o.field === "string" ? { from: o.from, field: o.field } : undefined
}
export const targetRowOf = (src: TargetSource, rows: Array<Record<string, unknown>>): Record<string, unknown> | undefined =>
  rows.filter((r) => r.shape === src.from).sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0))[0]
// A target the producing schema would have refused (a row written before the schema said what a target is): which one,
// and why, so a grade held to it fails closed, said by name, never skipped and never a crash.
export const malformedTarget = (targets: unknown[]): string | undefined => {
  for (const [i, t] of targets.entries()) {
    const o = typeof t === "object" && t !== null && !Array.isArray(t) ? t as Record<string, unknown> : undefined
    if (o === undefined || typeof o.shape !== "string") return `target ${i} names no shape`
    if (o.where !== undefined && (typeof o.where !== "object" || o.where === null || Array.isArray(o.where))) return `target ${i}'s where is not a map of fields to values`
  }
  return undefined
}
export const targetsOf = (src: TargetSource, rows: Array<Record<string, unknown>>): Target[] => {
  const newest = targetRowOf(src, rows)
  const raw = newest?.[src.field]
  return Array.isArray(raw) ? raw as Target[] : []
}

// An r of 1 on a request with targets must cite (in `cite`, ids) a row it was shown that meets one: of the target's shape,
// holding its where values, and read after the change. Read: when some call declares it answers with that shape
// (shape_answers), the row is a call's answer (the walk's, with a call_id) whose call so declares and does not also
// declare it changes it (shape_changes): a changing call's own reply is the change reporting on itself, never its effect.
// After: newer than the newest started call, failed or not, of any type that declares it changes that shape; a change
// that failed while the target already held is reached, since the effect is there. A shape no call answers with (a
// person's grade) is met by the row itself. Returns the refusal, or undefined when met. Names no shape.
export const reachIn = (targets: Target[], cited: unknown, shown: Array<Record<string, unknown>>, all: Array<Record<string, unknown>>,
  answers: Record<string, string>, changes: Record<string, string[]>): string | undefined => {
  const started = all.filter((h) => h.shape === "hop" && h.phase === "started")
  const typeOf = new Map(started.map((h) => [String(h.call_id), String(h.pointer_type)]))
  const ids = new Set([cited ?? []].flat().map(String))
  const answered = new Set(Object.values(answers))
  const changedAt = (shape: string): number =>
    Math.max(-Infinity, ...started.filter((h) => (changes[String(h.pointer_type)] ?? []).includes(shape)).map((h) => Number(h.seq ?? 0)))
  const meets = (r: Record<string, unknown>, t: Target): boolean =>
    r.shape === t.shape && Object.entries(t.where ?? {}).every(([k, v]) => JSON.stringify(at_(r, k)) === JSON.stringify(v))
  const readOf = (r: Record<string, unknown>, shape: string): boolean => {
    if (!answered.has(shape)) return true
    const type = typeOf.get(String(r.call_id))
    return r.role === "walk" && type !== undefined && answers[type] === shape && !(changes[type] ?? []).includes(shape)
  }
  for (const r of shown.filter((x) => ids.has(String(x.id)))) {
    for (const t of targets) {
      if (meets(r, t) && readOf(r, t.shape) && Number(r.seq ?? 0) > changedAt(t.shape)) return undefined
    }
  }
  const said = targets.map((t) => `${t.shape}${t.where ? ` ${JSON.stringify(t.where)}` : ""}`).join(" or ")
  return `r 1 needs a cited row it was shown of ${said}, read after the newest change of it; none cited is one`
}

const TRACE_ROOT_GATES = new Set(["change_wanted", "gap", "world_changed", "land_verdict", "outcome", "stability"])
const TRACE_MOVE_PREFIXES = ["call/", "produce/", "run/"]
const isHexId = (s: string): boolean => /^[0-9a-f]{16,}$/i.test(s)
const isBadSigShape = (s: string, valid: Set<string>): boolean =>
  s === "" || isHexId(s) || TRACE_MOVE_PREFIXES.some((p) => s.startsWith(p)) || !valid.has(s)

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {}

type ConsumeSpec = { shape: string; bindKey: string }
const parseConsumes = (v: unknown): ConsumeSpec[] => {
  const list = Array.isArray(v) ? v : v !== undefined ? [v] : []
  const out: ConsumeSpec[] = []
  for (const item of list) {
    if (typeof item === "string") {
      out.push({ shape: item, bindKey: "" })
    } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>
      if (typeof obj.shape === "string") {
        const bindKey = JSON.stringify(Object.keys(asRecord(obj.binds)).sort())
        out.push({ shape: obj.shape, bindKey })
      }
    }
  }
  return out
}

const isGoTemplateAction = (inner: string): boolean =>
  inner.startsWith(".") || inner === "end" || /^(range|index|if|with|else)\b/.test(inner)

const isFieldKey = (k: string): boolean => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(k)

const scanPointerStrings = (v: unknown, stepIdx: number, sigInLen: number, at: string, bad: string[]): void => {
  if (typeof v === "string") {
    if (v.includes("/walk-trees/") || v.includes("/tmp/")) {
      bad.push(`${at} embeds a worktree/scratch path instead of a {{ sig.in[...] }} placeholder: ${JSON.stringify(v)}`)
      return
    }
    const stripped = v.replace(/\{\{([\s\S]*?)\}\}/g, (_full, rawInner: string) => {
      const inner = rawInner.trim()
      if (inner !== "" && isGoTemplateAction(inner)) return ""
      if (!inner.endsWith(".")) {
        const keys = inner.replace(/\[(\d+)\]/g, ".$1").split(".").filter((s) => s.length > 0)
        if (keys[0] === "sig" && keys[1] === "in" && /^\d+$/.test(keys[2] ?? "") && keys.length >= 4 && keys.slice(3).every(isFieldKey)) {
          const k = Number(keys[2])
          if (k < 0 || k >= sigInLen) {
            bad.push(`${at} placeholder {{${inner}}} indexes sig.in[${k}] out of bounds (sig.in has ${sigInLen} entries)`)
          }
          return ""
        }
        if (keys[0] === "calls" && /^\d+$/.test(keys[1] ?? "") && keys[2] === "output" && keys.length >= 4 && keys.slice(3).every(isFieldKey)) {
          const n = Number(keys[1])
          if (n < 0 || n >= stepIdx) {
            bad.push(`${at} placeholder {{${inner}}} must reference an earlier call index n < ${stepIdx}`)
          }
          return ""
        }
      }
      bad.push(`${at} has malformed placeholder {{${inner}}} (expected sig.in[k].field or calls.n.output.field)`)
      return ""
    })
    if (stripped.includes("{{") || stripped.includes("}}")) {
      bad.push(`${at} has unclosed {{ }} placeholder in ${JSON.stringify(v)}`)
    }
    return
  }
  if (Array.isArray(v)) {
    v.forEach((item, idx) => scanPointerStrings(item, stepIdx, sigInLen, `${at}/${idx}`, bad))
    return
  }
  if (typeof v === "object" && v !== null) {
    for (const [k, sub] of Object.entries(v)) {
      scanPointerStrings(sub, stepIdx, sigInLen, `${at}/${k}`, bad)
    }
  }
}

/**
 * Enforces trace-factorized activity_template generation when schema["x-template-trace"] is set:
 * (a) calls appear in order in ended episode hops; (b) sig.in/sig.out name valid data shapes and
 * every sig.out entry is produced by a step; (c) non-root-gate prerequisites are met by sig.in
 * or an earlier step's output; (d) pointers parameterize worktree paths cleanly.
 */
export const templateTraceIn = (
  schema: unknown,
  body: unknown,
  all: Array<Record<string, unknown>>,
  reqs: Array<Record<string, unknown>>,
  reads: Array<{ type: string; answer: unknown }>,
): string[] => {
  const sObj = asRecord(schema)
  const rule = sObj["x-template-trace"]
  if (rule === undefined || rule === null || rule === false) return []
  const readName = typeof asRecord(rule).read === "string" ? String(asRecord(rule).read) : "shapeDescriptions"
  const ans = reads.find((r) => r.type === readName)?.answer
  const dc = asRecord(asRecord(ans).content !== undefined ? asRecord(ans).content : ans)
  const shapeDescriptions = asRecord(dc.shape_descriptions)
  const shapeAnswers: Record<string, string> = {}
  for (const [k, v] of Object.entries(asRecord(dc.shape_answers))) {
    if (typeof v === "string") shapeAnswers[k] = v
  }
  const shapeConsumes: Record<string, ConsumeSpec[]> = {}
  for (const [k, v] of Object.entries(asRecord(dc.shape_consumes))) {
    shapeConsumes[k] = parseConsumes(v)
  }

  const bObj = asRecord(body)
  const sig = asRecord(bObj.sig)
  const sigIn = Array.isArray(sig.in) ? sig.in.map(String) : []
  const sigOut = Array.isArray(sig.out) ? sig.out.map(String) : []
  const calls = Array.isArray(bObj.calls) ? bObj.calls.filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null && !Array.isArray(c)) : []
  const callShapes = calls.map((c) => String(c.shape ?? ""))
  const bad: string[] = []

  // (a) Trace conformance against ended hops in the episode.
  const ordered = [...all].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
  const startedType = new Map<string, string>()
  const traceOps: string[] = []
  for (const r of ordered) {
    if (r.shape !== "hop") continue
    if (r.phase === "started" && typeof r.call_id === "string") {
      const t = typeof r.template_ref === "string" ? "activity_template"
        : typeof r.pointer_type === "string" ? r.pointer_type : undefined
      if (t !== undefined) startedType.set(r.call_id, t)
    } else if (r.phase === "ended") {
      const t = typeof r.template_ref === "string" ? "activity_template"
        : typeof r.pointer_type === "string" ? r.pointer_type
          : typeof r.call_id === "string" ? startedType.get(r.call_id) : undefined
      if (t !== undefined) traceOps.push(t)
    }
  }
  let ti = 0
  for (const cs of callShapes) {
    while (ti < traceOps.length && traceOps[ti] !== cs) ti++
    if (ti >= traceOps.length) {
      bad.push(`/calls step shape ${JSON.stringify(cs)} does not appear in order in ended hops [${traceOps.join(", ")}]`)
      break
    }
    ti++
  }

  // (b) Signature shape hygiene.
  const activeReqs = reqs.filter((r) => r.retired !== true)
  const validShapes = new Set<string>([
    ...Object.keys(shapeDescriptions),
    ...Object.values(shapeAnswers),
    ...Object.values(shapeConsumes).flat().map((c) => c.shape),
    ...activeReqs.flatMap((r) => [r.for, r.needs].filter((x): x is string => typeof x === "string")),
    ...ordered.map((r) => r.shape).filter((x): x is string => typeof x === "string"),
  ])
  for (const [i, shape] of sigIn.entries()) {
    if (isBadSigShape(shape, validShapes)) bad.push(`/sig/in/${i} ${JSON.stringify(shape)} is not a valid shape name`)
  }
  for (const [i, shape] of sigOut.entries()) {
    if (isBadSigShape(shape, validShapes)) bad.push(`/sig/out/${i} ${JSON.stringify(shape)} is not a valid shape name`)
  }
  const producedByCalls = new Set(callShapes.map((cs) => shapeAnswers[cs]).filter((x): x is string => typeof x === "string"))
  for (const [i, shape] of sigOut.entries()) {
    if (!producedByCalls.has(shape)) {
      bad.push(`/sig/out/${i} ${JSON.stringify(shape)} is not produced by any step's shape_answers in calls`)
    }
  }

  // (c) External data prerequisites and (d) pointer parameterization.
  const have = new Set(sigIn)
  for (const [i, c] of calls.entries()) {
    const cs = String(c.shape ?? "")
    const consumeGroups = new Map<string, string[]>()
    for (const entry of shapeConsumes[cs] ?? []) {
      if (TRACE_ROOT_GATES.has(entry.shape)) continue
      const arr = consumeGroups.get(entry.bindKey) ?? []
      arr.push(entry.shape)
      consumeGroups.set(entry.bindKey, arr)
    }
    for (const shapes of consumeGroups.values()) {
      if (!shapes.some((s) => have.has(s))) {
        bad.push(`/calls/${i} (${cs}) requires data shape ${shapes.join(" or ")} not produced earlier or declared in sig.in`)
      }
    }
    const forReqs = activeReqs.filter((r) => String(r.for) === cs && typeof r.needs === "string")
    const groups = new Map<string, string[]>()
    for (const r of forReqs) {
      const need = String(r.needs)
      if (typeof r.group === "string" && r.group !== "") {
        const arr = groups.get(r.group) ?? []
        arr.push(need)
        groups.set(r.group, arr)
      } else if (!TRACE_ROOT_GATES.has(need) && !have.has(need)) {
        bad.push(`/calls/${i} (${cs}) requires ${JSON.stringify(need)} not produced earlier or declared in sig.in`)
      }
    }
    for (const [grp, needs] of groups) {
      if (!needs.some((n) => TRACE_ROOT_GATES.has(n) || have.has(n))) {
        bad.push(`/calls/${i} (${cs}) requires one of group ${JSON.stringify(grp)} (${needs.join(", ")}) not produced earlier or declared in sig.in`)
      }
    }
    scanPointerStrings(c.pointer, i, sigIn.length, `/calls/${i}/pointer`, bad)
    const outShape = shapeAnswers[cs]
    if (outShape !== undefined) have.add(outShape)
  }

  return bad
}

const NON_CONSTITUTIONAL_FORBIDDEN = new Set([
  "answer", "due", "request", "change_wanted", "world_changed", "request_acts", "owner_seeded",
  "outcome", "land_verdict", "activity_template", "gap", "gapObservation", "stability", "person_wait", "ask_state",
  "authentication", "failure", "gitDiff", "hop", "posterior", "record_lapsed", "record_read",
  "record_summary", "record_wait", "record_wait_exact", "record_write", "selection",
  "channel", "shape_schema", "shape_description", "arm", "prior", "requires", "credits",
  "repository", "rhythm", "failure_rule", "infra_window", "hold_fact", "wait_bound",
])

// Enforces `x-non-constitutional-target: true` on open-topology `shape_schema` proposals: refuses reserved
// constitutional target names, `ask: true` input declarations, and invalid JSON Schema definitions.
export const nonConstitutionalTargetIn = (schema: unknown, body: unknown): string[] => {
  if (typeof schema !== "object" || schema === null || (schema as Record<string, unknown>)["x-non-constitutional-target"] !== true) {
    return []
  }
  const b = asRecord(body)
  const bad: string[] = []
  const target = typeof b.target === "string" ? b.target.trim() : ""
  if (target === "" || NON_CONSTITUTIONAL_FORBIDDEN.has(target)) {
    bad.push(`/target ${JSON.stringify(b.target ?? null)} is a constitutional shape reserved for owner schemas`)
  }
  if (b.ask === true || [b.inputs ?? []].flat().some((e) => typeof e === "object" && e !== null && (e as { ask?: unknown }).ask === true)) {
    bad.push("/inputs open shape_schema may not declare ask: true")
  }
  if (typeof b.schema !== "object" || b.schema === null || Array.isArray(b.schema)) {
    bad.push("/schema must be a JSON Schema object")
  } else {
    try {
      const ok = ajv.validateSchema(b.schema as object)
      if (!ok) bad.push(`/schema invalid JSON Schema: ${ajv.errorsText(ajv.errors)}`)
      else ajv.compile(b.schema as object)
    } catch (e) {
      bad.push(`/schema invalid JSON Schema: ${String((e as Error)?.message ?? e)}`)
    }
  }
  return bad
}
