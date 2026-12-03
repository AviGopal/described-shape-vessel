// SPDX-License-Identifier: MIT
import { authenticate } from "./auth"
import { check, dropUnshown, matches, nonConstitutionalTargetIn, seqsToIds, shapeIn, shownIn, unseenIn, type SeqResolved, type ShownDropped } from "./check"
import { DISCOVERY_URL, KEY, ROUTE, SHAPE, VESSEL_ID } from "./config"

type Row = { id: string; [k: string]: unknown }
type ChannelCall = { pointer: Record<string, unknown>; input_field: string; output_field: string; producer_field: string }
type Ask = { shape: string; via_ref: string; input_refs: string[]; selection_ref: string; call_id: string; variant?: string }
type Entry = { whole?: unknown; latest_by?: unknown; covers?: { shape?: unknown; on?: unknown }; keep?: unknown; join?: { on?: unknown; take?: unknown } }
type Ending = { stop_reason?: string; output_tokens?: number }

const INPUT_ROW_MAX = 96 * 1024, CONTEXT_ROW_MAX = 8 * 1024, CONTEXT_BUDGET = 192 * 1024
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
  const model = field !== "" ? r[field] : undefined, from = r.fallback_from, u = r.usage as { input_tokens?: unknown; cost_usd?: unknown } | undefined
  const num = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0
  return { ...endingOf(r), ...(typeof model === "string" && model !== "" ? { model } : {}), ...(typeof from === "string" && from !== "" ? { fallback_from: from } : {}),
    prompt_bytes: promptBytes, ...(num(u?.input_tokens) ? { input_tokens: u!.input_tokens as number } : {}), ...(num(u?.cost_usd) ? { cost_usd: u!.cost_usd as number } : {}) }
}
const unspent = <T>(v: T): T => Array.isArray(v) ? v.map(unspent) as T : typeof v !== "object" || v === null ? v
  : Object.fromEntries(Object.entries(v).filter(([k, x]) => k !== "spend" || typeof x !== "object" || x === null).map(([k, x]) => [k, unspent(x)])) as T
const journalRefused = (shape: string, why: string, end: Ending, promptBytes: number): void =>
  console.error(`[described] produce ${shape} refused 422 (${why}): stop_reason ${end.stop_reason ?? "unknown"}, output_tokens ${end.output_tokens ?? "unknown"}, prompt ${promptBytes} bytes`)
