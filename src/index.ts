// SPDX-License-Identifier: MIT
import { PORT, ROUTE, SHAPE, VESSEL_ID } from "./config"
import { beat, register } from "./heartbeat"
import { fail, produce, records } from "./produce"
import { onServeError } from "./serve-error"

const listOf = (v: unknown): unknown => Array.isArray(v) ? v : (v as { content?: unknown } | null)?.content
const targetsOf = (rows: unknown[]): string[] => [...new Set((rows as Array<{ target: string }>).map((r) => String(r.target)))]
const schemas = await records(SHAPE.READ, { shape: SHAPE.SCHEMA })
if (!schemas.ok) { console.error(`shape_schema read answered ${schemas.status}: ${schemas.text}`); process.exit(1) }
const rows = listOf(schemas.body)
if (!Array.isArray(rows)) { console.error(`shape_schema read answered ${schemas.status} with no list of rows: ${JSON.stringify(schemas.body).slice(0, 200)}`); process.exit(1) }
const targets = targetsOf(rows)
Bun.serve({ port: PORT, idleTimeout: 0, routes: { [ROUTE.SERVE]: { POST: produce }, [ROUTE.HEALTH]: { GET: () => Response.json({ vessel: VESSEL_ID }) } }, fetch: () => fail(404, ""), error: onServeError })
await register(targets)
await beat(targets, async () => { const r = await records(SHAPE.READ, { shape: SHAPE.SCHEMA }); const list = r.ok ? listOf(r.body) : null; return Array.isArray(list) ? targetsOf(list) : null })
