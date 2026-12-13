// SPDX-License-Identifier: MIT
import { RESERVED_SERVICE_CALLS, isValidOpenSchema } from "./check"
import { PORT, ROUTE, SHAPE, VESSEL_ID } from "./config"
import { beat, register } from "./heartbeat"
import { fail, produce, records, setOnSchemaChanged } from "./produce"
import { onServeError } from "./serve-error"

const listOf = (v: unknown): unknown => Array.isArray(v) ? v : (v as { content?: unknown } | null)?.content
const targetsOf = (rows: unknown[]): string[] => {
  const latest = new Map<string, Record<string, unknown>>()
  const sorted = [...rows]
    .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x))
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
  for (const r of sorted) {
    const tgt = typeof r.target === "string" ? r.target.trim() : ""
    if (tgt === "") continue
    latest.set(`${tgt}|${String(r.variant ?? "")}`, r)
  }
  const active = [...latest.values()].filter((r) => {
    const tgt = typeof r.target === "string" ? r.target.trim() : ""
    if (r.retired === true || r.role === "walk" || tgt === "" || RESERVED_SERVICE_CALLS.has(tgt)) return false
    return r.role !== SHAPE.DESCRIBED || isValidOpenSchema(r)
  })
  const base = active.map((r) => String(r.target).trim())
  const hasDescribed = active.some((r) => r.role === SHAPE.DESCRIBED)
  return [...new Set([...base, ...(hasDescribed ? [SHAPE.INTERPOLATE] : [])])]
}
const readTargets = async (): Promise<string[] | null> => { const r = await records(SHAPE.READ, { shape: SHAPE.SCHEMA }); const list = r.ok ? listOf(r.body) : null; return Array.isArray(list) ? targetsOf(list) : null }
const schemas = await records(SHAPE.READ, { shape: SHAPE.SCHEMA })
if (!schemas.ok) { console.error(`shape_schema read answered ${schemas.status}: ${schemas.text}`); process.exit(1) }
const rows = listOf(schemas.body)
if (!Array.isArray(rows)) { console.error(`shape_schema read answered ${schemas.status} with no list of rows: ${JSON.stringify(schemas.body).slice(0, 200)}`); process.exit(1) }
const targets = targetsOf(rows)
setOnSchemaChanged(async () => { const now = await readTargets(); if (now !== null) await register(now) })
Bun.serve({ port: PORT, idleTimeout: 0, routes: { [ROUTE.SERVE]: { POST: produce }, [ROUTE.HEALTH]: { GET: () => Response.json({ vessel: VESSEL_ID }) } }, fetch: () => fail(404, ""), error: onServeError })
await register(targets)
await beat(targets, readTargets)
