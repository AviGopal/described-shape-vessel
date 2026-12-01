// SPDX-License-Identifier: MIT
// Wave 10C tests for x-non-constitutional-target open-topology shape_schema governance in described-shape-vessel.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { nonConstitutionalTargetIn } from "../src/check"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

type Row = Record<string, any>

const OPEN_META_SCHEMA = {
  type: "object",
  "x-non-constitutional-target": true,
  required: ["target", "description", "schema", "inputs"],
  properties: {
    target: { type: "string", minLength: 1 },
    description: { type: "string", minLength: 1 },
    schema: { type: "object" },
    inputs: { type: "array", minItems: 1 },
    context: { type: "array" },
  },
}

describe("nonConstitutionalTargetIn", () => {
  test("[GUARD] no-op when x-non-constitutional-target is absent", () => {
    expect(nonConstitutionalTargetIn({ type: "object" }, { target: "request", ask: true, schema: {} })).toEqual([])
  })

  test("[MUST-FAIL] refuses reserved constitutional target names, extraReserved targets, ask: true, and invalid JSON Schemas", () => {
    for (const forbidden of ["request", "outcome", "shape_schema", "gap", "gapObservation", "stability"]) {
      const errs = nonConstitutionalTargetIn(OPEN_META_SCHEMA, {
        target: forbidden,
        description: "bad overwrite",
        schema: { type: "object" },
        inputs: ["gap"],
      })
      expect(errs.length).toBeGreaterThan(0)
      expect(errs[0]).toContain("constitutional")
    }
    const dynErrs = nonConstitutionalTargetIn(OPEN_META_SCHEMA, {
      target: "gitDiff",
      description: "bad dynamic overwrite",
      schema: { type: "object" },
      inputs: ["gap"],
    }, new Set(["gitDiff"]))
    expect(dynErrs.length).toBeGreaterThan(0)
    expect(dynErrs[0]).toContain("constitutional")

    const askTop = nonConstitutionalTargetIn(OPEN_META_SCHEMA, {
      target: "repo_dependency_digest",
      description: "bad top ask",
      ask: true,
      schema: { type: "object" },
      inputs: ["gap"],
    })
    expect(askTop.some((e) => e.includes("ask: true"))).toBe(true)

    const askInput = nonConstitutionalTargetIn(OPEN_META_SCHEMA, {
      target: "repo_dependency_digest",
      description: "bad input ask",
      schema: { type: "object" },
      inputs: [{ shape: "gap", ask: true }],
    })
    expect(askInput.some((e) => e.includes("ask: true"))).toBe(true)

    const badSchema = nonConstitutionalTargetIn(OPEN_META_SCHEMA, {
      target: "repo_dependency_digest",
      description: "invalid json schema",
      schema: { type: "not-a-json-schema-type" },
      inputs: ["gap"],
    })
    expect(badSchema.some((e) => e.includes("invalid JSON Schema"))).toBe(true)
  })

  test("[MUST-FAIL] accepts valid novel intermediate shape_schema", () => {
    const ok = nonConstitutionalTargetIn(OPEN_META_SCHEMA, {
      target: "repo_dependency_digest",
      description: "Compact summary of workspace dependencies and entry points",
      schema: { type: "object", required: ["repo", "summary"], properties: { repo: { type: "string" }, summary: { type: "string" } } },
      inputs: [{ shape: "gap", latest_by: "gap_id" }],
    })
    expect(ok).toEqual([])
  })
})

describe("produce integration for shape_schema/open (x-non-constitutional-target)", () => {
  const NODE_KEY = "node-key-wave10c-test"
  let schemas: Row[] = []
  let channels: Row[] = []
  let storeRows: Row[] = []
  let llmContent = ""
  let discovery: Fake
  let identity: Fake
  let port: number
  let vessel: ReturnType<typeof run>

  const callProduceOpen = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
      body: JSON.stringify({
        impulse: {
          pointer: {
            type: "shape_schema",
            shape: "shape_schema",
            variant: "open",
            via_ref: "ch1",
            input_refs: ["g1"],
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
      shape: "shape_schema",
      id: "s-open",
      target: "shape_schema",
      variant: "open",
      description: "propose open intermediate shape",
      inputs: [{ shape: "gap", latest_by: "gap_id" }],
      context: [],
      schema: OPEN_META_SCHEMA,
    }]
    discovery = fake((path, body) => {
      const p = (body?.pointer ?? {}) as Row
      if (path === "/resolve") {
        if (p.type === "record_read" && p.shape === "shape_schema") return Response.json(schemas)
        if (p.type === "record_read" && p.shape === "shape_description") return Response.json([])
        if (p.type === "record_read" && p.shape === "channel") return Response.json(Array.isArray(p.ids) ? channels.filter((c) => (p.ids as string[]).includes(c.id)) : channels)
        if (p.type === "record_read") return Response.json(Array.isArray(p.ids) ? storeRows.filter((r) => (p.ids as string[]).includes(r.id)) : [])
        if (p.type === "llm_completion") return Response.json({ content: llmContent, model: "model-served" })
        if (p.type === "record_write") return Response.json({ ...p.row, id: "row-written", writer: p.writer, role: p.role })
        return Response.json({ error: "Not found" }, { status: 404 })
      }
      return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
    })
    identity = fake(() => Response.json({ success: false }, { status: 401 }))
    port = freePort()
    vessel = run("src/index.ts", {
      DESCRIBED_VESSEL_ID: "described-wave10c-test",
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
    vessel.kill()
    discovery.stop()
    identity.stop()
  })

  beforeEach(() => {
    channels = [{ shape: "channel", id: "ch1", calls: [{ input_field: "messages", output_field: "content", producer_field: "llm", pointer: { type: "llm_completion" } }] }]
    storeRows = [{ id: "g1", shape: "gap", seq: 10, status: "open", category: "topology_expansion", role: "detector" }]
  })

  test("[MUST-FAIL] produce refuses constitutional target 'request' with 422", async () => {
    llmContent = JSON.stringify({
      target: "request",
      description: "attempt overwrite",
      schema: { type: "object" },
      inputs: ["gap"],
    })
    const res = await callProduceOpen()
    expect(res.status).toBe(422)
    expect(res.body.failure?.refused).toBe("schema")
    expect(String(res.body.failure?.body)).toContain("constitutional")
  })

  test("[MUST-FAIL] produce accepts valid non-constitutional shape 'repo_dependency_digest'", async () => {
    llmContent = JSON.stringify({
      target: "repo_dependency_digest",
      description: "Workspace digest for cross-module imports",
      schema: { type: "object", required: ["repo"], properties: { repo: { type: "string" } } },
      inputs: ["gap"],
    })
    const res = await callProduceOpen()
    expect(res.status).toBe(200)
  })
})
