// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

type Row = Record<string, any>
const NODE_KEY = "node-key-monotone-memory"

let storeRows: Row[] = []
let schemas: Row[] = []
let channels: Row[] = []
let lastPrompt: Record<string, any> | null = null
let nextLlmContent: string | null = null
let discovery: Fake
let identity: Fake
let vessel: ReturnType<typeof run>
let port: number

const resolve = (p: Row): Response => {
  if (p.type === "record_read" && p.shape === "shape_schema") {
    const target = p.where?.target
    return Response.json(target ? schemas.filter((s) => s.target === target) : schemas)
  }
  if (p.type === "record_read" && (p.shape === "shape_description" || p.shape === "requires")) return Response.json([])
  if (p.type === "record_read" && p.shape === "channel") {
    return Response.json(channels.filter((c) => (p.ids as string[]).includes(c.id)))
  }
  if (p.type === "record_read") {
    return Response.json(storeRows.filter((r) => (p.ids as string[]).includes(r.id)))
  }
  if (p.type === "posterior") return Response.json({ posts: ((p.cells as string[]) ?? []).map(() => ({ alpha: 1, beta: 1 })) })
  if (p.type === "shapeDescriptions") return Response.json({ content: { shape_descriptions: {} } })
  if (p.type === "llm_completion") {
    lastPrompt = JSON.parse(String(p.prompt ?? "{}"))
    const content = nextLlmContent ?? JSON.stringify({ none: "done" })
    nextLlmContent = null
    return Response.json({ content, model: "m1" })
  }
  if (p.type === "record_write") return Response.json({ id: "w-out", ...(p.row as object) })
  return Response.json({ error: "Not found" }, { status: 404 })
}

