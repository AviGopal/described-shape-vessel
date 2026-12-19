// SPDX-License-Identifier: MIT
import { authenticate } from "./auth"
import { check, dropUnshown, isValidOpenSchema, matches, seqsToIds, shownIn, unseenIn, type SeqResolved, type ShownDropped } from "./check"
import { DISCOVERY_URL, KEY, ROUTE, SHAPE, VESSEL_ID } from "./config"

type Row = { id: string; [k: string]: unknown }
type ChannelCall = { pointer: Record<string, unknown>; input_field: string; output_field: string; producer_field: string }
type Ask = {
  shape: string
  via_ref: string
  input_refs: string[]
  selection_ref: string
  call_id: string
  variant?: string
  allowed_targets?: string[]
}
type Entry = { whole?: unknown; latest_by?: unknown; covers?: { shape?: unknown; on?: unknown }; keep?: unknown; join?: { on?: unknown; take?: unknown } }
type Ending = { stop_reason?: string; output_tokens?: number }

const INPUT_ROW_MAX = 96 * 1024, CONTEXT_ROW_MAX = 8 * 1024, CONTEXT_BUDGET = 192 * 1024
const TRANSIENT_CALL_ANSWER_CAP = 6, CONCEPT_CONTENT_MAX = 1200
const STATEFUL_CALL_SHAPES = new Set(["gitWorktree", "gitDiff", "uiViewState", "repository"])
const validBudget = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 4096 && v <= 262144 ? v : undefined

export const embeddedRows = (rows: unknown[]): Map<string, Record<string, unknown>> => {
  const out = new Map<string, Record<string, unknown>>()
  const walk = (v: unknown, nested: boolean): void => {
    if (typeof v !== "object" || v === null) return
    if (Array.isArray(v)) { for (const x of v) walk(x, true); return }
    const o = v as Record<string, unknown>
    if (nested && typeof o.id === "string" && typeof o.shape === "string" && typeof o.seq === "number" && typeof o.writer === "string" && typeof o.role === "string") out.set(o.id, o)
    for (const x of Object.values(o)) walk(x, true)
  }
  for (const r of rows) if ((r as { role?: unknown })?.role === "walk") walk(r, false)
  return out
}
export const clip = (r: Row, max: number): Row => {
  const whole = JSON.stringify(r)
  if (whole.length <= max) return r
  const cut = (k: number): Row => ({ id: r.id, shape: r.shape, role: r.role, cut: true, bytes: whole.length, start: whole.slice(0, k) } as Row)
  const size = (k: number): number => JSON.stringify(cut(k)).length
  if (size(max) >= whole.length) return r
  const paired = (k: number): number => /[\uD800-\uDBFF]$/.test(whole.slice(0, k)) ? k - 1 : k
  let lo = 0, hi = max
  while (lo < hi) { const k = (lo + hi + 1) >> 1; if (size(paired(k)) <= max) lo = k; else hi = k - 1 }
  return cut(paired(lo))
}
export const fail = (status: number, body: string, unserved?: string): Response =>
  Response.json({ failure: { status, body, ...(unserved !== undefined ? { unserved } : {}) } }, { status })
export const unservedOf = (answer: unknown): string | undefined => {
  const a = typeof answer === "string" ? ((): unknown => { try { return JSON.parse(answer) } catch { return undefined } })() : answer
  if (typeof a !== "object" || a === null) return undefined
  const top = (a as { unserved?: unknown }).unserved, inner = (a as { content?: { unserved?: unknown } }).content?.unserved
  return typeof top === "string" && top !== "" ? top : typeof inner === "string" && inner !== "" ? inner : undefined
}
const asId = (x: unknown): string | undefined => typeof x === "string" ? x : typeof x === "number" && Number.isInteger(x) ? String(x) : undefined
const holds = (x: unknown, v: string): boolean => asId(x) === v || (typeof x === "object" && x !== null && Object.values(x).some((y) => holds(y, v)))
export const contextGapOf = (values: string[], rendered: Row[], pool: Row[]): Array<{ value: string; seen_in: string }> | undefined => {
  const real = new Set(pool.flatMap((r) => [String(r.id), ...[asId(r.seq)].filter((s): s is string => s !== undefined)]))
  const gap: Array<{ value: string; seen_in: string }> = []
  for (const v of [...new Set(values)]) {
    const r = real.has(v) ? rendered.find((x) => holds(x, v)) : undefined
    if (r === undefined) return undefined
    gap.push({ value: v, seen_in: String(r.id) })
  }
  return gap.length > 0 ? gap.slice(0, 20) : undefined
}
const endingOf = (r: Record<string, unknown>): Ending => {
  const stop = r.stop_reason, out = (r.usage as { output_tokens?: unknown } | undefined)?.output_tokens
  return { ...(typeof stop === "string" && stop !== "" ? { stop_reason: stop } : {}), ...(typeof out === "number" ? { output_tokens: out } : {}) }
}
const spendOf = (r: Record<string, unknown>, field: string, promptBytes: number) => {
  const model = typeof r.served_model === "string" && r.served_model !== "" ? r.served_model : (field !== "" ? r[field] : undefined), from = r.fallback_from, u = r.usage as { input_tokens?: unknown; cost_usd?: unknown } | undefined
  const num = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0
  return { ...endingOf(r), ...(typeof model === "string" && model !== "" ? { model } : {}), ...(typeof from === "string" && from !== "" ? { fallback_from: from } : {}),
    prompt_bytes: promptBytes, ...(num(u?.input_tokens) ? { input_tokens: u!.input_tokens as number } : {}), ...(num(u?.cost_usd) ? { cost_usd: u!.cost_usd as number } : {}) }
}
const unspent = <T>(v: T): T => Array.isArray(v) ? v.map(unspent) as T : typeof v !== "object" || v === null ? v
  : Object.fromEntries(Object.entries(v).filter(([k, x]) => k !== "spend" || typeof x !== "object" || x === null).map(([k, x]) => [k, unspent(x)])) as T
const journalRefused = (shape: string, why: string, end: Ending, promptBytes: number): void =>
  console.error(`[described] produce ${shape} refused 422 (${why}): stop_reason ${end.stop_reason ?? "unknown"}, output_tokens ${end.output_tokens ?? "unknown"}, prompt ${promptBytes} bytes`)
