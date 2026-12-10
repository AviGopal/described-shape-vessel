// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

const NODE_KEY = "node-key-shared-owner-keep"

type Row = Record<string, any>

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
  if (p.type === "record_read" && (p.shape === "shape_description" || p.shape === "requires")) return Response.json([])
  if (p.type === "record_read" && p.shape === "channel") {
    return Response.json(channels.filter((c) => (p.ids as string[]).includes(c.id)))
  }
  if (p.type === "record_read") {
    return Response.json(storeRows.filter((r) => (p.ids as string[]).includes(r.id)))
  }
  if (p.type === "posterior") return Response.json({ posts: [] })
  if (p.type === "shapeDescriptions") return Response.json({ content: { shape_descriptions: {} } })
  if (p.type === "llm_completion") {
    lastPrompt = JSON.parse(String(p.prompt ?? "{}"))
    return Response.json({ content: JSON.stringify({ wanted: true }), model: "model-served" })
  }
  if (p.type === "record_write") {
    return Response.json({ ...p.row, id: "row-written", writer: p.writer, role: p.role })
  }
  return Response.json({ error: "Not found" }, { status: 404 })
}

const callProduce = async (inputRefs: string[]) => {
  const r = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
    body: JSON.stringify({
      impulse: {
        pointer: {
          type: "change_wanted",
          shape: "change_wanted",
          variant: "unscoped",
          via_ref: "ch1",
          input_refs: inputRefs,
          selection_ref: "sel-1",
          call_id: "call-1",
        },
      },
    }),
  })
  return { status: r.status, body: (await r.json()) as any }
}

