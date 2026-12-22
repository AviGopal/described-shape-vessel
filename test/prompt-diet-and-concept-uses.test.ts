// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"
import { check } from "../src/check"

const NODE_KEY = "node-key-prompt-diet-test"
type Row = Record<string, any>

let schemas: Row[] = []
let channels: Row[] = []
let storeRows: Row[] = []
let posteriorHandler: (cells: string[]) => Response = () => Response.json({ posts: [] })
let shapeDescPayload: Record<string, unknown> = {}
let conceptSearchPayload: Record<string, unknown> = {}
let lastPrompt: Record<string, any> | null = null
let lastWrittenRow: Record<string, any> | null = null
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
  if (p.type === "record_read" && p.shape === "requires") return Response.json([])
  if (p.type === "record_read" && p.shape === "channel") {
    return Response.json(channels.filter((c) => (p.ids as string[]).includes(c.id)))
  }
  if (p.type === "record_read") {
    return Response.json(storeRows.filter((r) => (p.ids as string[]).includes(r.id)))
  }
  if (p.type === "posterior") {
    const cells = Array.isArray(p.cells) ? p.cells.map(String) : []
    return posteriorHandler(cells)
  }
  if (p.type === "shapeDescriptions") {
    return Response.json(shapeDescPayload)
  }
  if (p.type === "conceptSearch") {
    return Response.json(conceptSearchPayload)
  }
  if (p.type === "llm_completion") {
    lastPrompt = JSON.parse(String(p.prompt ?? "{}"))
    return Response.json({ content: llmContent, model: "model-served" })
  }
  if (p.type === "record_write") {
    lastWrittenRow = { ...p.row, id: "row-written", writer: p.writer, role: p.role }
    return Response.json(lastWrittenRow)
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
    inputs: ["world_changed"], context: [{ answers_a_call: true }],
    schema: { type: "object", required: ["text"], properties: { text: { type: "string" }, uses: { type: "array", items: { type: "string", "x-shown": "drop" } } } },
  }]
  discovery = fake((path, body) => {
    if (path === "/resolve") return resolve(body.pointer)
    return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
  })
  identity = fake(() => Response.json({ success: false }, { status: 401 }))
  port = freePort()
  vessel = run("src/index.ts", {
    DESCRIBED_VESSEL_ID: "described-prompt-diet-test",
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
  lastPrompt = null
  lastWrittenRow = null
  llmContent = JSON.stringify({ text: "ok" })
  posteriorHandler = () => Response.json({ posts: [] })
  shapeDescPayload = {}
  conceptSearchPayload = {}
  channels = [{
    shape: "channel", id: "ch1",
    calls: [{ pointer: { type: "llm_completion", model: "model-asked" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
  }]
  storeRows = []
})

describe("Stage 1 prompt diet and conceptSearch uses attribution", () => {
  test("[MUST-FAIL] declared: true shapeDescriptions filters shape_descriptions to callable shape_inputs keys and strips data_shapes/shape_producers", async () => {
    schemas = [{
      shape: "shape_schema", id: "s-req", target: "request", description: "request",
      inputs: ["world_changed"], context: [],
      reads: [{ type: "shapeDescriptions", declared: true }],
      schema: { type: "object", properties: { pointer: { type: "object" }, none: { type: "string" } } },
    }]
    shapeDescPayload = {
      content: {
        shape_inputs: { fs_read: { type: "object", properties: { path: { type: "string" } } } },
        shape_descriptions: { fs_read: "read file", boundedShellResult: "huge non-callable output shape", codeAddImportResult: "another output shape" },
        shape_answers: { fs_read: "fileContent", boundedShellResult: "unused" },
        data_shapes: { boundedShellResult: { huge: true } },
        shape_producers: { boundedShellResult: ["local-tools"] },
      },
    }
    storeRows = [
      { id: "sel-1", seq: 1, shape: "selection", role: "walk", root: "wc-1" },
      { id: "wc-1", seq: 2, shape: "world_changed", role: "person", what: "check file" },
    ]
    llmContent = JSON.stringify({ none: "just testing" })

    const res = await callProduce({ type: "request", shape: "request", input_refs: ["sel-1", "wc-1"] })
    expect(res.status).toBe(200)
    const sd = lastPrompt?.reads?.[0]?.content
    expect(Object.keys(sd.shape_descriptions)).toEqual(["fs_read"])
    expect(sd.data_shapes).toBeUndefined()
    expect(sd.shape_producers).toBeUndefined()
  })

  test("[MUST-FAIL] transient answers_a_call rows are capped at newest 6 full rows without prior_episode_steps bloat", async () => {
    schemas = [{
      shape: "shape_schema", id: "s-ans", target: "answer", description: "answer",
      inputs: ["world_changed"], context: [{ answers_a_call: true, keep: true }], keep_share: 0.5,
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    storeRows = [
      { id: "sel-1", seq: 1, shape: "selection", role: "walk", root: "wc-1" },
      { id: "wc-1", seq: 2, shape: "world_changed", role: "person", what: "summarize steps" },
    ]
    for (let i = 1; i <= 10; i++) {
      storeRows.push({ id: `sel-c-${i}`, seq: 10 + i * 3, shape: "selection", role: "walk", root: "wc-1", a: "call/fs_read" })
      storeRows.push({ id: `hs-${i}`, seq: 11 + i * 3, shape: "hop", phase: "started", kind: "call", role: "walk", selection_ref: `sel-c-${i}`, call_id: `cid-${i}`, pointer_type: "fs_read" })
      storeRows.push({ id: `out-${i}`, seq: 12 + i * 3, shape: "fileContent", role: "walk", selection_ref: `sel-c-${i}`, call_id: `cid-${i}`, root: "wc-1", content: `step-${i}-payload` })
    }
    const res = await callProduce({ input_refs: storeRows.map((r) => r.id) })
    expect(res.status).toBe(200)
    const shownCallRows = (lastPrompt?.inputs ?? []).filter((r: Row) => r.shape === "fileContent")
    expect(shownCallRows.length).toBe(6)
    expect(shownCallRows.map((r: Row) => r.id)).toEqual(["out-5", "out-6", "out-7", "out-8", "out-9", "out-10"])
    expect(lastPrompt?.prior_episode_steps).toBeUndefined()

    for (let j = 1; j <= 6; j++) {
      storeRows.push({ id: `sel-sh-${j}`, seq: 60 + j * 3, shape: "selection", role: "walk", root: "wc-1", a: "call/bounded_shell" })
      storeRows.push({ id: `hsh-${j}`, seq: 61 + j * 3, shape: "hop", phase: "started", kind: "call", role: "walk", selection_ref: `sel-sh-${j}`, call_id: `shid-${j}`, pointer_type: "bounded_shell" })
      storeRows.push({ id: `sh-out-${j}`, seq: 62 + j * 3, shape: "boundedShellResult", role: "walk", selection_ref: `sel-sh-${j}`, call_id: `shid-${j}`, root: "wc-1", stdout: `cmd-${j}` })
    }
    const resMixed = await callProduce({ input_refs: storeRows.map((r) => r.id) })
    expect(resMixed.status).toBe(200)
    expect((lastPrompt?.inputs ?? []).filter((r: Row) => r.shape === "fileContent").length).toBe(6)
    expect((lastPrompt?.inputs ?? []).filter((r: Row) => r.shape === "boundedShellResult").length).toBe(6)
  })

  test("[MUST-FAIL] path-carrying transient call-answer rows retain up to 2 per path up to 16 total per shape", async () => {
    schemas = [{
      shape: "shape_schema", id: "s-ans-path", target: "answer", description: "answer",
      inputs: ["world_changed"], context: [{ answers_a_call: true, keep: true }], keep_share: 0.5,
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    }]
    storeRows = [
      { id: "sel-root", seq: 1, shape: "selection", role: "walk", root: "wc-path" },
      { id: "wc-path", seq: 2, shape: "world_changed", role: "person", what: "multi-file read test" },
    ]
    // Generate reads across 8 distinct file paths (3 reads each = 24 reads total)
    let seq = 10
    for (let f = 1; f <= 8; f++) {
      const filePath = `/workspace/file-${f}.ts`
      for (let r = 1; r <= 3; r++) {
        seq++
        storeRows.push({ id: `sel-r-${f}-${r}`, seq: seq++, shape: "selection", role: "walk", root: "wc-path", a: "call/codeRead" })
        storeRows.push({ id: `hop-${f}-${r}`, seq: seq++, shape: "hop", phase: "started", kind: "call", role: "walk", selection_ref: `sel-r-${f}-${r}`, call_id: `cid-${f}-${r}`, pointer_type: "codeRead" })
        storeRows.push({ id: `rd-${f}-${r}`, seq: seq++, shape: "codeReadResult", role: "walk", selection_ref: `sel-r-${f}-${r}`, call_id: `cid-${f}-${r}`, root: "wc-path", path: filePath, content: `read-${f}-${r}` })
      }
    }
    const res = await callProduce({ input_refs: storeRows.map((r) => r.id) })
    expect(res.status).toBe(200)
    const shownReads = (lastPrompt?.inputs ?? []).filter((r: Row) => r.shape === "codeReadResult")
    // 8 distinct paths * 2 newest per path = 16 total rows (hitting the 16 cap)
    expect(shownReads.length).toBe(16)
    for (let f = 1; f <= 8; f++) {
      const pathRows = shownReads.filter((r: Row) => r.path === `/workspace/file-${f}.ts`)
      expect(pathRows.length).toBe(2)
      expect(pathRows.map((r: Row) => r.id)).toEqual([`rd-${f}-2`, `rd-${f}-3`])
    }
  })

  test("[MUST-FAIL] strict Law-1 causal input_refs + call/<tool> posterior pruning + reads_budget cap on shapeDescriptions", async () => {
    schemas = [{
      shape: "shape_schema", id: "s-req-post", target: "request", description: "request",
      reads_budget: 2400,
      inputs: ["world_changed"],
      context: [{ shape: "repository", latest_by: "repo", keep: true }, { answers_a_call: true, keep: true }],
      keep_share: 0.5,
      reads: [{ type: "shapeDescriptions", declared: true }],
      schema: {
        type: "object",
        properties: {
          pointer: { type: "object", required: ["type"], properties: { type: { type: "string" } }, additionalProperties: true },
          none: { type: "string" },
          uses: { type: "array", items: { type: "string", "x-shown": "drop" } },
        },
      },
    }]
    shapeDescPayload = {
      content: {
        shape_inputs: {
          collapsed_tool: { type: "object", properties: { a: { type: "string", description: "D".repeat(400) } } },
          untried_probe: { type: "object", properties: { target: { type: "string", description: "D".repeat(400) } } },
          proven_inspect: { type: "object", required: ["target"], properties: { target: { type: "string", description: "D".repeat(400) } } },
        },
        shape_descriptions: {
          collapsed_tool: "always fails",
          untried_probe: "untried probe tool",
          proven_inspect: "proven inspect tool",
        },
      },
    }
    posteriorHandler = (cells) => Response.json({
      posts: cells.map((c) => {
        if (c.startsWith("call/collapsed_tool")) return { alpha: 1, beta: 14 } // 0/13 -> ub95 < 0.25 -> pruned
        if (c.startsWith("call/proven_inspect")) return { alpha: 9, beta: 1 }  // 8/8 -> top ranked
        return { alpha: 1, beta: 1 } // untried Beta(1,1) -> kept
      }),
    })
    storeRows = [
      { id: "sel-req", seq: 1, shape: "selection", role: "walk", root: "wc-1" },
      { id: "wc-1", seq: 2, shape: "world_changed", role: "person", what: "inspect target" },
      { id: "repo-unconsumed", seq: 3, shape: "repository", role: "owner", repo: "walk-vessel", branch: "dev" },
      { id: "hs-1", seq: 4, shape: "hop", phase: "started", kind: "call", role: "walk", selection_ref: "sel-req", call_id: "c-1", pointer_type: "proven_inspect" },
      { id: "obs-used", seq: 5, shape: "targetDescriptor", role: "walk", selection_ref: "sel-req", call_id: "c-1", root: "wc-1", target: "http://127.0.0.1:9000" },
    ]
    llmContent = JSON.stringify({ pointer: { type: "proven_inspect", target: "http://127.0.0.1:9000" }, uses: ["obs-used"] })

    const res = await callProduce({ type: "request", shape: "request", selection_ref: "sel-req", input_refs: storeRows.map((r) => r.id) })
    expect(res.status).toBe(200)
    const sd = lastPrompt?.reads?.[0]?.content
    expect(Object.keys(sd.shape_inputs)).toEqual(["proven_inspect", "untried_probe"])
    expect(sd.shape_inputs.collapsed_tool).toBeUndefined()
    expect(sd.shape_posteriors?.proven_inspect?.mean).toBe(0.9)
    expect(JSON.stringify(lastPrompt?.reads?.[0]).length).toBeLessThanOrEqual(2400)
    // Strict Law-1 causal input_refs: includes root wc-1 and cited obs-used, NEVER unconsumed repo-unconsumed!
    expect(lastWrittenRow?.input_refs).toEqual(["wc-1", "obs-used"])
    expect(lastWrittenRow?.input_refs).not.toContain("repo-unconsumed")
  })

  test("[MUST-FAIL] 75-tool registry under 16KiB reads_budget batches posterior <= 64 and never evicts proven (alpha > 1) tools below untried Beta(1,1) bindings", async () => {
    schemas = [{
      shape: "shape_schema", id: "s-req-75", target: "request", description: "request",
      reads_budget: 16384,
      inputs: ["world_changed"], context: [],
      reads: [{ type: "shapeDescriptions", declared: true }],
      schema: {
        type: "object",
        properties: {
          pointer: { type: "object", required: ["type"], properties: { type: { type: "string" } }, additionalProperties: true },
          none: { type: "string" },
          uses: { type: "array", items: { type: "string", "x-shown": "drop" } },
        },
      },
    }]
    const shapeInputs: Record<string, unknown> = {}
    const shapeDescs: Record<string, string> = {}
    const provenNames = ["git_land", "target_inspect", "shape_bind", "target_probe", "record_read", "concept_write", "uiView_write", "fs_edit", "git_diff", "git_worktree"]
    for (const n of provenNames) {
      shapeInputs[n] = { type: "object", required: ["arg"], properties: { arg: { type: "string", description: "V".repeat(220) }, opt: { type: "integer", description: "V".repeat(180) } } }
      shapeDescs[n] = `Proven tool ${n} with detailed description ${"X".repeat(120)}`
    }
    for (let i = 1; i <= 65; i++) {
      const n = `hz_untried_feed_${i}`
      shapeInputs[n] = { type: "object", properties: { id: { type: "string", description: "U".repeat(220) }, page: { type: "integer", description: "U".repeat(180) } } }
      shapeDescs[n] = `Untried bound feed ${n} ${"Y".repeat(120)}`
    }
    shapeDescPayload = { content: { shape_inputs: shapeInputs, shape_descriptions: shapeDescs, shape_consumes: Object.fromEntries(Object.keys(shapeInputs).map((k) => [k, [{ shape: "world_changed", binds: { id: "id" } }]])) } }
    const batchSizes: number[] = []
    posteriorHandler = (cells) => {
      batchSizes.push(cells.length)
      return Response.json({
        posts: cells.map((c) => {
          const tool = c.slice(5).split("|")[0] ?? ""
          if (provenNames.includes(tool)) return { alpha: 1.5, beta: 4.5 } // ub95=0.57 < untried Beta(1,1) ub95=0.98, yet alpha > 1!
          return { alpha: 1, beta: 1 }
        }),
      })
    }
    storeRows = [
      { id: "sel-75", seq: 1, shape: "selection", role: "walk", root: "wc-75" },
      { id: "wc-75", seq: 2, shape: "world_changed", role: "detector", what: "check" },
    ]
    llmContent = JSON.stringify({ pointer: { type: "git_land", arg: "/tmp/w" }, uses: [] })
    const res = await callProduce({ type: "request", shape: "request", selection_ref: "sel-75", input_refs: ["sel-75", "wc-75"] })
    expect(res.status).toBe(200)
    expect(batchSizes.every((sz) => sz <= 64)).toBe(true)
    expect(batchSizes.reduce((a, b) => a + b, 0)).toBe(75)
    const shownKeys = Object.keys(lastPrompt?.reads?.[0]?.content?.shape_inputs ?? {})
    for (const p of provenNames) expect(shownKeys).toContain(p)
    expect(shownKeys.length).toBe(75)
    expect(JSON.stringify(lastPrompt?.reads?.[0]).length).toBeLessThanOrEqual(16384)

    // Even when registry grows to 130 tools with nested properties (forcing truncation under 16KiB), proven (alpha > 1) tools NEVER drop below untried Beta(1,1) bindings
    for (let i = 66; i <= 120; i++) {
      const n = `hz_untried_feed_${i}`
      shapeInputs[n] = { type: "object", required: ["id", "spec"], properties: { id: { type: "string" }, spec: { type: "object", properties: { method: { type: "string" }, path: { type: "string" }, format: { type: "string" } } } } }
      shapeDescs[n] = `Untried bound feed ${n} ${"Y".repeat(120)}`
    }
    shapeDescPayload = { content: { shape_inputs: shapeInputs, shape_descriptions: shapeDescs } }
    const res130 = await callProduce({ type: "request", shape: "request", selection_ref: "sel-75", input_refs: ["sel-75", "wc-75"] })
    expect(res130.status).toBe(200)
    const shown130 = Object.keys(lastPrompt?.reads?.[0]?.content?.shape_inputs ?? {})
    for (const p of provenNames) expect(shown130).toContain(p)
    expect(shown130.length).toBeGreaterThanOrEqual(80)
    expect(JSON.stringify(lastPrompt?.reads?.[0]).length).toBeLessThanOrEqual(16384)
  })

  test("[MUST-FAIL] conceptSearch filters negative-lift concepts, ranks credited/non-story first, caps content at 1200 chars, and preserves cited concept_ids in uses and input_refs", async () => {
    schemas = [{
      shape: "shape_schema", id: "s-ans-c", target: "answer", description: "answer",
      inputs: ["world_changed"], context: [],
      reads: [{ type: "conceptSearch", query: "consensus" }],
      schema: {
        type: "object",
        required: ["text", "uses"],
        properties: {
          text: { type: "string" },
          uses: { type: "array", items: { type: "string", "x-shown": "drop" } },
        },
      },
    }]
    conceptSearchPayload = {
      shape: "conceptMatches",
      matches: [
        { id: "concept_bad_noise", shape: "story", summary: "noisy", content: "bad" },
        { id: "concept_low_lexical", shape: "story", summary: "unrelated http token hit", content: "http://example.com", score: 0.125 },
        { id: "concept_raw_story", shape: "story", summary: "uncredited story", content: "raw", score: 0.5 },
        { id: "concept_good_fact", shape: "finding", summary: "credited finding", content: "x".repeat(2000), score: 0.75 },
      ],
    }
    posteriorHandler = (cells) => Response.json({
      posts: cells.map((c) => {
        if (c === "concept|concept_bad_noise") return { alpha: 1, beta: 12 } // n=11, ub90 < 0.40 -> dropped
        if (c === "concept|concept_good_fact") return { alpha: 5, beta: 1 } // credited
        return { alpha: 1, beta: 1 }
      }),
    })
    storeRows = [
      { id: "sel-1", seq: 1, shape: "selection", role: "walk", root: "wc-1" },
      { id: "wc-1", seq: 2, shape: "world_changed", role: "person", what: "tell me about consensus" },
    ]
    llmContent = JSON.stringify({ text: "Based on the finding.", uses: ["wc-1", "concept_good_fact", "concept_invented"] })

    const res = await callProduce({ input_refs: ["sel-1", "wc-1"] })
    expect(res.status).toBe(200)
    const shownMatches = lastPrompt?.reads?.[0]?.matches as Array<Record<string, unknown>>
    expect(shownMatches.map((m) => m.id)).toEqual(["concept_good_fact", "concept_raw_story"])
    expect(String(shownMatches[0]!.content).length).toBeLessThanOrEqual(1203)
    expect(lastWrittenRow?.uses).toEqual(["wc-1", "concept_good_fact"])
    expect(lastWrittenRow?.input_refs).toContain("concept_good_fact")
    expect(lastWrittenRow?.input_refs).not.toContain("concept_raw_story")
  })
})
