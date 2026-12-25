// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

const NODE_KEY = "node-key-episode-scope-lineage"
type Row = Record<string, unknown>

let schemas: Row[] = []
let storeRows: Row[] = []
let shapeDescPayload: Record<string, unknown> = {}
let lastPrompt: Record<string, any> | null = null

let discovery: Fake
let identity: Fake
let port: number
let vessel: ReturnType<typeof run>

beforeAll(async () => {
  schemas = [{
    shape: "shape_schema",
    id: "s-req-scope",
    target: "request",
    description: "request",
    inputs: ["world_changed"],
    context: [{ answers_a_call: true, keep: true }],
    reads: [{ type: "shapeDescriptions", declared: true }],
    schema: { type: "object", properties: { pointer: { type: "object" }, none: { type: "string" } } },
  }]
  discovery = fake((path, body) => {
    if (path !== "/resolve") return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
    const p = body.pointer as Record<string, any>
    if (p.type === "record_read" && p.shape === "shape_schema") return Response.json(schemas)
    if (p.type === "record_read" && p.shape === "channel") {
      return Response.json([{
        shape: "channel",
        id: "ch1",
        calls: [{ pointer: { type: "llm_completion", model: "m1" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
      }])
    }
    if (p.type === "record_read" && Array.isArray(p.ids)) {
      return Response.json(storeRows.filter((r) => (p.ids as string[]).includes(String(r.id))))
    }
    if (p.type === "posterior") return Response.json({ posts: [] })
    if (p.type === "shapeDescriptions") return Response.json(shapeDescPayload)
    if (p.type === "llm_completion") {
      lastPrompt = JSON.parse(String(p.prompt ?? "{}"))
      return Response.json({ content: JSON.stringify({ none: "done" }), model: "m1" })
    }
    if (p.type === "record_write") return Response.json({ ...p.row, id: "w-1" })
    return Response.json([])
  })
  identity = fake(() => Response.json({ success: false }, { status: 401 }))
  port = freePort()
  vessel = run("src/index.ts", {
    DESCRIBED_VESSEL_ID: "described-scope-lineage-test",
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

describe("episodeScopeRows selection_ref and call_id lineage", () => {
  test("[MUST-FAIL] call-answer rows linked via episode selection_ref or call_id without r.root satisfy x-requires-any while foreign-root call answers do not", async () => {
    shapeDescPayload = {
      content: {
        shape_inputs: {
          git_worktree: { type: "object", properties: { repo: { type: "string" } } },
          fs_edit: {
            type: "object",
            "x-requires-any": [{ shape: "gitWorktree" }],
            properties: { path: { type: "string" } },
          },
          post_bind_tool: {
            type: "object",
            "x-requires-any": [{ shape: "boundShape" }],
            properties: {},
          },
        },
        shape_descriptions: {
          git_worktree: "create clone",
          fs_edit: "edit file in clone",
          post_bind_tool: "requires boundShape in episode",
        },
      },
    }

    // Episode 1 has gitWorktree linked via selection_ref + call_id (no root field), while boundShape belongs to foreign wc-other's selection
    storeRows = [
      { id: "wc-1", seq: 1, shape: "world_changed", role: "operator", what: "edit file" },
      { id: "sel-wt", seq: 2, shape: "selection", role: "walk", root: "wc-1", a: "call/git_worktree" },
      { id: "hop-wt", seq: 3, shape: "hop", phase: "started", kind: "call", role: "walk", selection_ref: "sel-wt", call_id: "cid-wt", pointer_type: "git_worktree" },
      { id: "ans-wt", seq: 4, shape: "gitWorktree", role: "walk", selection_ref: "sel-wt", call_id: "cid-wt", cwd: "/workspace/git/walk-trees/t1", input_refs: ["wc-1"] },
      { id: "wc-other", seq: 5, shape: "world_changed", role: "person", what: "other episode" },
      { id: "sel-foreign", seq: 6, shape: "selection", role: "walk", root: "wc-other", a: "call/shape_bind" },
      { id: "ans-foreign-bs", seq: 7, shape: "boundShape", role: "detector", selection_ref: "sel-foreign", shape_name: "hz_other" },
      { id: "sel-req", seq: 8, shape: "selection", role: "walk", root: "wc-1", a: "produce/request/ch1" },
    ]

    const r = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
      body: JSON.stringify({
        impulse: {
          pointer: {
            type: "request",
            shape: "request",
            via_ref: "ch1",
            selection_ref: "sel-req",
            call_id: "call-req",
            input_refs: storeRows.map((x) => String(x.id)),
          },
        },
      }),
    })
    expect(r.status).toBe(200)
    const offered = Object.keys(lastPrompt?.reads?.[0]?.content?.shape_inputs ?? {}).sort()
    expect(offered).toEqual(["fs_edit", "git_worktree"])
  })
})