const FENCE = /```[^\n`]*\n?([\s\S]*?)```/g
const unfenced = (t: string): string => { const b = [...t.matchAll(FENCE)]; return b.length === 1 ? b[0][1] : t }
const resolve = async (pointer: object) => {
  const r = await fetch(new URL(ROUTE.RESOLVE, DISCOVERY_URL).href, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `${ROUTE.AUTH} ${KEY}` }, body: JSON.stringify({ pointer }), timeout: false })
  return r.ok ? { ok: true, status: r.status, body: (await r.json()) as unknown, text: "" } : { ok: false, status: r.status, body: null, text: await r.text() }
}
export const records = async (shape: string, pointer: object) => resolve({ ...pointer, type: shape })

const make = async (p: Ask): Promise<Response> => {
  const sch = await records(SHAPE.READ, { shape: SHAPE.SCHEMA, where: { target: p.shape } })
  if (!sch.ok) return fail(sch.status, sch.text, unservedOf(sch.text))
  const want = String(p.variant ?? ""), [schema] = (sch.body as Row[]).filter((r) => String(r.variant ?? "") === want).reverse()
  if (schema === undefined) return fail(422, `no shape_schema for ${p.shape}${want ? ` variant ${want}` : ""}`)
  const chs = await records(SHAPE.READ, { shape: SHAPE.CHANNEL, ids: [p.via_ref] })
  if (!chs.ok) return fail(chs.status, chs.text, unservedOf(chs.text))
  const [channel] = chs.body as Row[]
  if (channel === undefined || !Array.isArray(channel.calls)) return fail(422, `via_ref ${JSON.stringify(p.via_ref ?? null)} names no channel row`)
  const budget = validBudget(schema.context_budget) ?? validBudget(channel.context_budget) ?? CONTEXT_BUDGET
  const ins = await records(SHAPE.READ, { ids: p.input_refs })
  if (!ins.ok) return fail(ins.status, ins.text, unservedOf(ins.text))
  if (!Array.isArray(schema.inputs)) return fail(422, SHAPE.SCHEMA)

  const all = ins.body as Row[], wanted = [schema.inputs, schema.context ?? []].flat()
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
  const elsewhere = (r: Row): boolean => r.root !== undefined && rootId !== undefined && rootId !== "" && r.root !== rootId && !sameGap(String(r.root))
  const ownSelection = (sel: Row): boolean => typeof sel.root === "string" && sel.root !== "" && rootId !== undefined && rootId !== "" && !elsewhere(sel)

  let used = all.flatMap((r) => {
    const e = wanted.find((x) => matches(r, x)) as Entry | undefined
    if (e === undefined) return []
    const on = String(e.join?.on ?? ""), take = [e.join?.take ?? []].flat().map(String).filter((k) => r[k] === undefined)
    const from = on && take.length > 0 ? all.find((x) => x !== r && x.shape === r.shape && x[on] !== undefined && x[on] === r[on]) : undefined
    return [from === undefined ? r : { ...r, ...Object.fromEntries(take.filter((k) => from[k] !== undefined).map((k) => [k, from[k]])) }]
  })
  const inputs = new Set((schema.inputs as unknown[]).map((e) => typeof e === "object" && e !== null ? String((e as { shape?: unknown }).shape) : String(e)))
  if (used.some((r) => r.root !== undefined || r.gap_id !== undefined)) await rootOf()
  const isInput = (r: Row): boolean => inputs.has(String(r.shape)) && !elsewhere(r)
  const entryOf = (r: Row): Entry | undefined => wanted.find((x) => matches(r, x)) as Entry | undefined
  const left = new Set<string>(), newest = new Map<string, Row>()
  for (const r of [...used].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))) {
    const by = entryOf(r)?.latest_by
    if (typeof by !== "string") continue
    const k = `${wanted.findIndex((x) => matches(r, x))}|${inputs.has(String(r.shape)) && elsewhere(r) ? "elsewhere|" : ""}${JSON.stringify(r[by])}`
    if (newest.has(k)) left.add(newest.get(k)!.id)
    newest.set(k, r)
  }
  for (const w of used.filter((r) => !left.has(r.id) && entryOf(r)?.whole === true)) {
    const c = entryOf(w)?.covers
    if (typeof c?.shape === "string" && typeof c.on === "string" && w[c.on] !== undefined) for (const r of used) if (r !== w && r.shape === c.shape && r[c.on] === w[c.on]) left.add(r.id)
  }
  used = used.filter((r) => !left.has(r.id))
  const isWhole = (r: Row): boolean => !isInput(r) && entryOf(r)?.whole === true
  const shownAs = (r: Row): Row => isInput(r) ? unspent(r) : clip(unspent(r), isWhole(r) ? INPUT_ROW_MAX : CONTEXT_ROW_MAX)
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
        out.push([k, vals.length === 1 ? vals[0] : vals]); continue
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
  const looked: unknown[] = [], answered: Array<{ type: string; answer: unknown }> = [], ownerShown: unknown[] = []
  for (const marked of [schema.reads ?? []].flat() as object[]) {
    const { shown: mark, optional, ...pointer } = marked as Record<string, unknown>, ptr = await bound(pointer)
    if ("unbound" in ptr) { if (optional === true) continue; return fail(502, String(ptr.unbound)) }
    const r = await resolve(ptr)
    if (!r.ok) { if (optional === true) continue; return fail(r.status, r.text, unservedOf(r.text)) }
    const pType = String((pointer as { type?: unknown }).type ?? ""), body = boundReadRows(unspent(r.body), pType)
    looked.push(body); if (mark === true) ownerShown.push(body); answered.push({ type: pType, answer: body })
  }
  const tooBig = used.filter((r) => isInput(r) && JSON.stringify(unspent(r)).length > INPUT_ROW_MAX)
  if (tooBig.length > 0) return fail(422, `input rows too big to show whole: ${tooBig.map((r) => `${String(r.shape)} ${r.id} (${JSON.stringify(unspent(r)).length} bytes)`).join(", ")}`)

  const order = new Map(used.map((r, i) => [r.id, typeof r.seq === "number" ? r.seq : i]))
  const newestFirst = (rs: Row[]): Row[] => [...rs].sort((a, b) => (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0))
  const share = typeof schema.keep_share === "number" && schema.keep_share > 0 && schema.keep_share <= 1 ? schema.keep_share : 0
  if (share > 0 || schema.rank_context === true) await rootOf()
  const byIdAll = new Map(all.map((r) => [String(r.id), r]))
  const ofRoot = (r: Row): boolean => { const s = byIdAll.get(String(r.selection_ref)); return (rootId !== "" && r.root === rootId) || (s !== undefined && ownSelection(s)) }
  const kept = share > 0 ? used.filter((r) => !isInput(r) && entryOf(r)?.keep === true && (ofRoot(r) || (r.role === SHAPE.OWNER && r.root == null && r.selection_ref == null))) : []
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
  const listed = (r: Row): number => wanted.findIndex((x) => matches(r, x))
  fill(kept, budget * share, (rs) => newestFirst(rs).sort((a, b) => listed(a) - listed(b)))
  fill(required, spent + budget * share)
  const naming = newestFirst(used.filter((r) => !isInput(r) && Array.isArray(r.against_refs) && r.against_refs.length > 0)).slice(0, 5)
  fill(naming, budget)
  const named = new Set(naming.filter((r) => fitted.has(r.id)).flatMap((r) => (r.against_refs as unknown[]).map(String)))
  fill(used.filter((r) => named.has(r.id) && !isInput(r)), budget)
  const namedNotShown = [...named].filter((id) => used.some((r) => r.id === id) && !fitted.has(id)).slice(0, 20)

  if (schema.rank_context === true) {
    const remaining = used.filter((x) => !isInput(x) && !fitted.has(x.id)), shapes = [...new Set(remaining.map((r) => String(r.shape)))], score = new Map<string, number>()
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
    const sizeBucket = score.size > 0 ? new Map(remaining.map((r) => [r.id, Math.floor(Math.log2(Math.max(256, JSON.stringify(shownAs(r)).length)))])) : undefined
    fill(remaining, budget, (rs) => [...rs].sort((a, b) => {
      const oa = ofRoot(a) ? 1 : 0, ob = ofRoot(b) ? 1 : 0, sa = score.get(String(a.shape)) ?? 0.5, sb = score.get(String(b.shape)) ?? 0.5
      if (oa !== ob) return ob - oa; if (Math.abs(sb - sa) > 1e-9) return sb - sa
      if (sizeBucket !== undefined) { const d = (sizeBucket.get(a.id) ?? 0) - (sizeBucket.get(b.id) ?? 0); if (d !== 0) return d }
      return (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0)
    }))
  } else fill(used.filter((x) => !isInput(x)), budget)

  const seen = used.filter((r) => isInput(r) || fitted.has(r.id)), omitted = used.length - seen.length
  const notShownWhole = used.filter((r) => !isInput(r) && !fitted.has(r.id) && isWhole(r)).slice(0, 20).map((r) => {
    const by = entryOf(r)?.latest_by
    return { shape: r.shape, id: r.id, bytes: JSON.stringify(unspent(r)).length, ...(typeof by === "string" && r[by] !== undefined ? { [by]: r[by] } : {}) }
  })
  const read = looked.flatMap((a) => Array.isArray(a) ? a.filter((x): x is Row => typeof x?.id === "string" && typeof x?.shape === "string" && ([x.input_refs].flat().some((id) => inputIds.includes(String(id))) || ownerShown.includes(a))) : [])
  const cited = [...new Set([...seen, ...read].map((r) => r.id))], shown = seen.map(shownAs)
  let text = JSON.stringify({
    description: schema.description, schema: schema.schema, inputs: shown, reads: looked,
    ...(omitted > 0 ? { omitted: `${omitted} older context rows are not shown` } : {}),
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
  body = seqsToIds(schema.schema, body, new Map([...idsOfSeq].filter(([, ids]) => ids.size === 1).map(([seq, ids]) => [seq, [...ids][0]])), resolved) as Record<string, unknown>

  const shownIds = new Set(cited), unshown = unseenIn(schema.schema, body, shownIds, "", true)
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
  const checked = check(schema.schema as object, body)
  if (!checked.ok) return refused(checked.errors)
  const extraReserved = new Set<string>()
  for (const r of [...all, ...read]) if (r.shape === SHAPE.SCHEMA && r.role === "owner" && typeof r.target === "string") extraReserved.add(r.target)
  for (const a of answered) {
    const ans = a.answer as { shape_answers?: unknown; content?: { shape_answers?: unknown } } | undefined
    const sa = (ans?.shape_answers ?? ans?.content?.shape_answers) as Record<string, unknown> | undefined
    if (sa && typeof sa === "object") for (const v of Object.values(sa)) if (typeof v === "string") extraReserved.add(v)
  }
  for (const errs of [shapeIn(schema.schema, body, answered), nonConstitutionalTargetIn(schema.schema, body, extraReserved)]) if (errs.length > 0) return refused(errs.join("; ").slice(0, 1000))
  const unseen = shownIn(schema.schema, body, shownIds)
  if (unseen.length > 0) {
    const returned = looked.flatMap((a) => Array.isArray(a) ? a.filter((x): x is Row => typeof x?.id === "string") : [])
    return refused(unseen.join("; ").slice(0, 1000), contextGapOf(unseenIn(schema.schema, body, shownIds).map((u) => u.value), [...shown, ...returned], [...all, ...returned]))
  }
  const shownSeqs = used.filter((r) => fitted.has(r.id) && typeof r.seq === "number").map((r) => Number(r.seq))
  await rootOf()
  const { context_omitted: _o, oldest_shown_seq: _s, root: _r, seq_resolved: _q, shown_dropped: _d, spend: _p, ...said } = body as Record<string, unknown>
  const row = {
    ...said, shape: p.shape, input_refs: cited, context_omitted: omitted, ...seqResolvedOf(), ...shownDroppedOf(),
    ...(rootId ? { root: rootId } : {}), ...(shownSeqs.length > 0 ? { oldest_shown_seq: Math.min(...shownSeqs) } : {}),
    selection_ref: p.selection_ref, call_id: p.call_id, producer: String(last.result[last.field]), spend,
  }
  const w = await records(SHAPE.WRITE, { row, writer: VESSEL_ID, role: SHAPE.DESCRIBED })
  return w.ok ? Response.json(w.body) : fail(w.status, w.text, unservedOf(w.text))
}

export const produce = async (req: Request): Promise<Response> => {
  const who = await authenticate(req)
  if (!who.ok) return fail(who.transient === true ? 503 : 401, "")
  if (!who.self) return fail(403, "")
  try { return await make(((await req.json()) as { impulse: { pointer: Ask } }).impulse.pointer) }
  catch (e) { return Response.json({ failure: { status: 500, body: String(e) } }, { status: 500 }) }
}
