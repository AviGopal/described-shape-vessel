// SPDX-License-Identifier: MIT
// Wave 7B: where: { field: null } in matches() admits rows whose field is absent (undefined) or null,
// while rejecting non-null values and keeping unresolved x-latest ({ unknown: true }) fail-closed.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { matches } from "../src/check"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

const NODE_KEY = "node-key-wave7b-test"
type Row = Record<string, any>

describe("matches() where: null semantics", () => {
  const entry = { shape: "gap", latest_by: "gap_id", where: { status: "open", repo: null } }

  test("[MUST-FAIL] admits gap rows with omitted repo (undefined) and explicit repo: null", () => {
    expect(matches({ shape: "gap", id: "g1", gap_id: "G1", status: "open" }, entry)).toBe(true)
    expect(matches({ shape: "gap", id: "g2", gap_id: "G2", status: "open", repo: null }, entry)).toBe(true)
  })

  test("[GUARD] rejects gap rows with a concrete repo or non-open status", () => {
    expect(matches({ shape: "gap", id: "g3", gap_id: "G3", status: "open", repo: "local-tools-vessel" }, entry)).toBe(false)
    expect(matches({ shape: "gap", id: "g4", gap_id: "G4", status: "open", repo: "" }, entry)).toBe(false)
    expect(matches({ shape: "gap", id: "g5", gap_id: "G5", status: "closed" }, entry)).toBe(false)
    expect(matches({ shape: "gap", id: "g6", gap_id: "G6", status: "closed", repo: null }, entry)).toBe(false)
  })

  test("[GUARD] { unknown: true } from unresolved x-latest stays strictly fail-closed", () => {
    const unknownEntry = { shape: "gitDiff", where: { tree: { unknown: true } } }
    expect(matches({ shape: "gitDiff", id: "d1" }, unknownEntry)).toBe(false)
    expect(matches({ shape: "gitDiff", id: "d2", tree: null }, unknownEntry)).toBe(false)
    expect(matches({ shape: "gitDiff", id: "d3", tree: "abc123" }, unknownEntry)).toBe(false)
    expect(matches({ shape: "gitDiff", id: "d4", tree: { unknown: true } }, unknownEntry)).toBe(false)
  })
})

describe("end-to-end produce() with where: { repo: null } and unresolved x-latest", () => {
  let schemas: Row[] = []
  let channels: Row[] = []
  let storeRows: Row[] = []
  let lastPrompt: Record<string, any> | null = null

  let discovery: Fake
  let identity: Fake
  let port: number
  let vessel: ReturnType<typeof run>

  const resolve = (p: Row): Response => {
    if (p.type === "record_read" && p.shape === "shape_schema") {
      const target = p.where?.target
      return Response.json(target ? schemas.filter((s) => s.target === target) : schemas)
    }
    if (p.type === "record_read" && p.shape === "requires") return Response.json([])
    if (p.type === "record_read" && p.shape === "channel") {
      return Response.json(channels.filter((c) => (p.ids as string[]).includes(c.id)))
    }
    if (p.type === "record_read") {
      return Response.json(storeRows.filter((r) => (p.ids as string[]).includes(r.id)))
    }
    if (p.type === "llm_completion") {
      lastPrompt = JSON.parse(String(p.prompt ?? "{}"))
      return Response.json({ content: JSON.stringify({ summary: "ok" }), model: "model-served" })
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
            type: "ops_plan",
            shape: "ops_plan",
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
      shape: "shape_schema", id: "s-boot", target: "ops_plan", description: "ops plan",
      inputs: [{ shape: "gap", latest_by: "gap_id", where: { status: "open", repo: null } }],
      schema: { type: "object", required: ["summary"], properties: { summary: { type: "string" } } },
    }]
    discovery = fake((path, body) => {
      if (path === "/resolve") return resolve(body.pointer)
      return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
    })
    identity = fake(() => Response.json({ success: false }, { status: 401 }))
    port = freePort()
    vessel = run("src/index.ts", {
      DESCRIBED_VESSEL_ID: "described-wave7b-test",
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
      calls: [{ pointer: { type: "llm_completion", model: "model-asked" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
    }]
    storeRows = []
    lastPrompt = null
  })

  test("[MUST-FAIL] produce() with inputs where { status: 'open', repo: null } admits omitted-repo and null-repo gaps while excluding concrete-repo and closed gaps", async () => {
    schemas = [{
      shape: "shape_schema", id: "s1", target: "ops_plan", description: "ops plan",
      inputs: [{ shape: "gap", latest_by: "gap_id", where: { status: "open", repo: null } }],
      schema: { type: "object", required: ["summary"], properties: { summary: { type: "string" } } },
    }]
    storeRows = [
      { shape: "gap", id: "g-omitted", seq: 1, gap_id: "G-OP-1", status: "open" },
      { shape: "gap", id: "g-null", seq: 2, gap_id: "G-OP-2", status: "open", repo: null },
      { shape: "gap", id: "g-repo", seq: 3, gap_id: "G-REPO-1", status: "open", repo: "local-tools-vessel" },
      { shape: "gap", id: "g-closed", seq: 4, gap_id: "G-CLOSED-1", status: "closed" },
    ]
    const res = await callProduce({ input_refs: ["g-omitted", "g-null", "g-repo", "g-closed"] })
    expect(res.status).toBe(200)
    const shownIds = (lastPrompt?.inputs as Row[] | undefined)?.map((r) => r.id).sort()
    expect(shownIds).toEqual(["g-null", "g-omitted"])
  })

  test("[GUARD] produce() with unresolved x-latest stays fail-closed even for rows missing the field", async () => {
    schemas = [{
      shape: "shape_schema", id: "s2", target: "ops_plan", description: "ops plan",
      inputs: [
        "world_changed",
        { shape: "gitDiff", where: { tree: { "x-latest": { shapes: ["gitDiff"], moves: ["gitWorktree"], same: "cwd", field: "tree" } } } },
      ],
      schema: { type: "object", required: ["summary"], properties: { summary: { type: "string" } } },
    }]
    storeRows = [
      { shape: "selection", id: "sel-1", seq: 1, root: "w1" },
      { shape: "world_changed", id: "w1", seq: 2, what: "check" },
      { shape: "gitDiff", id: "d-undef", seq: 3 },
      { shape: "gitDiff", id: "d-null", seq: 4, tree: null },
    ]
    const res = await callProduce({ input_refs: ["sel-1", "w1", "d-undef", "d-null"] })
    expect(res.status).toBe(200)
    const shownIds = (lastPrompt?.inputs as Row[] | undefined)?.map((r) => r.id)
    expect(shownIds).toEqual(["w1"])
  })
})