const OUTER_FENCE = /```[^\n`]*\n([\s\S]*)\n```/
const unfenced = (t: string): string => {
  try { JSON.parse(t); return t } catch {}
  const m = t.match(OUTER_FENCE)
  return m ? m[1]! : t
}
let resolveMs = 330_000, onSchemaChanged: (() => Promise<void>) | undefined
export const setResolveMs = (ms: number): void => { resolveMs = ms }
export const setOnSchemaChanged = (fn: (() => Promise<void>) | undefined): void => { onSchemaChanged = fn }
const resolve = async (pointer: object) => {
  try { const r = await fetch(new URL(ROUTE.RESOLVE, DISCOVERY_URL).href, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `${ROUTE.AUTH} ${KEY}` }, body: JSON.stringify({ pointer }), signal: AbortSignal.timeout(resolveMs), timeout: false }); return r.ok ? { ok: true, status: r.status, body: (await r.json()) as unknown, text: "" } : { ok: false, status: r.status, body: null, text: await r.text() } }
  catch (e) { return { ok: false, status: 504, body: null, text: JSON.stringify({ error: String(e), unserved: (pointer as { type?: unknown }).type }) } }
}

export const records = async (shape: string, pointer: object) => resolve({ ...pointer, type: shape })

const primaryInputShapeOf = (inputs: unknown): string => {
  const f = Array.isArray(inputs) ? inputs[0] : inputs
  return typeof f === "string" ? f : typeof f === "object" && f !== null && typeof (f as { shape?: unknown }).shape === "string" ? String((f as { shape: string }).shape) : ""
}

const make = async (p: Ask): Promise<Response> => {
  if (p.shape === "activity_template") return fail(422, "activity_template cannot be produced directly; activities enter the pool only from consumed traces")
  const isInterpolate = p.shape === SHAPE.INTERPOLATE
  let rawSchema: Row | undefined
  let activeInterpolateSchemas: Row[] = []
  let activeByTarget = new Map<string, Row>()

  if (isInterpolate) {
    const allSch = await records(SHAPE.READ, { shape: SHAPE.SCHEMA })
    if (!allSch.ok) return fail(allSch.status, allSch.text, unservedOf(allSch.text))
    const list = (Array.isArray(allSch.body) ? allSch.body : []) as Row[]
    const latestByKey = new Map<string, Row>()
    for (const r of [...list].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))) latestByKey.set(`${String(r.target ?? "")}|${String(r.variant ?? "")}`, r)
    const superseded = new Set<string>()
    for (const r of latestByKey.values()) if (r.retired !== true) for (const sup of [r.supersedes ?? []].flat()) if (typeof sup === "string" && sup.trim() !== "") superseded.add(sup.trim())
    const inShape = String(p.variant ?? "").trim(), allowedSet = Array.isArray(p.allowed_targets) && p.allowed_targets.length > 0 ? new Set(p.allowed_targets.map(String)) : undefined
    let cands = [...latestByKey.values()].filter((r) => {
      const target = String(r.target ?? "").trim()
      return r.role === SHAPE.DESCRIBED && isValidOpenSchema(r) && !superseded.has(target) && (allowedSet === undefined || allowedSet.has(target)) && (inShape === "" || primaryInputShapeOf(r.inputs) === inShape)
    })
    if (cands.length > 0) {
      const pAns = allowedSet === undefined ? await records(SHAPE.POSTERIOR, { cells: cands.map((s) => `schema/${String(s.target)}`) }).catch(() => ({ ok: false, body: null })) : { ok: false, body: null }
      const posts = pAns.ok ? (pAns.body as { posts?: Array<{ alpha?: number; beta?: number }> } | null)?.posts : undefined
      const negLift = (a = 1, b = 1): boolean => { const tot = a + b, n = tot - 2; if (n < 6) return false; const p0 = a / tot; return p0 + 1.28155 * Math.sqrt((p0 * (1 - p0)) / (tot + 1)) < 0.40 }
      cands = cands.map((r, i) => ({ r, a: Number(posts?.[i]?.alpha ?? 1), b: Number(posts?.[i]?.beta ?? 1) })).filter(({ a, b }) => !negLift(a, b)).sort((x, y) => (Number(y.a > 1) - Number(x.a > 1)) || (Number(y.r.seq ?? 0) - Number(x.r.seq ?? 0))).map((x) => x.r)
      const byIn = new Map<string, number>(); cands = cands.filter((r) => { const k = primaryInputShapeOf(r.inputs), c = byIn.get(k) ?? 0; if (c >= 8) return false; byIn.set(k, c + 1); return true })
    }
    activeInterpolateSchemas = cands.sort((a, b) => String(a.target).localeCompare(String(b.target)))
    if (activeInterpolateSchemas.length === 0) {
      return Response.json({ declined: true, shape: SHAPE.INTERPOLATE, why: "no active target schemas", spend: { prompt_bytes: 0 } })
    }
    activeByTarget = new Map(activeInterpolateSchemas.map((s) => [String(s.target), s]))
    const combinedInputs = inShape !== ""
      ? [inShape]
      : [...new Set(activeInterpolateSchemas.flatMap((s) => Array.isArray(s.inputs) ? s.inputs : []))]
    const combinedContext = activeInterpolateSchemas.flatMap((s) => Array.isArray(s.context) ? s.context : [])
    rawSchema = {
      id: `interpolate:${inShape || "any"}`,
      shape: SHAPE.SCHEMA,
      role: SHAPE.DESCRIBED,
      target: SHAPE.INTERPOLATE,
      description: [
        "Inspect the shown input impulse(s) against target_schemas.",
        'Emit {"items": [{"shape": "<target>", ...fields, "uses": [...]}, ...]} containing ONLY the target shapes whose structural condition and literal value are actually present in the input (0 to 8 items; multiple items may share a shape or emit different shapes when multiple apply).',
        "A compound input asking multiple questions still realizes every target shape whose sub-task entity and literal value appear in the input.",
        'Emit {"declined": "<short reason>"} when none of target_schemas apply.',
        "Copy literal values verbatim from the input; never fabricate values absent from the input.",
        "uses lists each shown row's own top-level id that this relies on.",
        "Reply with only the JSON object: no prose, no code fence.",
      ].join(" "),
      inputs: combinedInputs,
      context: combinedContext,
      schema: { type: "object" },
      keep_share: 0.5,
      rank_context: true,
    } as Row
  } else {
    const sch = await records(SHAPE.READ, { shape: SHAPE.SCHEMA, where: { target: p.shape } })
    if (!sch.ok) return fail(sch.status, sch.text, unservedOf(sch.text))
    const want = String(p.variant ?? "")
    const latestByKey = new Map<string, Row>()
    for (const r of [...(sch.body as Row[])].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))) {
      latestByKey.set(`${String(r.target ?? "")}|${String(r.variant ?? "")}`, r)
    }
    rawSchema = latestByKey.get(`${p.shape}|${want}`)
    if (rawSchema?.retired === true) return fail(422, `shape_schema ${p.shape}${want ? `:${want}` : ""} is retired`)
  }
  const unseeded = rawSchema === undefined
  const schema: Row = rawSchema ?? ({
    id: `open:${p.shape}`,
    shape: SHAPE.SCHEMA,
    target: p.shape,
    description: `Produce a valid JSON object for shape "${p.shape}" from the shown episode impulses. Cite row ids used in "uses" when applicable. Reply with only the JSON object.`,
    inputs: [],
    context: [{ answers_a_call: true, keep: true }],
    schema: { type: "object", additionalProperties: true },
    keep_share: 0.5,
    rank_context: true,
  } as Row)
  if (typeof p.via_ref !== "string" || p.via_ref === "") return fail(422, `via_ref ${JSON.stringify(p.via_ref ?? null)} names no channel row`)
  const chs = await records(SHAPE.READ, { shape: SHAPE.CHANNEL, ids: [p.via_ref] })
  if (!chs.ok) return fail(chs.status, chs.text, unservedOf(chs.text))
  const [channel] = chs.body as Row[]
  if (channel === undefined || !Array.isArray(channel.calls)) return fail(422, `via_ref ${JSON.stringify(p.via_ref ?? null)} names no channel row`)
  const budget = validBudget(schema.context_budget) ?? validBudget(channel.context_budget) ?? CONTEXT_BUDGET
  const cleanRefs = Array.isArray(p.input_refs) ? p.input_refs.filter((x): x is string => typeof x === "string") : []
  const ins = cleanRefs.length > 0 ? await records(SHAPE.READ, { ids: cleanRefs }) : { ok: true, status: 200, body: [], text: "" }
  if (!ins.ok) return fail(ins.status, ins.text, unservedOf(ins.text))
  if (!Array.isArray(schema.inputs)) return fail(422, SHAPE.SCHEMA)

  const all = ins.body as Row[], wanted = [schema.inputs, schema.context ?? []].flat()
  const hasCallAnswers = wanted.some((x) => typeof x === "object" && x !== null && (x as { answers_a_call?: unknown }).answers_a_call === true)
  let rootId: string | undefined, rootRowAt: string | undefined, rootRowFound: Row | undefined
  const rootOf = async (): Promise<void> => {
    if (rootId !== undefined) return
    const sel = all.find((r) => r.id === p.selection_ref) ?? await records(SHAPE.READ, { ids: [p.selection_ref] }).then((a) => (a.ok && Array.isArray(a.body) ? (a.body as Row[])[0] : undefined))
    rootId = typeof sel?.root === "string" ? sel.root : ""
    if (rootId === "") console.error(`[described] the selection names no root or could not be read; this ${p.shape} row is written without one`)
  }
  const rootRowOf = (): Row | undefined => (rootRowAt !== rootId ? (rootRowAt = rootId, rootRowFound = all.find((r) => r.id === rootId)) : rootRowFound)
  const sameGap = (id: string): boolean => {
    const rr = rootRowOf(), x = all.find((r) => r.id === id)
    return rr !== undefined && rr.gap_id !== undefined && rr.gap_id !== null && rr.gap_id !== "" && x !== undefined && x.shape === rr.shape && x.role === rr.role && JSON.stringify(x.gap_id) === JSON.stringify(rr.gap_id)
  }
  const byIdAll = new Map(all.map((r) => [String(r.id), r]))
  let ancestorCacheAt: string | undefined, ancestorIdsCache = new Set<string>()
  const ancestorIdsOf = (): Set<string> => {
    if (ancestorCacheAt === rootId) return ancestorIdsCache
    ancestorCacheAt = rootId
    const anc = new Set<string>()
    const rr = rootRowOf()
    if (rr !== undefined) {
      let frontier = [rr.input_refs ?? []].flat().map(String).filter(Boolean)
      for (let hop = 0; hop < 6 && frontier.length > 0; hop++) {
        const next: string[] = []
        for (const id of frontier) {
          if (anc.has(id) || id === rootId) continue
          anc.add(id)
          const row = byIdAll.get(id)
          if (row !== undefined) {
            for (const ref of [row.input_refs ?? []].flat().map(String)) if (ref !== "" && !anc.has(ref)) next.push(ref)
          }
        }
        frontier = next
      }
    }
    ancestorIdsCache = anc
    return anc
  }
  const elsewhere = (r: Row): boolean => {
    if (rootId === undefined || rootId === "") return false
    if (r.root === undefined) {
      const rr = rootRowOf()
      if (rr === undefined || (r.shape !== "world_changed" && r.shape !== "gap")) return false
      if (String(r.id) === rootId || sameGap(String(r.id))) return false
      return !ancestorIdsOf().has(String(r.id))
    }
    if (r.root === rootId || sameGap(String(r.root))) return false
    const anc = ancestorIdsOf()
    return !anc.has(String(r.id)) && !anc.has(String(r.root))
  }
  const ownSelection = (sel: Row): boolean => typeof sel.root === "string" && sel.root !== "" && rootId !== undefined && rootId !== "" && !elsewhere(sel)
  await rootOf()
  const isDetectorNoveltyRoot = rootRowOf()?.role === "detector" && rootRowOf()?.shape !== "gap"
  const CALL_ANSWER_EXCLUDED = new Set(["request", "answer", "outcome", "due", "land_verdict", "shape_schema", p.shape])
  const answersOf = hasCallAnswers ? (() => {
    const ownSel = (sid: unknown): boolean => { const s = byIdAll.get(String(sid)); return s !== undefined && s.shape === "selection" && (rootId === "" || s.root === rootId) }
    const calls = new Set(all.filter((r) => r.shape === "hop" && r.phase === "started" && (r.kind === "call" || r.kind === "run") && ownSel(r.selection_ref) && typeof r.call_id === "string").map((r) => String(r.call_id)))
    return (r: Record<string, unknown>): boolean => {
      if (unseeded && rootId !== "" && String(r.id) === rootId) return true
      if (r.shape !== "hop" && typeof r.call_id === "string" && calls.has(r.call_id)) return true
      if (r.role === SHAPE.DESCRIBED && !CALL_ANSWER_EXCLUDED.has(String(r.shape)) && (ownSel(r.selection_ref) || (rootId !== "" && r.root === rootId))) return true
      if (r.role === "person" && (r.shape === "land_verdict" || r.shape === "outcome")) return true
      return false
    }
  })() : undefined

  let used = all.flatMap((r) => {
    const e = wanted.find((x) => matches(r, x, answersOf)) as Entry | undefined
    if (e === undefined) return []
    const on = String(e.join?.on ?? ""), take = [e.join?.take ?? []].flat().map(String).filter((k) => r[k] === undefined)
    const from = on && take.length > 0 ? all.find((x) => x !== r && x.shape === r.shape && x[on] !== undefined && x[on] === r[on]) : undefined
    return [from === undefined ? r : { ...r, ...Object.fromEntries(take.filter((k) => from[k] !== undefined).map((k) => [k, from[k]])) }]
  })
  const inputs = new Set((schema.inputs as unknown[]).map((e) => typeof e === "object" && e !== null ? String((e as { shape?: unknown }).shape) : String(e)))
  if (isDetectorNoveltyRoot && rootId !== "") {
    used = used.filter((r) => !(r.shape === "answer" && r.root !== undefined && r.root !== rootId))
    if (p.shape === "answer") {
      const hasDataCallAns = used.some((x) => x.id !== rootId && x.shape !== "boundShape" && x.shape !== "uiViewState" && x.shape !== "world_changed" && x.shape !== "outcome" && x.shape !== "failure" && x.shape !== "hop")
      used = used.filter((r) => {
        if (r.shape === "world_changed" && String(r.id) !== rootId) return false
        if (r.shape === "outcome" && r.root !== rootId) return false
        if (r.shape === "uiViewState") return false
        if (hasDataCallAns && r.shape === "boundShape") return false
        return true
      })
    }
  }
  const isInput = (r: Row): boolean => {
    if (!inputs.has(String(r.shape)) || elsewhere(r)) return false
    const rr = rootRowOf()
    if (rr !== undefined && String(r.shape) === String(rr.shape)) {
      return String(r.id) === rootId || sameGap(String(r.id))
    }
    return true
  }
  const entryOf = (r: Row): Entry | undefined => wanted.find((x) => matches(r, x, answersOf)) as Entry | undefined
  const left = new Set<string>(), newest = new Map<string, Row>()
  for (const r of [...used].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))) {
    const by = entryOf(r)?.latest_by
    if (typeof by !== "string") continue
    const k = `${wanted.findIndex((x) => matches(r, x, answersOf))}|${inputs.has(String(r.shape)) && elsewhere(r) ? "elsewhere|" : ""}${JSON.stringify(r[by])}`
    if (newest.has(k)) left.add(newest.get(k)!.id)
    newest.set(k, r)
  }
  for (const w of used.filter((r) => !left.has(r.id) && entryOf(r)?.whole === true)) {
    const c = entryOf(w)?.covers
    if (typeof c?.shape === "string" && typeof c.on === "string" && w[c.on] !== undefined) for (const r of used) if (r !== w && r.shape === c.shape && r[c.on] === w[c.on]) left.add(r.id)
  }
  used = used.filter((r) => !left.has(r.id))
  if (hasCallAnswers) {
    const answeredCallIds = new Set(used.filter((r) => r.shape !== "hop" && typeof r.call_id === "string" && r.call_id !== "").map((r) => String(r.call_id)))
    used = used.filter((r) => r.shape !== "hop" || (r.phase === "ended" && (r.kind === "call" || r.kind === "run") && !answeredCallIds.has(String(r.call_id ?? ""))))
  }
  const wantsOwnRequests = p.shape === "request" && wanted.some((x) => (typeof x === "string" ? x === "request" : typeof x === "object" && x !== null && (x as { shape?: unknown }).shape === "request"))
  const recentReqIds = wantsOwnRequests
    ? new Set(all.filter((r) => r.shape === "request" && (rootId === "" || r.root === rootId)).sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0)).slice(-8).map((r) => r.id))
    : undefined
  const isViewRow = (r: Row): boolean => r.shape === "uiViewState" || (r.shape === "hop" && typeof r.output === "object" && r.output !== null && !Array.isArray(r.output) && (r.output as Record<string, unknown>).shape === "uiViewState")
  const isWhole = (r: Row): boolean => !isInput(r) && (entryOf(r)?.whole === true || isViewRow(r))
  const compactReq = (r: Row): Row => {
    const ptr = typeof r.pointer === "object" && r.pointer !== null ? r.pointer as Record<string, unknown> : undefined
    return {
      id: r.id, seq: r.seq, shape: r.shape,
      ...(typeof r.why === "string" && r.why !== "" ? { why: r.why.slice(0, 300) } : {}),
      ...(ptr ? { pointer_type: ptr.type, pointer: ptr } : {}),
      ...(typeof r.none === "string" && r.none !== "" ? { none: r.none.slice(0, 300) } : {}),
    }
  }
  const stripViewObj = (o: Record<string, unknown>): Record<string, unknown> => {
    if (o.shape !== "uiViewState" || o.is_component_view === true || !Array.isArray(o.entries)) return o
    const { components: _c, reads: _rd, notDrawn: _nd, writtenBy: _wb, writtenAt: _wa, undoOf: _uo, restoreOf: _ro, isDefault: _id, isComponentView: _icv, ...rest } = o
    return rest
  }
  const compactViewState = (r: Row): Row => {
    if (r.shape === "uiViewState") return stripViewObj(r) as Row
    if (r.shape === "hop" && typeof r.output === "object" && r.output !== null && !Array.isArray(r.output) && (r.output as Record<string, unknown>).shape === "uiViewState") {
      return { ...r, output: stripViewObj(r.output as Record<string, unknown>) } as Row
    }
    return r
  }
  const shownAs = (r: Row): Row => isInput(r) ? unspent(r)
    : (wantsOwnRequests && r.shape === "request" ? clip(compactReq(r), 1024) : clip(unspent(isViewRow(r) ? compactViewState(r) : r), isWhole(r) ? INPUT_ROW_MAX : CONTEXT_ROW_MAX))
  if (recentReqIds !== undefined) used = used.filter((r) => r.shape !== "request" || recentReqIds.has(r.id))
  const inputRows = used.filter(isInput), inputIds = inputRows.map((r) => r.id)

  const bound = async (pointer: object): Promise<object | { unbound: string }> => {
    const out: Array<[string, unknown]> = []
    for (const [k, v] of Object.entries(pointer)) {
      const o = typeof v === "object" && v !== null ? v as Record<string, unknown> : undefined
      if (o?.["x-inputs"] === true) { out.push([k, inputIds]); continue }
      if ((typeof o?.["x-inputs"] === "string" && o["x-inputs"].length > 0) || Array.isArray(o?.["x-inputs"])) {
        const fields = [o["x-inputs"]].flat().filter((x): x is string => typeof x === "string" && x.length > 0)
        const vals = fields.map((f) => [...new Set(inputRows.map((r) => (Object.hasOwn(r, f) ? r[f] : undefined)).filter((x) => x !== undefined && x !== null && x !== ""))]).find((v) => v.length > 0) ?? []
        if (vals.length === 0) { if (o.optional === true) continue; return { unbound: `${k}: input rows lack ${fields.join("|")}` } }
        out.push([k, k === "ids" || k === "asks" || vals.length !== 1 ? vals : vals[0]]); continue
      }
      if (typeof o?.["x-since"] === "string") {
        const a = await records(SHAPE.SUMMARY, { shape: String(o["x-since"]), summarize: ["shape"] })
        if (!a.ok) return { unbound: `${k}: the newest ${String(o["x-since"])} could not be counted` }
        const n = (a.body as { newest_seq?: unknown } | undefined)?.newest_seq
        out.push([k, typeof n === "number" && Number.isFinite(n) ? n : 0]); continue
      }
      if (o !== undefined && !Array.isArray(v)) { const sub = await bound(o); if ("unbound" in sub) return sub; out.push([k, sub]); continue }
      out.push([k, v])
    }
    return Object.fromEntries(out)
  }
  const rawRB = (schema as { reads_budget?: unknown }).reads_budget
  const readsBudget = typeof rawRB === "number" && Number.isFinite(rawRB) && rawRB > 0 ? rawRB : 65_536
  const boundReadRows = (body: unknown, type: string): unknown => {
    if (type !== SHAPE.READ || !Array.isArray(body) || JSON.stringify(body).length <= readsBudget) return body
    const sorted = body.map((item, idx) => ({ item, idx })).sort((a, b) => (Number((b.item as Row)?.seq ?? 0) - Number((a.item as Row)?.seq ?? 0)) || (b.idx - a.idx))
    const picked: unknown[] = []; let readSpent = 0
    for (const { item } of sorted) { const sz = JSON.stringify(item).length + (picked.length === 0 ? 2 : 1); if (readSpent + sz <= readsBudget) { readSpent += sz; picked.push(item) } }
    return picked.reverse()
  }
  const episodeScopeRows = (): Row[] => used.filter((r) => isInput(r) || (rootId !== "" && (r.root === rootId || String(r.id) === rootId)))
  const scopeAllows = (schemaObj: unknown, epRows: Row[]): boolean => {
    const reqAny = typeof schemaObj === "object" && schemaObj !== null ? (schemaObj as Record<string, unknown>)["x-requires-any"] : undefined
    if (!Array.isArray(reqAny) || reqAny.length === 0) return true
    const rr = rootRowOf()
    return reqAny.some((raw) => {
      if (typeof raw !== "object" || raw === null) return false
      const c = raw as { shape?: unknown; role?: unknown }
      if (typeof c.shape !== "string") {
        return typeof c.role === "string" && (rr?.role === c.role || inputRows.some((x) => x.role === c.role))
      }
      return epRows.some((x) =>
        x.shape === c.shape && (typeof c.role !== "string" || x.role === c.role),
      )
    })
  }
  const stripMetaKeys = (schemaObj: unknown): unknown => {
    if (typeof schemaObj !== "object" || schemaObj === null || Array.isArray(schemaObj)) return schemaObj
    return Object.fromEntries(Object.entries(schemaObj as Record<string, unknown>).filter(([k]) => !k.startsWith("x-requires") && k !== "x-mutates" && k !== "x-pure-read" && k !== "x-introspection"))
  }
  const filterDescriptionsByDeclaredScope = (raw: unknown, declaredOnly: boolean): unknown => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw
    const epRows = episodeScopeRows()
    const filterObj = (x: Record<string, unknown>): Record<string, unknown> => {
      const inputsMap = typeof x.shape_inputs === "object" && x.shape_inputs !== null && !Array.isArray(x.shape_inputs)
        ? (x.shape_inputs as Record<string, unknown>) : undefined
      if (!inputsMap) return x
      const hasInputs = Object.keys(inputsMap).length > 0
      const callableOnly = declaredOnly && hasInputs
      const blocked = new Set(Object.entries(inputsMap).filter(([, sc]) => !scopeAllows(sc, epRows)).map(([k]) => k))
      const out: Record<string, unknown> = { ...x }
      for (const k of ["shape_descriptions", "shape_inputs", "shape_answers", "shape_changes", "shape_consumes"]) {
        const m = out[k]
        if (typeof m === "object" && m !== null && !Array.isArray(m)) {
          out[k] = Object.fromEntries(
            Object.entries(m as Record<string, unknown>)
              .filter(([name]) => !blocked.has(name) && (!callableOnly || Object.hasOwn(inputsMap, name)))
              .map(([name, val]) => [name, k === "shape_inputs" ? stripMetaKeys(val) : val]),
          )
        }
      }
      if (callableOnly) {
        delete out.data_shapes
        delete out.shape_producers
      }
      return out
    }
    const o = raw as Record<string, unknown>
    if (typeof o.content === "object" && o.content !== null && !Array.isArray(o.content)) {
      return { ...o, content: filterObj(o.content as Record<string, unknown>) }
    }
    return filterObj(o)
  }
  const conceptIdsShown: string[] = []
  const compactConceptSearch = async (raw: unknown): Promise<unknown> => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw
    const o = raw as Record<string, unknown>
    const inner = typeof o.content === "object" && o.content !== null && !Array.isArray(o.content) ? o.content as Record<string, unknown> : o
    if (!Array.isArray(inner.matches)) return raw
    const rawMatches = inner.matches.filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null && !Array.isArray(m))
    const ids = rawMatches.map((m) => (typeof m.id === "string" && m.id.startsWith("concept_") ? m.id : "")).filter(Boolean)
    const postById = new Map<string, { alpha: number; beta: number }>()
    if (ids.length > 0) {
      const postAns = await records(SHAPE.POSTERIOR, { cells: ids.map((id) => `concept|${id}`) }).catch(() => ({ ok: false, body: null }))
      const posts = postAns.ok ? (postAns.body as { posts?: unknown } | null)?.posts : undefined
      if (Array.isArray(posts) && posts.length === ids.length) {
        posts.forEach((post: { alpha?: unknown; beta?: unknown } | null | undefined, i: number) => {
          const a = post?.alpha, b = post?.beta
          if (typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) {
            postById.set(ids[i]!, { alpha: a, beta: b })
          }
        })
      }
    }
    const keptMatches: Array<{ match: Record<string, unknown>; credited: number; nonStory: number; mean: number; idx: number }> = []
    for (let idx = 0; idx < rawMatches.length; idx++) {
      const m = rawMatches[idx]!
      const id = typeof m.id === "string" ? m.id : ""
      const post = id ? postById.get(id) : undefined
      let mean = 0.5
      let credited = 0
      if (post) {
        const s = post.alpha + post.beta
        const n = Math.max(0, (post.alpha - 1) + (post.beta - 1))
        mean = post.alpha / s
        const variance = (post.alpha * post.beta) / (s * s * (s + 1))
        const ub90 = Math.min(1, mean + 1.2816 * Math.sqrt(Math.max(0, variance)))
        if (n >= 4 && ub90 < 0.40) continue
        if (post.alpha > 1) credited = 1
      }
      const nextM: Record<string, unknown> = { ...m }
      if (typeof nextM.content === "string" && nextM.content.length > CONCEPT_CONTENT_MAX) {
        nextM.content = `${nextM.content.slice(0, CONCEPT_CONTENT_MAX)}...`
      } else if (typeof nextM.content === "object" && nextM.content !== null) {
        const s = JSON.stringify(nextM.content)
        if (s.length > CONCEPT_CONTENT_MAX) nextM.content = `${s.slice(0, CONCEPT_CONTENT_MAX)}...`
      }
      if (id.startsWith("concept_")) conceptIdsShown.push(id)
      keptMatches.push({ match: nextM, credited, nonStory: m.shape === "story" ? 0 : 1, mean, idx })
    }
    keptMatches.sort((a, b) => (b.credited - a.credited) || (b.nonStory - a.nonStory) || (Math.abs(b.mean - a.mean) > 1e-9 ? b.mean - a.mean : 0) || (a.idx - b.idx))
    const nextInner = { ...inner, matches: keptMatches.map((x) => x.match) }
    return inner === o ? nextInner : { ...o, content: nextInner }
  }
  const looked: unknown[] = [], answered: Array<{ type: string; answer: unknown }> = [], ownerShown: unknown[] = []
  for (const marked of [schema.reads ?? []].flat() as object[]) {
    const { shown: mark, optional, ...pointer } = marked as Record<string, unknown>, ptr = await bound(pointer)
    if ("unbound" in ptr) { if (optional === true) continue; return fail(502, String(ptr.unbound)) }
    const r = await resolve(ptr)
    if (!r.ok) { if (optional === true) continue; return fail(r.status, r.text, unservedOf(r.text)) }
    const pType = String((pointer as { type?: unknown }).type ?? "")
    const declaredOnly = (pointer as { declared?: unknown }).declared === true
    let rawBody = pType === "shapeDescriptions" ? filterDescriptionsByDeclaredScope(unspent(r.body), declaredOnly) : unspent(r.body)
    if (pType === "conceptSearch" || (typeof rawBody === "object" && rawBody !== null && !Array.isArray(rawBody) && ((rawBody as Record<string, unknown>).shape === "conceptMatches" || ((rawBody as { content?: { shape?: unknown } }).content?.shape === "conceptMatches")))) {
      rawBody = await compactConceptSearch(rawBody)
    }
    const body = boundReadRows(rawBody, pType)
    looked.push(body); if (mark === true) ownerShown.push(body); answered.push({ type: pType, answer: body })
  }
  const inCap = Math.max(budget, INPUT_ROW_MAX), inKeep = new Set<string>(); let inSpent = 0
  for (const r of [...used.filter(isInput)].sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0))) { const sz = JSON.stringify(unspent(r)).length; if (inKeep.size === 0 || inSpent + sz <= inCap) { inSpent += sz; inKeep.add(r.id) } }
  used = used.filter((r) => !isInput(r) || inKeep.has(r.id))
  const tooBig = used.filter((r) => isInput(r) && JSON.stringify(unspent(r)).length > INPUT_ROW_MAX)
  if (tooBig.length > 0) return fail(422, `input rows too big to show whole: ${tooBig.map((r) => `${String(r.shape)} ${r.id} (${JSON.stringify(unspent(r)).length} bytes)`).join(", ")}`)

  const order = new Map(used.map((r, i) => [r.id, typeof r.seq === "number" ? r.seq : i]))
  const newestFirst = (rs: Row[]): Row[] => [...rs].sort((a, b) => (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0))
  const share = typeof schema.keep_share === "number" && schema.keep_share > 0 && schema.keep_share <= 1 ? schema.keep_share : 0
  if (share > 0 || schema.rank_context === true) await rootOf()
  const ofRoot = (r: Row): boolean => {
    if (r.shape === "request") return rootId === "" || r.root === rootId
    if (elsewhere(r)) return false
    const s = byIdAll.get(String(r.selection_ref))
    const anc = ancestorIdsOf()
    if ((rootId !== "" && (r.root === rootId || String(r.id) === rootId)) || (s !== undefined && ownSelection(s)) || anc.has(String(r.id)) || (typeof r.root === "string" && anc.has(r.root))) return true
    if (r.role === "walk" && r.shape === "failure" && rootId !== "") {
      const reqRow = typeof r.request_ref === "string" ? byIdAll.get(r.request_ref) : undefined
      if (reqRow?.root === rootId || [r.input_refs ?? []].flat().some((id) => String(id) === rootId)) return true
    }
    if (r.role === "person" && r.root === undefined && rootId !== "" && [r.input_refs ?? []].flat().some((id) => { const ref = String(id); const refRow = byIdAll.get(ref); return ref === rootId || anc.has(ref) || refRow?.root === rootId || (typeof refRow?.root === "string" && anc.has(refRow.root)) || ownSelection(byIdAll.get(String(refRow?.selection_ref)) ?? ({ id: "" } as Row)) })) return true
    return false
  }
  const hasRepoAudience = used.some((x) => (isInput(x) || ofRoot(x)) && (x.shape === "gap" || x.role === "person" || x.role === "owner"))
  const sharedOwner = (r: Row): boolean => r.role === SHAPE.OWNER && r.root == null && r.selection_ref == null && (r.shape !== "repository" || hasRepoAudience)
  const isGradientRow = (r: Row): boolean =>
    !isInput(r) && ofRoot(r) && (
      ((r.shape === "outcome" || r.shape === "land_verdict") && (r.role === "person" || r.r === 0))
      || (r.shape === "failure" && r.kind === "stall")
      || (r.shape === "world_changed" && r.role === "person" && ancestorIdsOf().has(String(r.id)))
    )
  const isTransientCallAnswer = (x: Row): boolean =>
    hasCallAnswers && !isInput(x) && entryOf(x)?.whole !== true && !STATEFUL_CALL_SHAPES.has(String(x.shape)) && !isGradientRow(x)
    && (answersOf?.(x) === true || (x.shape === "hop" && x.phase === "ended" && (x.kind === "call" || x.kind === "run")))
  const allowedTransientIds = hasCallAnswers
    ? new Set(newestFirst(used.filter(isTransientCallAnswer)).slice(0, TRANSIENT_CALL_ANSWER_CAP).map((r) => r.id))
    : undefined
  const withinTransientCap = (x: Row): boolean => !isTransientCallAnswer(x) || (allowedTransientIds?.has(x.id) ?? true)
  const kept = share > 0 ? used.filter((r) => !isInput(r) && entryOf(r)?.keep === true && withinTransientCap(r) && (ofRoot(r) || sharedOwner(r))) : []
  const citesInput = (r: Row): boolean => [r.input_refs].flat().some((id) => inputIds.includes(String(id)))
  const reqRows = all.some((r) => r.shape === SHAPE.REQUIRES) ? all.filter((r) => r.shape === SHAPE.REQUIRES) : await records(SHAPE.READ, { shape: SHAPE.REQUIRES }).then((a) => (a.ok && Array.isArray(a.body) ? a.body as Row[] : []))
  const reqs = [...reqRows.filter((r) => r.role === SHAPE.OWNER).sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0)).reduce((m, r) => m.set(JSON.stringify([String(r.for), String(r.needs)]), r), new Map<string, Row>()).values()].filter((r) => r.retired !== true)
  const required = reqs.flatMap((q) => {
    const m = new Map<string, Row>()
    for (const r of [...used].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))) {
      if (!isInput(r) && citesInput(r) && String(r.shape) === String(q.needs) && Object.entries((q.where ?? {}) as Record<string, unknown>).every(([k, v]) => typeof v === "object" && v !== null && !Array.isArray(v) ? true : Array.isArray(v) ? v.includes(r[k]) : r[k] === v)) m.set(typeof q.latest_by === "string" ? JSON.stringify(r[q.latest_by]) : r.id, r)
    }
    return [...m.values()]
  })

  const fitted = new Set<string>(); let spent = 0
  const fill = (rs: Row[], cap: number, sort: (rs: Row[]) => Row[] = newestFirst): void => {
    for (const r of sort(rs)) { if (fitted.has(r.id)) continue; const size = JSON.stringify(shownAs(r)).length; if (spent + size <= cap) { spent += size; fitted.add(r.id) } }
  }
  const listed = (r: Row): number => wanted.findIndex((x) => matches(r, x, answersOf))
  fill(used.filter(isGradientRow), Math.min(budget, Math.max(4096, Math.floor(budget * 0.25))))
  fill(kept, budget * share, (rs) => [...rs].sort((a, b) => (Number(sharedOwner(b)) - Number(sharedOwner(a))) || (listed(a) - listed(b)) || ((order.get(b.id) ?? 0) - (order.get(a.id) ?? 0))))
  fill(required, Math.min(budget, spent + budget * share))
  const naming = newestFirst(used.filter((r) => !isInput(r) && Array.isArray(r.against_refs) && r.against_refs.length > 0)).slice(0, 5)
  fill(naming, budget)
  const named = new Set(naming.filter((r) => fitted.has(r.id)).flatMap((r) => (r.against_refs as unknown[]).map(String)))
  fill(used.filter((r) => named.has(r.id) && !isInput(r)), budget)
  const namedNotShown = [...named].filter((id) => used.some((r) => r.id === id) && !fitted.has(id)).slice(0, 20)

  if (schema.rank_context === true) {
    const remaining = used.filter((x) => {
      if (isInput(x) || fitted.has(x.id) || elsewhere(x) || !withinTransientCap(x)) return false
      const s = byIdAll.get(String(x.selection_ref))
      if (s !== undefined && elsewhere(s)) return false
      return true
    }), shapes = [...new Set(remaining.map((r) => String(r.shape)))], score = new Map<string, number>()
    if (shapes.length > 1) {
      const postAns = await records(SHAPE.POSTERIOR, { cells: shapes.map((s) => `context|${p.shape}|${s}`) }).catch(() => ({ ok: false, body: null }))
      const posts = postAns.ok ? (postAns.body as { posts?: unknown } | null)?.posts : undefined
      if (Array.isArray(posts) && posts.length === shapes.length) {
        posts.forEach((post: { alpha?: unknown; beta?: unknown } | null | undefined, i: number) => {
          const a = post?.alpha, b = post?.beta
          score.set(shapes[i], typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 ? a / (a + b) : 0.5)
        })
      }
    }
    fill(remaining, budget, (rs) => [...rs].sort((a, b) => {
      const oa = ofRoot(a) ? 1 : 0, ob = ofRoot(b) ? 1 : 0, sa = score.get(String(a.shape)) ?? 0.5, sb = score.get(String(b.shape)) ?? 0.5
      if (oa !== ob) return ob - oa; if (Math.abs(sb - sa) > 1e-9) return sb - sa
      return (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0)
    }))
  } else fill(used.filter((x) => !isInput(x) && withinTransientCap(x)), budget)

  const seen = used.filter((r) => isInput(r) || fitted.has(r.id)), omitted = used.length - seen.length
  const notShownWhole = used.filter((r) => !isInput(r) && !fitted.has(r.id) && isWhole(r)).slice(0, 20).map((r) => {
    const by = entryOf(r)?.latest_by
    return { shape: r.shape, id: r.id, bytes: JSON.stringify(unspent(r)).length, ...(typeof by === "string" && r[by] !== undefined ? { [by]: r[by] } : {}) }
  })
  const read = looked.flatMap((a) => Array.isArray(a) ? a.filter((x): x is Row => typeof x?.id === "string" && typeof x?.shape === "string" && ([x.input_refs].flat().some((id) => inputIds.includes(String(id))) || ownerShown.includes(a))) : [])
  const rootAncRefs = isDetectorNoveltyRoot ? [rootRowOf()?.input_refs ?? []].flat().filter((x): x is string => typeof x === "string" && x !== "") : []
  const cited = [...new Set([...[...seen, ...read].map((r) => r.id), ...rootAncRefs])], shown = seen.map(shownAs)
  const scrubHex = (s: string): string => s.replace(/\b[0-9a-f]{64}\b/gi, "<id>")
  const headTail = (v: unknown, max = 180): string | undefined => {
    if (typeof v !== "string") return undefined
    const c = scrubHex(v.trim().replace(/\s+/g, " "))
    return !c ? undefined : c.length <= max ? c : `${c.slice(0, Math.floor(max * 0.6))} ... ${c.slice(-Math.floor(max * 0.35))}`
  }
  const priorSteps: Array<Record<string, unknown>> = []
  if (wantsOwnRequests || hasCallAnswers) {
    if (!hasCallAnswers) await rootOf()
    const allAnsweredCallIds = new Set(all.filter((r) => r.shape !== "hop" && typeof r.call_id === "string" && r.call_id !== "").map((r) => String(r.call_id)))
    const evicted = all
      .filter((r) => !isInput(r) && !fitted.has(r.id) && ofRoot(r) && (answersOf?.(r) === true || (r.shape === "hop" && r.phase === "ended" && (r.kind === "call" || r.kind === "run") && !allAnsweredCallIds.has(String(r.call_id ?? ""))) || (r.shape === "failure" && r.role === "walk") || isGradientRow(r)))
      .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
    const STEP_KEYS = ["command", "path", "repo", "start_line", "end_line", "pattern", "query", "symbol", "exit_code", "status", "kind", "reason", "r", "why", "note", "ok", "passed", "pushed", "truncated", "cut", "bytes"] as const
    const packed: Array<Record<string, unknown>> = []
    let stepBytes = 0
    for (let idx = evicted.length - 1; idx >= 0 && packed.length < 36; idx--) {
      const r = evicted[idx]!
      const sel = byIdAll.get(String(r.selection_ref)), req = sel?.from ? byIdAll.get(String(sel.from)) : (typeof r.request_ref === "string" ? byIdAll.get(r.request_ref) : undefined)
      const ptr = (typeof req?.pointer === "object" && req.pointer !== null ? req.pointer : undefined) as Record<string, unknown> | undefined
      const src = (r.shape === "hop" && typeof r.output === "object" && r.output !== null && !Array.isArray(r.output) ? r.output : r) as Record<string, unknown>
      const entry: Record<string, unknown> = { seq: r.seq, shape: String(src.shape ?? r.shape) }
      const callType = ptr?.type ?? r.pointer_type ?? r.call
      if (typeof callType === "string" && callType !== "" && !/^[0-9a-f]{64}$/i.test(callType)) entry.call = callType
      for (const k of STEP_KEYS) {
        const val = src[k] !== undefined ? src[k] : (r[k] !== undefined ? r[k] : ptr?.[k])
        if (typeof val === "number" || typeof val === "boolean") entry[k] = val
        else if (typeof val === "string" && val !== "" && !/^[0-9a-f]{64}$/i.test(val)) entry[k] = scrubHex(val.slice(0, 140))
      }
      if (entry.path === undefined) {
        const cwd = src.cwd ?? ptr?.cwd
        if (typeof cwd === "string" && cwd !== "" && !/^[0-9a-f]{64}$/i.test(cwd)) entry.cwd = scrubHex(cwd.slice(0, 120))
      }
      const rawTxt = [src.stdout, src.stderr, src.content, src.text, src.body, src.start, src.note, src.why].find((x): x is string => typeof x === "string" && x.trim() !== "")
      const pv = headTail(rawTxt, 180)
      if (pv !== undefined) entry.preview = pv
      const sz = JSON.stringify(entry).length + 1
      if (stepBytes + sz > 4096) break
      stepBytes += sz
      packed.push(entry)
    }
    priorSteps.push(...packed.reverse())
  }
  const episodeRequests: Array<Record<string, unknown>> = []
  if (p.shape === "answer" && hasCallAnswers && rootId !== undefined && rootId !== "") {
    const ownReqs = all
      .filter((r) => r.shape === "request" && r.root === rootId)
      .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
      .slice(-16)
    for (const req of ownReqs) {
      const ptr = typeof req.pointer === "object" && req.pointer !== null ? req.pointer as Record<string, unknown> : undefined
      const item: Record<string, unknown> = { seq: req.seq }
      if (typeof ptr?.type === "string" && ptr.type !== "") item.call = ptr.type
      if (typeof ptr?.target === "string" && ptr.target !== "") item.target = scrubHex(ptr.target.slice(0, 140))
      if (typeof ptr?.shape_name === "string" && ptr.shape_name !== "") item.shape_name = scrubHex(ptr.shape_name.slice(0, 80))
      if (typeof req.why === "string" && req.why.trim() !== "") item.why = scrubHex(req.why.trim().slice(0, 240))
      if (typeof req.none === "string" && req.none.trim() !== "") item.none = scrubHex(req.none.trim().slice(0, 200))
      episodeRequests.push(item)
    }
  }
  const cutTails: Array<{ seq: unknown; shape: unknown; tail: string; omitted_keys?: string[] }> = []
  if (hasCallAnswers) {
    const CUT_META_KEYS = new Set(["id", "seq", "t", "writer", "role", "root", "selection_ref", "call_id", "input_refs", "pool_refs"])
    const rawTails: Array<{ seq: number; item: { seq: unknown; shape: unknown; tail: string; omitted_keys?: string[] } }> = []
    for (let idx = 0; idx < seen.length; idx++) {
      const r = seen[idx]!
      if (isInput(r) || shown[idx]?.cut !== true) continue
      const src = (r.shape === "hop" && typeof r.output === "object" && r.output !== null && !Array.isArray(r.output) ? r.output : r) as Record<string, unknown>
      const startStr = String(shown[idx]?.start ?? "")
      const omittedKeys = Object.keys(src).filter((k) => !CUT_META_KEYS.has(k) && !startStr.includes(`"${k}":`)).slice(0, 20)
      const longStr = [src.stdout, src.content, src.stderr, src.text, src.diff].find((x): x is string => typeof x === "string" && x.length > 400)
      const tailText = longStr !== undefined ? scrubHex(longStr.slice(-600)) : scrubHex(JSON.stringify(unspent(src)).slice(-600))
      rawTails.push({ seq: Number(r.seq ?? 0), item: { seq: r.seq, shape: r.shape, tail: tailText, ...(omittedKeys.length > 0 ? { omitted_keys: omittedKeys } : {}) } })
    }
    for (const t of rawTails.sort((a, b) => a.seq - b.seq).slice(-4)) cutTails.push(t.item)
  }
  let text = JSON.stringify({
    description: schema.description,
    ...(isInterpolate
      ? {
          target_schemas: activeInterpolateSchemas.map((s) => ({
            shape: String(s.target),
            description: s.description,
            schema: s.schema,
          })),
        }
      : { schema: schema.schema }),
    inputs: shown,
    reads: looked,
    ...(omitted > 0 ? { omitted: `${omitted} older context rows are not shown` } : {}),
    ...(priorSteps.length > 0 ? { prior_episode_steps: priorSteps } : {}),
    ...(episodeRequests.length > 0 ? { episode_requests: episodeRequests } : {}),
    ...(cutTails.length > 0 ? { cut_tails: cutTails } : {}),
    ...(namedNotShown.length > 0 ? { named_not_shown: `rows a shown refusal names that did not fit: ${namedNotShown.join(", ")}` } : {}),
    ...(notShownWhole.length > 0 ? { not_shown_whole: notShownWhole } : {}),
  })
  const promptBytes = Buffer.byteLength(text)
  let last = { result: {} as Record<string, unknown>, field: "" }
  for (const c of channel.calls as ChannelCall[]) {
    const r = await resolve({ ...c.pointer, [c.input_field]: text })
    if (!r.ok) return fail(r.status, r.text, unservedOf(r.text))
    const result = r.body as Record<string, unknown>
    if (typeof result?.[c.output_field] !== "string") return fail(502, JSON.stringify({ channel: c.pointer.type, missing: c.output_field, result }).slice(0, 1000), unservedOf(result))
    text = String(result[c.output_field]); last = { result, field: c.producer_field }
  }
  const ending = endingOf(last.result), spend = spendOf(last.result, last.field, promptBytes)
  let body: Record<string, unknown>
  try { body = JSON.parse(unfenced(text)) as Record<string, unknown> } catch (e) {
    const why = ending.stop_reason === "max_tokens" ? `output cut at the model's output limit after ${ending.output_tokens ?? "an unknown number of"} tokens` : String(e)
    journalRefused(p.shape, ending.stop_reason === "max_tokens" ? "output cut" : "not JSON", ending, promptBytes)
    return Response.json({ failure: { status: 422, body: `${why}; text began: ${JSON.stringify(text.slice(0, 200))}`, ...ending, spend } }, { status: 422 })
  }
  const resolved: SeqResolved = [], dropped: ShownDropped = []
  const seqResolvedOf = () => resolved.length > 0 ? { seq_resolved: resolved.slice(0, 20) } : {}
  const shownDroppedOf = () => dropped.length > 0 ? { shown_dropped: dropped } : {}
  const refused = (msg: string, gap?: Array<{ value: string; seen_in: string }>): Response => {
    journalRefused(p.shape, gap !== undefined ? "schema, context gap" : "schema", ending, promptBytes)
    return Response.json({ failure: { status: 422, body: msg, refused: "schema", ...ending, ...(gap !== undefined ? { context_gap: gap } : {}), ...seqResolvedOf(), ...shownDroppedOf(), spend } }, { status: 422 })
  }
  const idsOfSeq = new Map<string, Set<string>>()
  for (const r of [...shown, ...read]) if (typeof r.seq === "number" && Number.isInteger(r.seq)) idsOfSeq.set(String(r.seq), (idsOfSeq.get(String(r.seq)) ?? new Set()).add(String(r.id)))
  const seqMap = new Map([...idsOfSeq].filter(([, ids]) => ids.size === 1).map(([seq, ids]) => [seq, [...ids][0]]))
  const stripEmpty = (obj: Record<string, unknown>): Record<string, unknown> => {
    for (const [k, v] of Object.entries(obj)) if (k !== "uses" && (v === "" || v === null)) delete obj[k]
    return obj
  }
  const hasPayloadKeys = (obj: Record<string, unknown>): boolean => Object.keys(obj).some((k) => k !== "uses")
  const zeroSpend = {
    ...spend,
    ...(spend.input_tokens !== undefined ? { input_tokens: 0 } : {}),
    ...(spend.output_tokens !== undefined ? { output_tokens: 0 } : {}),
    ...(spend.cost_usd !== undefined ? { cost_usd: 0 } : {}),
    prompt_bytes: 0,
  }
  if (isInterpolate) {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return refused("interpolate output must be a JSON object")
    }
    if (typeof body.declined === "string" && body.declined.trim() !== "") {
      return Response.json({ declined: true, shape: SHAPE.INTERPOLATE, why: body.declined.trim(), spend })
    }
    if (!Array.isArray(body.items) || body.items.length === 0) {
      return Response.json({ declined: true, shape: SHAPE.INTERPOLATE, why: "empty items", spend })
    }
    const shownIds = new Set([...cited, ...conceptIdsShown])
    const validated: Array<{ shape: string; schemaId: string; payload: Record<string, unknown> }> = []
    for (const raw of body.items.slice(0, 8)) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue
      const obj = { ...(raw as Record<string, unknown>) }
      const itemShape = typeof obj.shape === "string" ? obj.shape.trim() : ""
      const targetSchema = activeByTarget.get(itemShape)
      if (!targetSchema) {
        return refused(`unknown target shape ${JSON.stringify(itemShape)}`)
      }
      delete obj.shape
      let cur = stripEmpty(obj)
      if (!hasPayloadKeys(cur)) continue
      cur = seqsToIds(targetSchema.schema, cur, seqMap, resolved) as Record<string, unknown>
      const unshown = unseenIn(targetSchema.schema, cur, shownIds, "", true)
      if (unshown.length > 0) {
        const carried = embeddedRows([...shown, ...read])
        const asked = [...new Set(unshown.map((u) => u.value).filter((id) => carried.has(id)))]
        if (asked.length > 0) {
          const held = await records(SHAPE.READ, { ids: asked })
          for (const r of (held.ok && Array.isArray(held.body) ? (held.body as Row[]) : [])) {
            const e = carried.get(String(r.id))
            if (e && e.shape === r.shape && e.seq === r.seq && e.writer === r.writer && e.role === r.role) shownIds.add(String(r.id))
          }
        }
      }
      cur = stripEmpty(dropUnshown(targetSchema.schema, cur, shownIds, dropped) as Record<string, unknown>)
      if (!hasPayloadKeys(cur)) continue
      const checked = check(targetSchema.schema as object, cur)
      if (!checked.ok) return refused(`${itemShape}: ${checked.errors}`)
      const unseen = shownIn(targetSchema.schema, cur, shownIds)
      if (unseen.length > 0) {
        const returned = looked.flatMap((a) => Array.isArray(a) ? a.filter((x): x is Row => typeof x?.id === "string") : [])
        return refused(unseen.join("; ").slice(0, 1000), contextGapOf(unseenIn(targetSchema.schema, cur, shownIds).map((u) => u.value), [...shown, ...returned], [...all, ...returned]))
      }
      validated.push({ shape: itemShape, schemaId: String(targetSchema.id), payload: cur })
    }
    if (validated.length === 0) {
      return Response.json({ declined: true, shape: SHAPE.INTERPOLATE, why: "empty items", spend })
    }
    const shownSeqs = used.filter((r) => fitted.has(r.id) && typeof r.seq === "number").map((r) => Number(r.seq))
    await rootOf()
    const producer = String(typeof last.result.served_model === "string" && last.result.served_model !== "" ? last.result.served_model : last.result[last.field])
    const written: unknown[] = []
    for (let idx = 0; idx < validated.length; idx++) {
      const item = validated[idx]!
      const { context_omitted: _o, oldest_shown_seq: _s, root: _r, seq_resolved: _q, shown_dropped: _d, spend: _p, ...said } = item.payload
      const usedConceptIds = Array.isArray(said.uses) ? said.uses.filter((x): x is string => typeof x === "string" && x.startsWith("concept_")) : []
      const row = {
        ...said,
        shape: item.shape,
        schema_ref: item.schemaId,
        input_refs: usedConceptIds.length > 0 ? [...new Set([...cited, ...usedConceptIds])] : cited,
        context_omitted: omitted,
        ...seqResolvedOf(),
        ...shownDroppedOf(),
        ...(rootId ? { root: rootId } : {}),
        ...(shownSeqs.length > 0 ? { oldest_shown_seq: Math.min(...shownSeqs) } : {}),
        selection_ref: p.selection_ref,
        call_id: p.call_id,
        producer,
        spend: idx === 0 ? spend : zeroSpend,
      }
      const w = await records(SHAPE.WRITE, { row, writer: VESSEL_ID, role: SHAPE.DESCRIBED })
      if (!w.ok) return fail(w.status, w.text, unservedOf(w.text))
      written.push(w.body)
    }
    return written.length === 1 ? Response.json(written[0]) : Response.json({ items: written, id: (written[0] as Row | undefined)?.id, spend })
  }
  if (rawSchema?.role === SHAPE.DESCRIBED && typeof body === "object" && body !== null && !Array.isArray(body)) {
    if (typeof body.declined === "string" && body.declined.trim() !== "") {
      return Response.json({ declined: true, shape: p.shape, why: body.declined.trim(), spend })
    }
  }
  body = seqsToIds(schema.schema, body, seqMap, resolved) as Record<string, unknown>

  const shownIds = new Set([...cited, ...conceptIdsShown]), unshown = unseenIn(schema.schema, body, shownIds, "", true)
  if (unshown.length > 0) {
    const carried = embeddedRows([...shown, ...read]), asked = [...new Set(unshown.map((u) => u.value).filter((id) => carried.has(id)))]
    if (asked.length > 0) {
      const held = await records(SHAPE.READ, { ids: asked })
      for (const r of (held.ok && Array.isArray(held.body) ? held.body as Row[] : [])) {
        const e = carried.get(String(r.id))
        if (e && e.shape === r.shape && e.seq === r.seq && e.writer === r.writer && e.role === r.role) shownIds.add(String(r.id))
      }
    }
  }
  body = dropUnshown(schema.schema, body, shownIds, dropped) as Record<string, unknown>
  if (rawSchema?.role === SHAPE.DESCRIBED && typeof body === "object" && body !== null && !Array.isArray(body)) {
    stripEmpty(body)
    if (!hasPayloadKeys(body)) {
      return Response.json({ declined: true, shape: p.shape, why: "empty projection", spend })
    }
  }
  if (p.shape === SHAPE.SCHEMA && (schema.schema as Record<string, unknown>)?.["x-non-constitutional-target"] === true && typeof body.schema === "object" && body.schema !== null && !Array.isArray(body.schema)) {
    const sub = body.schema as Record<string, unknown>
    if (typeof sub.properties === "object" && sub.properties !== null && !Array.isArray(sub.properties) && !Object.hasOwn(sub.properties, "uses")) {
      (sub.properties as Record<string, unknown>).uses = { type: "array", items: { type: "string", "x-shown": "drop" } }
    }
  }
  const checked = check(schema.schema as object, body)
  if (!checked.ok) return refused(checked.errors)
  if (!isInterpolate && p.shape === "request" && typeof body.pointer === "object" && body.pointer !== null && !Array.isArray(body.pointer)) {
    const ptrObj = body.pointer as Record<string, unknown>
    const ptrType = typeof ptrObj.type === "string" ? ptrObj.type.trim() : ""
    const NON_CALLABLE_REQUEST_TYPES = new Set(["request", "answer", "outcome", "due", "world_changed", "gap", "selection", "hop", "failure", "shape_schema", "activity_template", "interpolate", "produce"])
    if (NON_CALLABLE_REQUEST_TYPES.has(ptrType)) {
      return refused(`pointer.type ${JSON.stringify(ptrType)} is not a callable tool shape; choose a callable type from reads shape_inputs or emit {"none": "<why>"}`)
    }
    const sdAns = answered.find((a) => a.type === "shapeDescriptions")?.answer as Record<string, unknown> | undefined
    const rawShapeInputs = (sdAns?.content as Record<string, unknown> | undefined)?.shape_inputs ?? sdAns?.shape_inputs
    if (typeof rawShapeInputs === "object" && rawShapeInputs !== null && !Array.isArray(rawShapeInputs) && Object.keys(rawShapeInputs).length > 0) {
      const shapeInputs = rawShapeInputs as Record<string, unknown>
      if (!Object.hasOwn(shapeInputs, ptrType)) {
        return refused(`pointer.type ${JSON.stringify(ptrType)} is not in reads shape_inputs; choose one of the callable types in shape_inputs or emit {"none": "<why>"}`)
      }
      const inSchema = shapeInputs[ptrType]
      if (typeof inSchema === "object" && inSchema !== null && !Array.isArray(inSchema)) {
        const sRec = inSchema as Record<string, unknown>
        const declaresType = (typeof sRec.properties === "object" && sRec.properties !== null && Object.hasOwn(sRec.properties, "type"))
          || (Array.isArray(sRec.required) && sRec.required.includes("type"))
        const ptrArgs = Object.fromEntries(Object.entries(ptrObj).filter(([k]) => k !== "vessel_id" && k !== "target_vessel_id" && (declaresType || k !== "type")))
        const ptrCheck = check(inSchema as object, ptrArgs)
        if (!ptrCheck.ok) return refused(`pointer (${ptrType}): ${ptrCheck.errors}`)
      }
    }
  }
  const unseen = shownIn(schema.schema, body, shownIds)
  if (unseen.length > 0) {
    const returned = looked.flatMap((a) => Array.isArray(a) ? a.filter((x): x is Row => typeof x?.id === "string") : [])
    return refused(unseen.join("; ").slice(0, 1000), contextGapOf(unseenIn(schema.schema, body, shownIds).map((u) => u.value), [...shown, ...returned], [...all, ...returned]))
  }
  const shownSeqs = used.filter((r) => fitted.has(r.id) && typeof r.seq === "number").map((r) => Number(r.seq))
  await rootOf()
  const { context_omitted: _o, oldest_shown_seq: _s, root: _r, seq_resolved: _q, shown_dropped: _d, spend: _p, ...said } = body as Record<string, unknown>
  const usedConceptIds = Array.isArray(said.uses) ? said.uses.filter((x): x is string => typeof x === "string" && x.startsWith("concept_")) : []
  const row = {
    ...said, shape: p.shape, input_refs: usedConceptIds.length > 0 ? [...new Set([...cited, ...usedConceptIds])] : cited, context_omitted: omitted, ...seqResolvedOf(), ...shownDroppedOf(),
    ...(rootId ? { root: rootId } : {}), ...(shownSeqs.length > 0 ? { oldest_shown_seq: Math.min(...shownSeqs) } : {}),
    selection_ref: p.selection_ref, call_id: p.call_id, producer: String(typeof last.result.served_model === "string" && last.result.served_model !== "" ? last.result.served_model : last.result[last.field]), spend,
  }
  const w = await records(SHAPE.WRITE, { row, writer: VESSEL_ID, role: SHAPE.DESCRIBED })
  if (w.ok && p.shape === SHAPE.SCHEMA && onSchemaChanged !== undefined) await onSchemaChanged().catch(() => undefined)
  return w.ok ? Response.json(w.body) : fail(w.status, w.text, unservedOf(w.text))
}

export const produce = async (req: Request): Promise<Response> => {
  const who = await authenticate(req)
  if (!who.ok) return fail(who.transient === true ? 503 : 401, "")
  if (!who.self) return fail(403, "")
  try { return await make(((await req.json()) as { impulse: { pointer: Ask } }).impulse.pointer) }
  catch (e) { return Response.json({ failure: { status: 500, body: String(e) } }, { status: 500 }) }
}
