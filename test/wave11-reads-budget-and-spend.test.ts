// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

const NODE_KEY = "node-key-wave11-ds-test"
type Row = Record<string, any>

let schemas: Row[] = []
let channels: Row[] = []
let storeRows: Row[] = []
let recordReadQueries: Row[] = []
let lastPrompt: Record<string, any> | null = null
let llmUsage: Record<string, unknown> = { input_tokens: 1234, cost_usd: 0.0042 }
let posteriorHandler: (cells: string[]) => Response = (cells) => Response.json({ posts: cells.map(() => ({ alpha: 1, beta: 1 })) })

let discovery: Fake
let identity: Fake
let port: number
let vessel: ReturnType<typeof run>

const resolve = (p: Row): Response => {
  if (p.type === "record_read" && p.shape === "shape_schema") {
    const target = p.where?.target
    return Response.json(target ? schemas.filter((s) => s.target === target) : schemas)
  }
  if (p.type === "record_read" && p.shape === "shape_description") return Response.json([])
  if (p.type === "record_read" && p.shape === "requires") return Response.json([])
  if (p.type === "record_read" && p.shape === "channel") {
    return Response.json(channels.filter((c) => (p.ids as string[]).includes(c.id)))
  }
  if (p.type === "record_read") {
    recordReadQueries.push(p)
    if (Array.isArray(p.ids)) return Response.json(storeRows.filter((r) => (p.ids as string[]).includes(r.id)))
    let out = storeRows
    if (p.shape) out = out.filter((r) => r.shape === p.shape)
    if (p.where && typeof p.where === "object") {
      out = out.filter((r) => Object.entries(p.where as Row).every(([k, v]) => r[k] === v))
    }
    return Response.json(out)
  }
  if (p.type === "posterior") {
    const cells = Array.isArray(p.cells) ? p.cells.map(String) : []
    return posteriorHandler(cells)
  }
  if (p.type === "llm_completion") {
    lastPrompt = JSON.parse(String(p.prompt ?? "{}"))
    return Response.json({ content: JSON.stringify({ text: "ok" }), model: "google/gemini-3.8-flash", usage: llmUsage })
  }
  if (p.type === "record_write") {
    return Response.json({ ...p.row, id: "row-written", writer: p.writer, role: p.role })
  }
  return Response.json({ error: "Not found" }, { status: 404 })
}

const callProduce = async (more: Row = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
    body: JSON.stringify({
      impulse: {
        pointer: {
          type: "answer",
          shape: "answer",
          via_ref: "ch1",
          input_refs: [],
          selection_ref: "sel-1",
          call_id: "call-1",
          ...more,
        },
      },
    }),
  })
  return { status: r.status, body: (await r.json()) as any }
}

beforeAll(async () => {
  schemas = [{
    shape: "shape_schema", id: "s-boot", target: "answer", description: "answer",
    inputs: ["gap"],
    schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  }]
  discovery = fake((path, body) => {
    if (path === "/resolve") return resolve(body.pointer)
    return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
  })
  identity = fake(() => Response.json({ success: false }, { status: 401 }))
  port = freePort()
  vessel = run("src/index.ts", {
    DESCRIBED_VESSEL_ID: "described-wave11-test",
    DESCRIBED_PORT: String(port),
    DISCOVERY_URL: discovery.url,
    DESCRIBED_ENDPOINT: `http://127.0.0.1:${port}`,
    IDENTITY_VESSEL_URL: identity.url,
    METABOB_API_KEY: NODE_KEY,
  })
  await healthy(port)
  await until(() => discovery.seen.some((s) => s.path === "/register"), "/register")
})

afterAll(() => {
  vessel?.kill()
  discovery?.stop()
  identity?.stop()
})

