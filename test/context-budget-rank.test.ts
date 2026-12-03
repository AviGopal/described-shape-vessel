// SPDX-License-Identifier: MIT
// Wave 3 tests for configurable context_budget, Pass-4 posterior context ranking, and x-shape-in `also`.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { shapeIn } from "../src/check"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

const NODE_KEY = "node-key-wave3-test"

type Row = Record<string, any>

let schemas: Row[] = []
let channels: Row[] = []
let storeRows: Row[] = []
let requiresRows: Row[] = []
let posteriorHandler: (cells: string[]) => Response = () => Response.json({ posts: [] })
let posteriorCalls: Array<{ cells: string[] }> = []
let lastPrompt: Record<string, any> | null = null
let llmContent = JSON.stringify({ text: "ok" })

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
  if (p.type === "record_read" && p.shape === "requires") return Response.json(requiresRows)
  if (p.type === "record_read" && p.shape === "channel") {
    return Response.json(channels.filter((c) => (p.ids as string[]).includes(c.id)))
  }
  if (p.type === "record_read") {
    return Response.json(storeRows.filter((r) => (p.ids as string[]).includes(r.id)))
  }
  if (p.type === "posterior") {
    const cells = Array.isArray(p.cells) ? p.cells.map(String) : []
    posteriorCalls.push({ cells })
    return posteriorHandler(cells)
  }
  if (p.type === "shapeDescriptions") {
    return Response.json({ content: { shape_descriptions: { fs_read: "reads a file", git_diff: "diffs a repo" } } })
  }
  if (p.type === "llm_completion") {
    lastPrompt = JSON.parse(String(p.prompt ?? "{}"))
    return Response.json({ content: llmContent, model: "model-served" })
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
    inputs: ["world_changed"], context: ["hop"],
    schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  }]
  discovery = fake((path, body) => {
    if (path === "/resolve") return resolve(body.pointer)
    return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
  })
  identity = fake(() => Response.json({ success: false }, { status: 401 }))
  port = freePort()
  vessel = run("src/index.ts", {
    DESCRIBED_VESSEL_ID: "described-wave3-test",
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
  schemas = [{
    shape: "shape_schema", id: "s1", target: "answer", description: "answer",
    inputs: ["world_changed"], context: ["hop"],
    schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  }]
  channels = [{
    shape: "channel", id: "ch1",
    calls: [{ pointer: { type: "llm_completion", model: "model-asked" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
  }]
  storeRows = []
  requiresRows = []
  posteriorCalls = []
  posteriorHandler = () => Response.json({ posts: [] })
  lastPrompt = null
  llmContent = JSON.stringify({ text: "ok" })
})

describe("configurable context_budget", () => {
  test("[MUST-FAIL] schema.context_budget and channel.context_budget override default 192 KiB cap, with schema taking precedence over channel", async () => {
    const pad = "a".repeat(2500)
    const root: Row = { shape: "world_changed", id: "w1", seq: 1, what: "q" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 100, root: "w1" }
    const hops: Row[] = [1, 2, 3, 4].map((i) => ({ shape: "hop", id: `h${i}`, seq: 10 + i, pad }))
    storeRows = [root, sel, ...hops]
    const inputRefs = [root.id, sel.id, ...hops.map((h) => h.id)]

    // 1) channel.context_budget = 6000 fits 2 hops (~5200 bytes) and omits 2.
    channels = [{ ...channels[0], context_budget: 6000 }]
    const rChan = await callProduce({ input_refs: inputRefs })
    expect(rChan.status).toBe(200)
    const chanShownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    expect(chanShownIds).toEqual(["w1", "h3", "h4"])
    expect(rChan.body.context_omitted).toBe(2)

    // 2) schema.context_budget = 9000 overrides channel.context_budget = 6000, fitting 3 hops (~7800 bytes) and omitting 1.
    schemas = [{ ...schemas[0], context_budget: 9000 }]
    const rSchema = await callProduce({ input_refs: inputRefs })
    expect(rSchema.status).toBe(200)
    const schemaShownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    expect(schemaShownIds).toEqual(["w1", "h2", "h3", "h4"])
    expect(rSchema.body.context_omitted).toBe(1)

    // 3) Out-of-range schema.context_budget (< 4096) is ignored and falls back to channel.context_budget (6000).
    schemas = [{ ...schemas[0], context_budget: 1000 }]
    const rInvalid = await callProduce({ input_refs: inputRefs })
    expect(rInvalid.status).toBe(200)
    expect((lastPrompt!.inputs as Row[]).map((r) => r.id)).toEqual(["w1", "h3", "h4"])
    expect(rInvalid.body.context_omitted).toBe(2)
  })
})

describe("Pass-4 posterior context ranking", () => {
  test("[MUST-FAIL] rank_context: true places higher-posterior context|<target>|<shape> rows before newer low-posterior shapes under a tight context_budget while fitting Passes 1-3 first", async () => {
    const root: Row = { shape: "world_changed", id: "w1", seq: 1, what: "q" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 100, root: "w1" }

    // Pass 1 (kept): small row
    const keptRow: Row = { shape: "kept_note", id: "k1", seq: 2, root: "w1", body: "k".repeat(400) }
    // Pass 2 (required): small row citing root
    const reqRow: Row = { shape: "req_fact", id: "rq1", seq: 3, input_refs: ["w1"], body: "r".repeat(400) }
    // Pass 3 (naming + named): refusal naming a target row
    const namedRow: Row = { shape: "named_item", id: "nm1", seq: 4, body: "n".repeat(400) }
    const skipRow: Row = { shape: "skip_row", id: "sk1", seq: 5, against_refs: ["nm1"], body: "s".repeat(400) }

    // Pass 4 (remaining): older high-posterior shape vs newer low-posterior shape (each ~2100 bytes).
    // Budget 4500 fits Passes 1-3 (~2000 bytes) + ONLY ONE of the two ~2100-byte Pass-4 rows!
    const highPostOld: Row = { shape: "useful_hint", id: "u1", seq: 6, pad: "u".repeat(2000) }
    const lowPostNew: Row = { shape: "noisy_hop", id: "n1", seq: 20, pad: "x".repeat(2000) }

    requiresRows = [{ shape: "requires", id: "req-1", seq: 1, role: "owner", for: "edit", needs: "req_fact", where: {} }]
    schemas = [{
      shape: "shape_schema", id: "s-rank", target: "answer", description: "answer",
      inputs: ["world_changed"],
      context: [
        { shape: "kept_note", keep: true },
        "req_fact",
        "named_item",
        "skip_row",
        "useful_hint",
        "noisy_hop",
      ],
      keep_share: 0.25,
      context_budget: 4500,
      rank_context: true,
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    storeRows = [root, sel, keptRow, reqRow, namedRow, skipRow, highPostOld, lowPostNew]

    posteriorHandler = (cells) => Response.json({
      posts: cells.map((c) => {
        if (c === "context|answer|useful_hint") return { alpha: 9, beta: 1 } // mean 0.9
        if (c === "context|answer|noisy_hop") return { alpha: 1, beta: 9 } // mean 0.1
        return { alpha: 1, beta: 1 }
      }),
    })

    const res = await callProduce({ input_refs: storeRows.map((r) => r.id) })
    expect(res.status).toBe(200)
    expect(posteriorCalls).toHaveLength(1)
    expect(new Set(posteriorCalls[0].cells)).toEqual(new Set(["context|answer|useful_hint", "context|answer|noisy_hop"]))

    const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    // Passes 1-3 must all be present.
    expect(shownIds).toContain("k1")
    expect(shownIds).toContain("rq1")
    expect(shownIds).toContain("sk1")
    expect(shownIds).toContain("nm1")
    // Pass 4 must select older high-posterior useful_hint over newer low-posterior noisy_hop.
    expect(shownIds).toContain("u1")
    expect(shownIds).not.toContain("n1")
    expect(res.body.context_omitted).toBe(1)
  })

  test("[MUST-FAIL] fail-open on posterior 500/404/invalid payload degrades to newest-first; rank_context false/omitted never calls posterior", async () => {
    const root: Row = { shape: "world_changed", id: "w1", seq: 1, what: "q" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 100, root: "w1" }
    const older: Row = { shape: "useful_hint", id: "u1", seq: 6, pad: "u".repeat(2500) }
    const newer: Row = { shape: "noisy_hop", id: "n1", seq: 20, pad: "x".repeat(2500) }
    storeRows = [root, sel, older, newer]
    const inputRefs = storeRows.map((r) => r.id)

    // 1) rank_context omitted: posterior MUST NOT be called; newest-first picks n1.
    schemas = [{
      shape: "shape_schema", id: "s-norank", target: "answer", description: "answer",
      inputs: ["world_changed"],
      context: ["useful_hint", "noisy_hop"],
      context_budget: 4096,
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    const rOff = await callProduce({ input_refs: inputRefs })
    expect(rOff.status).toBe(200)
    expect(posteriorCalls).toHaveLength(0)
    expect((lastPrompt!.inputs as Row[]).map((r) => r.id)).toEqual(["w1", "n1"])

    // 2) rank_context: true + posterior returns 500 -> fail-open newest-first (picks n1, 200 ok).
    schemas = [{ ...schemas[0], rank_context: true }]
    posteriorHandler = () => Response.json({ error: "boom" }, { status: 500 })
    const r500 = await callProduce({ input_refs: inputRefs })
    expect(r500.status).toBe(200)
    expect(posteriorCalls).toHaveLength(1)
    expect((lastPrompt!.inputs as Row[]).map((r) => r.id)).toEqual(["w1", "n1"])

    // 3) rank_context: true + posterior returns 404 -> fail-open newest-first.
    posteriorCalls = []
    posteriorHandler = () => Response.json({ error: "not found" }, { status: 404 })
    const r404 = await callProduce({ input_refs: inputRefs })
    expect(r404.status).toBe(200)
    expect(posteriorCalls).toHaveLength(1)
    expect((lastPrompt!.inputs as Row[]).map((r) => r.id)).toEqual(["w1", "n1"])

    // 4) rank_context: true + posterior returns invalid payload (wrong length) -> fail-open newest-first.
    posteriorCalls = []
    posteriorHandler = () => Response.json({ posts: [{ alpha: 9, beta: 1 }] })
    const rBad = await callProduce({ input_refs: inputRefs })
    expect(rBad.status).toBe(200)
    expect(posteriorCalls).toHaveLength(1)
    expect((lastPrompt!.inputs as Row[]).map((r) => r.id)).toEqual(["w1", "n1"])
  })

  test("[MUST-FAIL] rank_context: true prioritizes episode-owned rows (ofRoot) before unowned shared rows even with lower global posterior", async () => {
    const root: Row = { shape: "world_changed", id: "w1", seq: 1, what: "q" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 100, root: "w1" }
    const sharedHighPost: Row = { shape: "useful_hint", id: "sh1", seq: 20, pad: "u".repeat(2500) }
    const ownLowPost: Row = { shape: "noisy_hop", id: "own1", seq: 10, selection_ref: "sel-1", pad: "x".repeat(2500) }
    storeRows = [root, sel, sharedHighPost, ownLowPost]
    schemas = [{
      shape: "shape_schema", id: "s-own-first", target: "answer", description: "answer",
      inputs: ["world_changed"],
      context: ["useful_hint", "noisy_hop"],
      context_budget: 4096,
      rank_context: true,
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    posteriorHandler = (cells) => Response.json({
      posts: cells.map((c) => c === "context|answer|useful_hint" ? { alpha: 9, beta: 1 } : { alpha: 1, beta: 9 }),
    })
    const res = await callProduce({ input_refs: storeRows.map((r) => r.id) })
    expect(res.status).toBe(200)
    const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    expect(shownIds).toContain("own1")
    expect(shownIds).not.toContain("sh1")
  })
})

describe("x-shape-in also support", () => {
  test("[MUST-FAIL] shapeIn with also: ['activity_template'] accepts 'activity_template' and read keys while rejecting unlisted strings", () => {
    const schema = {
      type: "object",
      properties: {
        shape: {
          type: "string",
          "x-shape-in": { read: "shapeDescriptions", keys_of: "content.shape_descriptions", also: ["activity_template"] },
        },
      },
    }
    const reads = [{ type: "shapeDescriptions", answer: { content: { shape_descriptions: { fs_read: "reads a file" } } } }]

    expect(shapeIn(schema, { shape: "fs_read" }, reads)).toEqual([])
    expect(shapeIn(schema, { shape: "activity_template" }, reads)).toEqual([])
    expect(shapeIn(schema, { shape: "not_a_shape" }, reads)).toHaveLength(1)

    // Without `also`, activity_template is rejected as before.
    const withoutAlso = {
      type: "object",
      properties: {
        shape: { type: "string", "x-shape-in": { read: "shapeDescriptions", keys_of: "content.shape_descriptions" } },
      },
    }
    expect(shapeIn(withoutAlso, { shape: "activity_template" }, reads)).toHaveLength(1)
  })

  test("[MUST-FAIL] produce accepts 'activity_template' under x-shape-in with also and refuses unlisted strings", async () => {
    const root: Row = { shape: "world_changed", id: "w1", seq: 1, what: "q" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 100, root: "w1" }
    storeRows = [root, sel]
    schemas = [{
      shape: "shape_schema", id: "s-also", target: "answer", description: "answer",
      inputs: ["world_changed"],
      reads: [{ type: "shapeDescriptions" }],
      schema: {
        type: "object",
        required: ["target_shape"],
        properties: {
          target_shape: {
            type: "string",
            "x-shape-in": { read: "shapeDescriptions", keys_of: "content.shape_descriptions", also: ["activity_template"] },
          },
        },
      },
    }]

    llmContent = JSON.stringify({ target_shape: "activity_template" })
    const rOk = await callProduce({ input_refs: ["w1", "sel-1"] })
    expect(rOk.status).toBe(200)
    expect(rOk.body.target_shape).toBe("activity_template")

    llmContent = JSON.stringify({ target_shape: "invented_shape" })
    const rBad = await callProduce({ input_refs: ["w1", "sel-1"] })
    expect(rBad.status).toBe(422)
    expect(rBad.body.failure.refused).toBe("schema")
  })
})
