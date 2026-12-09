// SPDX-License-Identifier: MIT
import { PORT, ROUTE, SHAPE, VESSEL_ID } from "./config"
import { beat, register } from "./heartbeat"
import { fail, produce, records, setOnSchemaChanged } from "./produce"
import { onServeError } from "./serve-error"

const listOf = (v: unknown): unknown => Array.isArray(v) ? v : (v as { content?: unknown } | null)?.content
const targetsOf = (rows: unknown[]): string[] => {
  const active = (rows as Array<{ target: string; role?: unknown; retired?: unknown }>).filter((r) => r.retired !== true)
  const base = active.map((r) => String(r.target)).filter((t) => t !== "activity_template")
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