beforeEach(() => {
  channels = [{
    shape: "channel", id: "ch1",
    calls: [{ pointer: { type: "llm_completion", model: "google/gemini-3.8-flash" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
  }]
  storeRows = []
  recordReadQueries = []
  lastPrompt = null
  llmUsage = { input_tokens: 1234, cost_usd: 0.0042 }
  posteriorHandler = (cells) => Response.json({ posts: cells.map(() => ({ alpha: 1, beta: 1 })) })
})

describe("Wave 11C: x-inputs scoping, reads_budget, spend cost_usd, and byte-efficiency tie-break", () => {
  test("[MUST-FAIL] nested x-inputs field binding scopes record_read to input gap_id", async () => {
    const g1: Row = { shape: "gap", id: "g-row-1", seq: 1, gap_id: "gap-alpha", summary: "first" }
    const gOther: Row = { shape: "gap", id: "g-row-2", seq: 2, gap_id: "gap-beta", summary: "second" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 3, root: "g-row-1" }
    storeRows = [g1, gOther, sel]
    schemas = [{
      shape: "shape_schema", id: "s-xinputs", target: "answer", description: "answer",
      inputs: ["gap"],
      reads: [{ type: "record_read", shape: "gap", latest_by: "gap_id", where: { gap_id: { "x-inputs": "gap_id" } } }],
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    const res = await callProduce({ input_refs: ["g-row-1", "sel-1"] })
    expect(res.status).toBe(200)
    const scopedRead = recordReadQueries.find((q) => q.shape === "gap")
    expect(scopedRead?.where).toEqual({ gap_id: "gap-alpha" })
    const readsShown = (lastPrompt!.reads as Row[][])[0]
    expect(readsShown.map((r) => r.gap_id)).toEqual(["gap-alpha"])
  })

  test("[MUST-FAIL] reads_budget caps oversized record_read payloads newest-first (65536 default & schema override)", async () => {
    const root: Row = { shape: "gap", id: "g1", seq: 1, gap_id: "gap-1" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 2, root: "g1" }
    const big = (n: number, sz: number): Row => ({ shape: "attempt", id: `big-${n}`, seq: 10 + n, gap_id: `gap-${n}`, pad: "p".repeat(sz) })
    storeRows = [root, sel, ...[1, 2, 3, 4].map((n) => big(n, 20000))]
    schemas = [{
      shape: "shape_schema", id: "s-default-budget", target: "answer", description: "answer",
      inputs: ["gap"],
      reads: [{ type: "record_read", shape: "attempt" }],
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    const rDefault = await callProduce({ input_refs: ["g1", "sel-1"] })
    expect(rDefault.status).toBe(200)
    const defaultAnswer = (lastPrompt!.reads as Row[][])[0]
    expect(JSON.stringify(defaultAnswer).length).toBeLessThanOrEqual(65_536)
    expect(defaultAnswer.map((r) => r.id)).toEqual(["big-2", "big-3", "big-4"])

    schemas = [{
      ...schemas[0], id: "s-tight-budget", reads_budget: 25_000,
    }]
    const rTight = await callProduce({ input_refs: ["g1", "sel-1"] })
    expect(rTight.status).toBe(200)
    const tightAnswer = (lastPrompt!.reads as Row[][])[0]
    expect(tightAnswer.map((r) => r.id)).toEqual(["big-4"])

    // Seq-less arrays under budget must preserve original order unchanged (no reverse).
    storeRows = [root, sel]
    const seqless: Row[] = [{ shape: "attempt", id: "r1" }, { shape: "attempt", id: "r2" }, { shape: "attempt", id: "r3" }]
    storeRows.push(...seqless)
    schemas = [{
      shape: "shape_schema", id: "s-seqless", target: "answer", description: "answer",
      inputs: ["gap"], reads: [{ type: "record_read", shape: "attempt" }],
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    const rSeqless = await callProduce({ input_refs: ["g1", "sel-1"] })
    expect(rSeqless.status).toBe(200)
    expect(((lastPrompt!.reads as Row[][])[0]).map((r) => r.id)).toEqual(["r1", "r2", "r3"])

    // Many small rows filling a tight reads_budget must include JSON framing ('[]' and ',') so serialized length never exceeds reads_budget.
    const small = (n: number): Row => ({ shape: "attempt", id: `sm-${n}`, seq: 100 + n, v: "x".repeat(20) })
    storeRows = [root, sel, ...Array.from({ length: 15 }, (_, i) => small(i + 1))]
    schemas = [{
      ...schemas[0], id: "s-framing", reads_budget: 200,
    }]
    const rFraming = await callProduce({ input_refs: ["g1", "sel-1"] })
    expect(rFraming.status).toBe(200)
    const framed = (lastPrompt!.reads as Row[][])[0]
    expect(JSON.stringify(framed).length).toBeLessThanOrEqual(200)
    expect(framed.length).toBeGreaterThan(0)
  })

  test("[MUST-FAIL] produce stamps input_tokens and cost_usd onto spend while unspent() strips spend from prompts", async () => {
    const root: Row = { shape: "gap", id: "g1", seq: 1, gap_id: "gap-1", spend: { model: "secret", cost_usd: 99 } }
    const ctxRow: Row = { shape: "hop", id: "h1", seq: 2, spend: { model: "secret", cost_usd: 42 }, ok: true }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 3, root: "g1" }
    storeRows = [root, ctxRow, sel]
    llmUsage = { input_tokens: 4321, cost_usd: 0.0123 }
    schemas = [{
      shape: "shape_schema", id: "s-spend", target: "answer", description: "answer",
      inputs: ["gap"], context: ["hop"],
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    const res = await callProduce({ input_refs: ["g1", "h1", "sel-1"] })
    expect(res.status).toBe(200)
    expect(res.body.spend.input_tokens).toBe(4321)
    expect(res.body.spend.cost_usd).toBe(0.0123)
    for (const shownRow of lastPrompt!.inputs as Row[]) {
      expect("spend" in shownRow).toBe(false)
    }
  })

  test("[MUST-FAIL] rank_context tie-breaks equal clean posteriors in favor of compact rows over bloated newer rows", async () => {
    const root: Row = { shape: "gap", id: "g1", seq: 1, gap_id: "gap-1" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 2, root: "g1" }
    const smallOld: Row = { shape: "compact_hint", id: "c1", seq: 5, text: "small" }
    const hugeNew: Row = { shape: "bloated_hop", id: "b1", seq: 20, pad: "z".repeat(4400) }
    storeRows = [root, sel, smallOld, hugeNew]
    schemas = [{
      shape: "shape_schema", id: "s-tie", target: "answer", description: "answer",
      inputs: ["gap"], context: ["compact_hint", "bloated_hop"],
      rank_context: true, context_budget: 4500,
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    const res = await callProduce({ input_refs: storeRows.map((r) => r.id) })
    expect(res.status).toBe(200)
    const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    expect(shownIds).toContain("c1")
    expect(shownIds).not.toContain("b1")

    // Transitivity & permutation invariance across 3 distinct shapes with equal posteriors (rank_context active, log2 size buckets).
    const mk = (shape: string, id: string, seq: number, bytesPad: number): Row => ({ shape, id, seq, p: "q".repeat(bytesPad) })
    const a = mk("hint_a", "a", 1, 1850) // ~1900 B -> bucket 10 (< 2048)
    const b = mk("hint_b", "b", 2, 3150) // ~3200 B -> bucket 11 (< 4096)
    const c = mk("hint_c", "c", 3, 4150) // ~4200 B -> bucket 12 (>= 4096)
    schemas = [{
      shape: "shape_schema", id: "s-trans", target: "answer", description: "answer",
      inputs: ["gap"], context: ["hint_a", "hint_b", "hint_c"], rank_context: true, context_budget: 4096,
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    storeRows = [root, sel, a, b, c]
    await callProduce({ input_refs: [root.id, sel.id, a.id, b.id, c.id] })
    const order1 = (lastPrompt!.inputs as Row[]).filter((r) => String(r.shape).startsWith("hint_")).map((r) => r.id)
    storeRows = [root, sel, c, b, a]
    await callProduce({ input_refs: [root.id, sel.id, c.id, b.id, a.id] })
    const order2 = (lastPrompt!.inputs as Row[]).filter((r) => String(r.shape).startsWith("hint_")).map((r) => r.id)
    expect(order1).toEqual(["a"])
    expect(order2).toEqual(order1)
  })
})