beforeAll(async () => {
  schemas = [{
    shape: "shape_schema", id: "s-boot", target: "change_wanted", variant: "unscoped", description: "cw",
    inputs: ["gap"], context: ["hop"],
    schema: { type: "object", required: ["wanted"], properties: { wanted: { type: "boolean" } } },
  }]
  discovery = fake((path, body) => {
    if (path === "/resolve") return resolve(body.pointer)
    return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
  })
  identity = fake(() => Response.json({ success: false }, { status: 401 }))
  port = freePort()
  vessel = run("src/index.ts", {
    DESCRIBED_VESSEL_ID: "described-shared-owner-keep",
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
    shape: "shape_schema", id: "s1", target: "change_wanted", variant: "unscoped", description: "cw",
    inputs: ["gap"],
    context: [{ shape: "repository", latest_by: "repo", keep: true }, "hop"],
    keep_share: 0.25,
    context_budget: 16000,
    rank_context: true,
    schema: { type: "object", required: ["wanted"], properties: { wanted: { type: "boolean" } } },
  }]
  channels = [{
    shape: "channel", id: "ch1",
    calls: [{ pointer: { type: "llm_completion", model: "model-asked" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
  }]
  storeRows = []
  lastPrompt = null
})

describe("shared owner kept context rows", () => {
  test("[MUST-FAIL] unrooted role:owner rows marked keep:true survive newest-first context_budget past >2x budget of newer hops", async () => {
    const gap: Row = { shape: "gap", id: "gap-1", seq: 50, category: "walk_failure" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 300, root: "gap-1" }
    const repos: Row[] = Array.from({ length: 17 }, (_, i) => ({
      shape: "repository",
      id: `repo-${i + 1}`,
      seq: 1 + i,
      repo: `vessel-${i + 1}`,
      branch: "dev",
      writer: "owner",
      role: "owner",
    }))
    const pad = "h".repeat(2500)
    const hops: Row[] = Array.from({ length: 16 }, (_, i) => ({
      shape: "hop",
      id: `hop-${i + 1}`,
      seq: 100 + i,
      root: "gap-1",
      pad,
    }))
    storeRows = [gap, sel, ...repos, ...hops]
    const refs = [gap.id, ...repos.map((r) => r.id), ...hops.map((h) => h.id)]

    const res = await callProduce(refs)
    expect(res.status).toBe(200)
    expect(res.body.context_omitted).toBeGreaterThan(0)

    const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    for (const r of repos) {
      expect(shownIds).toContain(r.id)
      expect(res.body.input_refs).toContain(r.id)
    }
  })

  test("[GUARD] unrooted role:person rows and role:owner rows scoped to another root are NOT kept", async () => {
    schemas = [{
      ...schemas[0],
      context: [
        { shape: "repository", latest_by: "repo", keep: true },
        { shape: "land_verdict", keep: true },
        "hop",
      ],
    }]
    const gap: Row = { shape: "gap", id: "gap-1", seq: 50, category: "walk_failure" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 300, root: "gap-1" }
    const selOther: Row = { shape: "selection", id: "sel-other", seq: 40, root: "other-root" }
    const note = "n".repeat(2800)
    const sharedRepo: Row = { shape: "repository", id: "repo-shared", seq: 1, repo: "local-tools-vessel", writer: "owner", role: "owner", note }
    const otherRootedOwner: Row = { shape: "repository", id: "repo-other-root", seq: 2, repo: "other-repo", root: "other-root", role: "owner", note }
    const otherSelOwner: Row = { shape: "repository", id: "repo-other-sel", seq: 3, repo: "sel-repo", selection_ref: "sel-other", role: "owner", note }
    const personMark: Row = { shape: "land_verdict", id: "lv-person", seq: 4, role: "person", tree: "T1", note }
    const pad = "p".repeat(2500)
    const hops: Row[] = Array.from({ length: 12 }, (_, i) => ({
      shape: "hop",
      id: `hop-${i + 1}`,
      seq: 100 + i,
      root: "gap-1",
      pad,
    }))
    storeRows = [gap, sel, selOther, sharedRepo, otherRootedOwner, otherSelOwner, personMark, ...hops]
    const refs = [gap.id, sharedRepo.id, otherRootedOwner.id, otherSelOwner.id, personMark.id, ...hops.map((h) => h.id)]

    const res = await callProduce(refs)
    expect(res.status).toBe(200)
    expect(res.body.context_omitted).toBeGreaterThan(0)

    const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    expect(shownIds).toContain("repo-shared")
    expect(res.body.input_refs).toContain("repo-shared")
    expect(shownIds).not.toContain("repo-other-root")
    expect(shownIds).not.toContain("repo-other-sel")
    expect(shownIds).not.toContain("lv-person")
  })

  test("[GUARD] without keep_share or with keep:false, old unrooted role:owner rows are still evicted when newer hops fill budget", async () => {
    const gap: Row = { shape: "gap", id: "gap-1", seq: 50, category: "walk_failure" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 300, root: "gap-1" }
    const sharedRepo: Row = { shape: "repository", id: "repo-shared", seq: 1, repo: "local-tools-vessel", writer: "owner", role: "owner", note: "n".repeat(2800) }
    const pad = "q".repeat(2500)
    const hops: Row[] = Array.from({ length: 12 }, (_, i) => ({
      shape: "hop",
      id: `hop-${i + 1}`,
      seq: 100 + i,
      root: "gap-1",
      pad,
    }))
    storeRows = [gap, sel, sharedRepo, ...hops]
    const refs = [gap.id, sharedRepo.id, ...hops.map((h) => h.id)]

    schemas = [{
      ...schemas[0],
      keep_share: undefined,
    }]
    const noShare = await callProduce(refs)
    expect(noShare.status).toBe(200)
    expect(noShare.body.context_omitted).toBeGreaterThan(0)
    expect((lastPrompt!.inputs as Row[]).map((r) => r.id)).not.toContain("repo-shared")
    expect(noShare.body.input_refs).not.toContain("repo-shared")

    schemas = [{
      ...schemas[0],
      keep_share: 0.25,
      context: [{ shape: "repository", latest_by: "repo", keep: false }, "hop"],
    }]
    const noKeep = await callProduce(refs)
    expect(noKeep.status).toBe(200)
    expect(noKeep.body.context_omitted).toBeGreaterThan(0)
    expect((lastPrompt!.inputs as Row[]).map((r) => r.id)).not.toContain("repo-shared")
    expect(noKeep.body.input_refs).not.toContain("repo-shared")
  })

  test("[MUST-FAIL] unrooted role:owner repository rows survive >2x budget of kept answers_a_call episode outputs listed ahead of repository", async () => {
    schemas = [{
      ...schemas[0],
      target: "request",
      variant: "gap",
      context_budget: 32000,
      keep_share: 0.75,
      rank_context: true,
      context: [
        { answers_a_call: true, keep: true },
        { shape: "repository", latest_by: "repo", keep: true },
        "hop",
      ],
      schema: { type: "object", required: ["none"], properties: { none: { type: "string" } } },
    }]
    const gap: Row = { shape: "gap", id: "gap-1", seq: 50, category: "walk_failure" }
    const sel: Row = { shape: "selection", id: "sel-1", seq: 51, root: "gap-1" }
    const repos: Row[] = Array.from({ length: 17 }, (_, i) => ({
      shape: "repository", id: `repo-${i + 1}`, seq: 1 + i, repo: `vessel-${i + 1}`, branch: "dev", writer: "owner", role: "owner",
    }))
    const pad = "x".repeat(2400)
    const callHops: Row[] = []
    const callAnswers: Row[] = []
    for (let i = 0; i < 25; i++) {
      const cid = `call-${i + 1}`
      callHops.push({ shape: "hop", id: `hop-s-${i + 1}`, seq: 100 + i * 2, root: "gap-1", selection_ref: sel.id, phase: "started", kind: "call", call_id: cid })
      callAnswers.push({ shape: "fileContent", id: `ans-${i + 1}`, seq: 101 + i * 2, root: "gap-1", selection_ref: sel.id, role: "walk", call_id: cid, text: pad })
    }
    storeRows = [gap, sel, ...repos, ...callHops, ...callAnswers]
    const refs = [gap.id, sel.id, ...repos.map((r) => r.id), ...callHops.map((h) => h.id), ...callAnswers.map((a) => a.id)]

    const res = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
      body: JSON.stringify({
        impulse: { pointer: { type: "request", shape: "request", variant: "gap", via_ref: "ch1", input_refs: refs, selection_ref: sel.id, call_id: "c-req" } },
      }),
    })
    // Fake LLM returns { wanted: true } which fails request schema 422, but lastPrompt is captured before LLM schema check
    expect([200, 422]).toContain(res.status)
    const shownIds = (lastPrompt!.inputs as Row[]).map((r) => r.id)
    for (const r of repos) expect(shownIds).toContain(r.id)
    expect(shownIds).toContain("ans-25")
    expect(shownIds).not.toContain("ans-1")
  })
})