beforeAll(async () => {
  schemas = [{
    id: "sch-req",
    seq: 1,
    shape: "shape_schema",
    role: "owner",
    target: "request",
    description: "Choose next call",
    context_budget: 16384,
    keep_share: 0.75,
    rank_context: true,
    inputs: ["world_changed"],
    context: [
      { shape: "request", keep: true },
      { answers_a_call: true, keep: true },
      "hop",
      "failure",
    ],
    schema: { type: "object", anyOf: [{ required: ["pointer"] }, { required: ["none"] }], properties: { none: { type: "string" }, pointer: { type: "object" } } },
  }]
  discovery = fake((path, body) => {
    if (path === "/resolve") return resolve(body.pointer)
    return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
  })
  identity = fake(() => Response.json({ success: false }, { status: 401 }))
  port = freePort()
  vessel = run("src/index.ts", {
    DESCRIBED_VESSEL_ID: "described-monotone-test",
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
  storeRows = []
  lastPrompt = null
  channels = [{
    shape: "channel",
    id: "ch1",
    calls: [{ pointer: { type: "llm_completion", model: "m1" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
  }]
})

const invokeRequest = async (refs: string[], selId: string) => {
  const res = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
    body: JSON.stringify({
      impulse: { pointer: { type: "request", shape: "request", via_ref: "ch1", input_refs: refs, selection_ref: selId, call_id: "c-req" } },
    }),
  })
  expect(res.status).toBe(200)
}

describe("monotone episode memory, redundant-hop elimination, and cut_tails", () => {
  test("[MUST-FAIL] drops started/produce/duplicate-call hops when answers_a_call is active while preserving orphan ended call hops", async () => {
    const ask: Row = { id: "ask-1", seq: 10, shape: "world_changed", role: "person", what: "check" }
    const sel: Row = { id: "sel-1", seq: 11, shape: "selection", role: "walk", root: "ask-1" }
    const hopStart: Row = { id: "h-start", seq: 12, shape: "hop", role: "walk", root: "ask-1", selection_ref: sel.id, phase: "started", kind: "call", call_id: "c1", pointer_type: "bounded_shell", args: { command: "ls" } }
    const hopDupEnd: Row = { id: "h-end-dup", seq: 13, shape: "hop", role: "walk", root: "ask-1", selection_ref: sel.id, phase: "ended", kind: "call", call_id: "c1", pointer_type: "bounded_shell", output: { shape: "boundedShellResult", stdout: "a" } }
    const ansRow: Row = { id: "bs-1", seq: 14, shape: "boundedShellResult", role: "walk", root: "ask-1", selection_ref: sel.id, call_id: "c1", command: "ls", exit_code: 0, stdout: "a" }
    const hopProdEnd: Row = { id: "h-prod", seq: 15, shape: "hop", role: "walk", root: "ask-1", selection_ref: sel.id, phase: "ended", kind: "produce", call_id: "c-p1", pointer_type: "request", output: { shape: "request" } }
    const hopOrphanStart: Row = { id: "h-orph-s", seq: 16, shape: "hop", role: "walk", root: "ask-1", selection_ref: sel.id, phase: "started", kind: "call", call_id: "c-orph", pointer_type: "record_summary" }
    const hopOrphanEnd: Row = { id: "h-orph-e", seq: 17, shape: "hop", role: "walk", root: "ask-1", selection_ref: sel.id, phase: "ended", kind: "call", call_id: "c-orph", pointer_type: "record_summary", output: { count: 5 } }

    storeRows = [ask, sel, hopStart, hopDupEnd, ansRow, hopProdEnd, hopOrphanStart, hopOrphanEnd]
    await invokeRequest(storeRows.map((r) => r.id), sel.id)

    const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    expect(shownIds).toContain("bs-1")
    expect(shownIds).toContain("h-orph-e")
    expect(shownIds).not.toContain("h-start")
    expect(shownIds).not.toContain("h-end-dup")
    expect(shownIds).not.toContain("h-prod")
    expect(shownIds).not.toContain("h-orph-s")
  })

  test("[MUST-FAIL] evicted own-episode call outputs appear in chronological prior_episode_steps without 64-hex IDs and exclude foreign roots", async () => {
    const ask: Row = { id: "ask-1", seq: 10, shape: "world_changed", role: "person", what: "debug" }
    const otherAsk: Row = { id: "ask-2", seq: 11, shape: "world_changed", role: "person", what: "other" }
    const sel: Row = { id: "sel-1", seq: 12, shape: "selection", role: "walk", root: "ask-1" }
    const otherSel: Row = { id: "sel-2", seq: 13, shape: "selection", role: "walk", root: "ask-2" }
    const hex64 = "a".repeat(64)
    const rows: Row[] = [ask, otherAsk, sel, otherSel]
    rows.push(
      { id: "h-for", seq: 14, shape: "hop", role: "walk", root: "ask-2", selection_ref: otherSel.id, phase: "started", kind: "call", call_id: "c-for", pointer_type: "bounded_shell" },
      { id: "bs-for", seq: 15, shape: "boundedShellResult", role: "walk", root: "ask-2", selection_ref: otherSel.id, call_id: "c-for", command: "foreign-cmd", exit_code: 0, stdout: "secret-foreign" },
    )
    for (let i = 1; i <= 10; i++) {
      const cid = `c-${i}`
      const pad = "x".repeat(2500)
      rows.push(
        { id: `h-${i}`, seq: 20 + i * 2, shape: "hop", role: "walk", root: "ask-1", selection_ref: sel.id, phase: "started", kind: "call", call_id: cid, pointer_type: "bounded_shell" },
        { id: `bs-${i}`, seq: 21 + i * 2, shape: "boundedShellResult", role: "walk", root: "ask-1", selection_ref: sel.id, call_id: cid, command: `cmd-${i}`, exit_code: 0, stdout: `HEAD-${i} ${hex64} ${pad} TAIL-${i}` },
      )
    }
    storeRows = rows
    await invokeRequest(rows.map((r) => r.id), sel.id)

    const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    expect(shownIds).toContain("bs-10")
    expect(shownIds).not.toContain("bs-1")
    const steps = (lastPrompt!.prior_episode_steps ?? []) as Array<Record<string, unknown>>
    expect(steps.length).toBeGreaterThan(0)
    expect(steps[0]!.command).toBe("cmd-1")
    expect(String(steps[0]!.preview)).toContain("HEAD-1")
    expect(String(steps[0]!.preview)).toContain("TAIL-1")
    for (let i = 1; i < steps.length; i++) expect(Number(steps[i]!.seq)).toBeGreaterThan(Number(steps[i - 1]!.seq))
    const serialized = JSON.stringify(steps)
    expect(serialized).not.toContain(hex64)
    expect(serialized).not.toContain("foreign-cmd")
    expect(steps.every((s) => !("id" in s))).toBe(true)
  })

  test("[MUST-FAIL] shown row exceeding 8192B keeps clip() keys intact while cut_tails exposes trailing 600 chars", async () => {
    const ask: Row = { id: "ask-1", seq: 10, shape: "world_changed", role: "person", what: "grep" }
    const sel: Row = { id: "sel-1", seq: 11, shape: "selection", role: "walk", root: "ask-1" }
    const hex64 = "b".repeat(64)
    const bigStdout = `${"line\n".repeat(1700)}src/summary.ts:33: call_id ignored ${hex64}\n`
    const h: Row = { id: "h-1", seq: 12, shape: "hop", role: "walk", root: "ask-1", selection_ref: sel.id, phase: "started", kind: "call", call_id: "c1", pointer_type: "bounded_shell" }
    const bs: Row = { id: "bs-1", seq: 13, shape: "boundedShellResult", role: "walk", root: "ask-1", selection_ref: sel.id, call_id: "c1", command: "git grep -n call_id src/", exit_code: 0, stdout: bigStdout }
    storeRows = [ask, sel, h, bs]
    await invokeRequest(storeRows.map((r) => r.id), sel.id)

    const shownBs = (lastPrompt!.inputs as Row[]).find((r) => r.id === "bs-1")!
    expect(Object.keys(shownBs)).toEqual(["id", "shape", "role", "cut", "bytes", "start"])
    expect(shownBs.cut).toBe(true)
    const tails = (lastPrompt!.cut_tails ?? []) as Array<{ seq: number; shape: string; tail: string }>
    expect(tails).toHaveLength(1)
    expect(tails[0]!.tail).toContain("src/summary.ts:33: call_id ignored")
    expect(tails[0]!.tail).not.toContain(hex64)
  })

  test("[MUST-FAIL] person r=0 outcome and stall warning survive >20 large reads even with low posterior", async () => {
    const prevContext = schemas[0]!.context
    schemas[0]!.context = [
      { answers_a_call: true, keep: true },
      { shape: "outcome", keep: true },
      "request",
      "failure",
    ]
    try {
      const ask: Row = { id: "ask-grad", seq: 10, shape: "world_changed", role: "person", what: "fix feed" }
      const sel: Row = { id: "sel-grad", seq: 90, shape: "selection", role: "walk", root: "ask-grad" }
      const gradOut: Row = { id: "out-grad", seq: 11, shape: "outcome", role: "person", root: "ask-grad", r: 0, why: "wrong", note: "MUST_KEEP_GRADIENT", input_refs: ["ask-grad"] }
      const stallWarn: Row = { id: "stall-grad", seq: 12, shape: "failure", kind: "stall", role: "walk", root: "ask-grad", reason: "no_progress", note: "MUST_KEEP_STALL", input_refs: ["ask-grad"] }
      const reads: Row[] = Array.from({ length: 25 }, (_, i) => ({
        id: `rd-${i}`, seq: 20 + i, shape: "codeReadResult", role: "walk", root: "ask-grad",
        call_id: `cr-${i}`, path: `src/f${i}.ts`, content: "Z".repeat(750), input_refs: ["ask-grad"],
      }))
      const reqs: Row[] = Array.from({ length: 30 }, (_, i) => ({
        id: `rq-${i}`, seq: 50 + i, shape: "request", role: "described", root: "ask-grad",
        pointer: { type: "code_read", path: `src/f${i}.ts`, pad: "Q".repeat(120) }, input_refs: ["ask-grad"],
      }))
      storeRows = [ask, gradOut, stallWarn, ...reads, ...reqs, sel]
      await invokeRequest(storeRows.map((r) => r.id), sel.id)

      const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
      expect(shownIds).toContain("out-grad")
      expect(shownIds).toContain("stall-grad")
    } finally {
      schemas[0]!.context = prevContext
    }
  })

  test("[MUST-FAIL] produce(request) refuses non-callable pointer.type=request with 422 schema error", async () => {
    const ask: Row = { id: "ask-bad-ptr", seq: 10, shape: "world_changed", role: "person", what: "check" }
    const sel: Row = { id: "sel-bad-ptr", seq: 11, shape: "selection", role: "walk", root: "ask-bad-ptr" }
    storeRows = [ask, sel]
    nextLlmContent = JSON.stringify({ pointer: { type: "request", target: "foo" }, why: "bad" })
    const res = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
      body: JSON.stringify({
        impulse: { pointer: { type: "request", shape: "request", via_ref: "ch1", input_refs: [ask.id, sel.id], selection_ref: sel.id, call_id: "c-bad-ptr" } },
      }),
    })
    expect(res.status).toBe(422)
    const body = (await res.json()) as { failure?: { refused?: string; body?: string } }
    expect(body.failure?.refused).toBe("schema")
    expect(String(body.failure?.body ?? "")).toContain("not a callable tool shape")
  })

  test("[MUST-FAIL] anti-cheating: produce.ts has zero REPO_MAINTENANCE_SHAPES blocklist and filters shapeDescriptions via declared x-requires-any", async () => {
    const { readFileSync } = await import("node:fs")
    const { join } = await import("node:path")
    const src = readFileSync(join(import.meta.dir, "..", "src", "produce.ts"), "utf8")
    expect(src).not.toContain("REPO_MAINTENANCE_SHAPES")
    expect(src).not.toContain("stripRepoMaintenanceShapes")
  })
})
