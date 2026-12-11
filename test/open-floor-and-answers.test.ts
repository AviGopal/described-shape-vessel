// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { check, matches } from "../src/check"
import { type Fake, fake, freePort, healthy, run } from "./harness"

describe("open floor & answers_a_call matching", () => {
  test("matches({ answers_a_call: true }) delegates to answersOf predicate", () => {
    const toolAns = { id: "a1", shape: "customResult", call_id: "c1" }
    const other = { id: "o1", shape: "other" }
    const answersOf = (r: Record<string, unknown>) => r.call_id === "c1"
    expect(matches(toolAns, { answers_a_call: true }, answersOf)).toBe(true)
    expect(matches(other, { answers_a_call: true }, answersOf)).toBe(false)
    expect(matches(toolAns, { answers_a_call: true, where: { shape: "customResult" } }, answersOf)).toBe(true)
    expect(matches(toolAns, { answers_a_call: true, where: { shape: "wrong" } }, answersOf)).toBe(false)
  })

  test("[MUST-FAIL] x-non-constitutional-target validates projection shape_schema constraints", () => {
    const meta = {
      type: "object",
      "x-non-constitutional-target": true,
      required: ["target", "description", "schema", "inputs"],
      properties: {
        target: { type: "string" },
        description: { type: "string" },
        schema: { type: "object" },
        inputs: { type: "array", minItems: 1 },
      },
    }
    const valid = {
      target: "world_changed_projection",
      description: "Extract literal targets",
      inputs: ["world_changed"],
      schema: {
        type: "object",
        properties: {
          dir_1: { type: "string", minLength: 1 },
          wal_shape_1: { type: "string", minLength: 1 },
        },
      },
    }
    expect(check(meta, valid).ok).toBe(true)
    expect(check(meta, { ...valid, target: "request" }).ok).toBe(false)
    expect(check(meta, { ...valid, target: "answer" }).ok).toBe(false)
    expect(check(meta, { ...valid, inputs: [{ shape: "world_changed", ask: true }] }).ok).toBe(false)
    expect(check(meta, { ...valid, schema: { ...valid.schema, required: ["dir_1"] } }).ok).toBe(false)
    expect(check(meta, { ...valid, schema: { type: "object", properties: { dirs: { type: "array", items: { type: "string" } } } } }).ok).toBe(false)
    expect(check(meta, { ...valid, target: "llm_completion" }).ok).toBe(false)
    expect(check(meta, { ...valid, target: "record_read" }).ok).toBe(false)
    for (const badIn of ["hop", "selection", "gap", "activity_template", "bounded_shell", "cwd", "6aa83b8971f493d126807fb2613e0c9b926320b55a67e6d85e39761e10fbb2bf", "human_surface:ui_view"]) {
      expect(check(meta, { ...valid, inputs: [badIn] }).ok).toBe(false)
    }
  })

  test("[MUST-FAIL] isValidOpenSchema rejects reserved targets, bookkeeping/tool/hex inputs, and missing via_ref returns 422 without querying record_read", async () => {
    const { isValidOpenSchema } = await import("../src/check")
    expect(isValidOpenSchema({ target: "llm_completion", inputs: ["world_changed"] })).toBe(false)
    expect(isValidOpenSchema({ target: "hop_execution_lane", inputs: ["hop"] })).toBe(false)
    expect(isValidOpenSchema({ target: "selection_strand_digest", inputs: ["selection"] })).toBe(false)
    expect(isValidOpenSchema({ target: "unscoped_triage", inputs: [{ shape: "gap" }] })).toBe(false)
    expect(isValidOpenSchema({ target: "superposition_arm", inputs: ["6aa83b8971f493d126807fb2613e0c9b926320b55a67e6d85e39761e10fbb2bf"] })).toBe(false)
    expect(isValidOpenSchema({ target: "vessel_proj", inputs: ["world_changed"] })).toBe(true)

    const KEY = "missing-via-test-key"
    Object.assign(process.env, {
      DESCRIBED_VESSEL_ID: "described-via-test", DESCRIBED_PORT: "8598",
      DESCRIBED_ENDPOINT: "http://127.0.0.1:8598", DISCOVERY_URL: "http://127.0.0.1:8197",
      IDENTITY_VESSEL_URL: "http://127.0.0.1:8196", METABOB_API_KEY: KEY,
    })
    const { produce } = await import("../src/produce")
    const { KEY: activeKey } = await import("../src/config")
    const askedPointers: Array<Record<string, unknown>> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const p = (JSON.parse(String(init?.body ?? "{}")) as { pointer?: Record<string, unknown> }).pointer ?? {}
      askedPointers.push(p)
      if (p.type === "record_read" && p.shape === "shape_schema") return Response.json([])
      return Response.json({ error: "unexpected" }, { status: 400 })
    }) as unknown as typeof fetch
    try {
      const req = new Request("http://127.0.0.1:8598/v2/impulses/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `ApiKey ${activeKey}` },
        body: JSON.stringify({ impulse: { pointer: { type: "llm_completion", shape: "llm_completion", input_refs: ["w1"], selection_ref: "s1", call_id: "c1" } } }),
      })
      const res = await produce(req)
      expect(res.status).toBe(422)
      expect(askedPointers.some((p) => p.type === "record_read" && p.shape === "channel")).toBe(false)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe("described projection envelopes: declined, empty, and multi-items", () => {
  const KEY = "env-test-key"
  const PROJ_SCHEMA = {
    shape: "shape_schema", id: "s-proj", role: "described", target: "vessel_proj",
    description: "Extract vessel target coordinates", inputs: ["world_changed"],
    schema: { type: "object", properties: { operation: { type: "string", minLength: 1 }, path: { type: "string", minLength: 1 } } },
  }
  const CHANNEL = {
    shape: "channel", id: "ch1",
    calls: [{ pointer: { type: "llm_completion", model: "m1" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
  }
  let llmContent = "{}"
  let writes: Array<Record<string, unknown>> = []
  let discovery: Fake
  let identity: Fake
  let port: number
  let vessel: ReturnType<typeof run>

  beforeAll(async () => {
    identity = fake(() => Response.json({ success: true, data: { authenticated: true, keyId: "kid-walk" } }))
    discovery = fake((path, body) => {
      if (path !== "/resolve") return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
      const p = ((body as { pointer?: Record<string, unknown> })?.pointer ?? {}) as Record<string, unknown>
      if (p.type === "record_read" && p.shape === "shape_schema") return Response.json([PROJ_SCHEMA])
      if (p.type === "record_read" && p.shape === "shape_description") return Response.json([])
      if (p.type === "record_read" && p.shape === "requires") return Response.json([])
      if (p.type === "record_read" && p.shape === "channel") return Response.json([CHANNEL])
      if (p.type === "record_read") return Response.json([{ shape: "world_changed", id: "w1", seq: 1, role: "person", what: "check" }])
      if (p.type === "llm_completion") return Response.json({ content: llmContent, model: "m1", usage: { input_tokens: 100, output_tokens: 40, cost_usd: 0.002 } })
      if (p.type === "record_write") {
        const row = { ...(p.row as Record<string, unknown>), id: `row-${writes.length + 1}`, writer: p.writer, role: p.role }
        writes.push(row)
        return Response.json(row)
      }
      return Response.json({ error: "not found" }, { status: 404 })
    })
    port = freePort()
    vessel = run("src/index.ts", {
      DESCRIBED_PORT: String(port), DESCRIBED_VESSEL_ID: "described-env-test",
      DESCRIBED_ENDPOINT: `http://127.0.0.1:${port}`,
      DISCOVERY_URL: discovery.url, IDENTITY_VESSEL_URL: identity.url, METABOB_API_KEY: KEY,
    })
    await healthy(port)
  })

  afterAll(async () => {
    vessel?.kill()
    discovery?.stop(); identity?.stop()
  })

  const callProduce = async (content: string) => {
    writes = []
    llmContent = content
    const res = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `ApiKey ${KEY}` },
      body: JSON.stringify({ impulse: { pointer: { type: "vessel_proj", shape: "vessel_proj", via_ref: "ch1", input_refs: ["w1"], selection_ref: "sel-1", call_id: "c-1" } } }),
    })
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, writes }
  }

  test("[MUST-FAIL] declined and empty projection return 200 with zero record_write calls", async () => {
    const dec = await callProduce(JSON.stringify({ declined: "single file lookup" }))
    expect(dec.status).toBe(200)
    expect(dec.body.declined).toBe(true)
    expect(dec.body.why).toBe("single file lookup")
    expect(dec.writes.length).toBe(0)

    const emp = await callProduce(JSON.stringify({ operation: "", path: null }))
    expect(emp.status).toBe(200)
    expect(emp.body.declined).toBe(true)
    expect(emp.writes.length).toBe(0)
  })
})

describe("conditional multi-shape interpolation (shape: interpolate)", () => {
  const KEY = "interp-test-key"
  const SCHEMAS = [
    {
      shape: "shape_schema", id: "s-broad", seq: 1, role: "described", target: "broad_axis",
      description: "Old broad axis", inputs: ["world_changed"],
      schema: { type: "object", properties: { raw: { type: "string", minLength: 1 } } },
    },
    {
      shape: "shape_schema", id: "s-1", seq: 2, role: "described", target: "alpha_coord",
      description: "Extract alpha coordinate", inputs: ["world_changed"], supersedes: "broad_axis",
      schema: { type: "object", properties: { alpha_val: { type: "string", minLength: 1 } } },
    },
    {
      shape: "shape_schema", id: "s-2", seq: 3, role: "described", target: "beta_coord",
      description: "Extract beta coordinate", inputs: ["world_changed"],
      schema: { type: "object", properties: { beta_num: { type: "integer", minimum: 1 } } },
    },
    {
      shape: "shape_schema", id: "s-3", seq: 4, role: "described", target: "gamma_coord",
      description: "Extract gamma coordinate", inputs: ["world_changed"],
      schema: { type: "object", properties: { gamma_flag: { type: "boolean" } } },
    },
  ]
  const CHANNEL = {
    shape: "channel", id: "ch1",
    calls: [{ pointer: { type: "llm_completion", model: "m1" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
  }
  let llmContent = "{}"
  let lastPrompt = ""
  let writes: Array<Record<string, unknown>> = []
  let discovery: Fake
  let identity: Fake
  let port: number
  let vessel: ReturnType<typeof run>

  beforeAll(async () => {
    identity = fake(() => Response.json({ success: true, data: { authenticated: true, keyId: "kid-walk" } }))
    discovery = fake((path, body) => {
      if (path !== "/resolve") return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
      const p = ((body as { pointer?: Record<string, unknown> })?.pointer ?? {}) as Record<string, unknown>
      if (p.type === "record_read" && p.shape === "shape_schema") return Response.json(SCHEMAS)
      if (p.type === "record_read" && p.shape === "shape_description") return Response.json([])
      if (p.type === "record_read" && p.shape === "requires") return Response.json([])
      if (p.type === "record_read" && p.shape === "channel") return Response.json([CHANNEL])
      if (p.type === "record_read") return Response.json([{ shape: "world_changed", id: "w1", seq: 10, role: "person", what: "check alpha and beta" }])
      if (p.type === "llm_completion") {
        lastPrompt = String(p.prompt ?? "")
        return Response.json({ content: llmContent, model: "m1", usage: { input_tokens: 120, output_tokens: 50, cost_usd: 0.003 } })
      }
      if (p.type === "record_write") {
        const row = { ...(p.row as Record<string, unknown>), id: `row-${writes.length + 1}`, writer: p.writer, role: p.role }
        writes.push(row)
        return Response.json(row)
      }
      return Response.json({ error: "not found" }, { status: 404 })
    })
    port = freePort()
    vessel = run("src/index.ts", {
      DESCRIBED_PORT: String(port), DESCRIBED_VESSEL_ID: "described-interp-test",
      DESCRIBED_ENDPOINT: `http://127.0.0.1:${port}`,
      DISCOVERY_URL: discovery.url, IDENTITY_VESSEL_URL: identity.url, METABOB_API_KEY: KEY,
    })
    await healthy(port)
  })

  afterAll(async () => {
    vessel?.kill()
    discovery?.stop(); identity?.stop()
  })

  const callInterpolate = async (content: string, extra: Record<string, unknown> = {}) => {
    writes = []
    lastPrompt = ""
    llmContent = content
    const res = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `ApiKey ${KEY}` },
      body: JSON.stringify({
        impulse: {
          pointer: {
            type: "interpolate", shape: "interpolate", variant: "world_changed",
            via_ref: "ch1", input_refs: ["w1"], selection_ref: "sel-i", call_id: "c-i",
            ...extra,
          },
        },
      }),
    })
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, writes, prompt: lastPrompt }
  }

  test("[MUST-FAIL] emits heterogeneous shapes in 1 pass, excludes superseded schema, and writes schema_ref + zeroed spend on idx>0", async () => {
    const res = await callInterpolate(JSON.stringify({
      items: [
        { shape: "alpha_coord", alpha_val: "abc" },
        { shape: "beta_coord", beta_num: 42 },
      ],
    }))
    expect(res.status).toBe(200)
    expect(res.prompt).not.toContain("broad_axis")
    expect(res.prompt).toContain("alpha_coord")
    expect(res.prompt).toContain("beta_coord")
    expect(res.prompt).toContain("gamma_coord")
    expect(res.writes.length).toBe(2)
    expect(res.writes[0]!.shape).toBe("alpha_coord")
    expect(res.writes[0]!.alpha_val).toBe("abc")
    expect(res.writes[0]!.schema_ref).toBe("s-1")
    expect(res.writes[1]!.shape).toBe("beta_coord")
    expect(res.writes[1]!.beta_num).toBe(42)
    expect(res.writes[1]!.schema_ref).toBe("s-2")
    expect((res.writes[0]!.spend as { cost_usd?: number }).cost_usd).toBe(0.003)
    expect((res.writes[1]!.spend as { cost_usd?: number }).cost_usd).toBe(0)
  })

  test("[MUST-FAIL] declines cleanly on 0 realized items and refuses unknown/superseded or invalid target shape items", async () => {
    const dec = await callInterpolate(JSON.stringify({ declined: "off axis" }))
    expect(dec.status).toBe(200)
    expect(dec.body.declined).toBe(true)
    expect(dec.writes.length).toBe(0)

    const badSup = await callInterpolate(JSON.stringify({ items: [{ shape: "broad_axis", raw: "x" }] }))
    expect(badSup.status).toBe(422)
    expect(badSup.writes.length).toBe(0)

    const badVal = await callInterpolate(JSON.stringify({ items: [{ shape: "beta_coord", beta_num: "not-an-int" }] }))
    expect(badVal.status).toBe(422)
    expect(badVal.writes.length).toBe(0)
  })
})

describe("scale hardening: produce/interpolate negative-lift + 8-cap and bounded resolve socket timeout", () => {
  test("[MUST-FAIL] interpolate excludes negative-lift schemas, caps at 8 per input shape, and setResolveMs aborts hung llm_completion with 504 unserved", async () => {
    const KEY = "scale-hardening-key"
    Object.assign(process.env, {
      DESCRIBED_VESSEL_ID: "described-scale-test",
      DESCRIBED_PORT: "8599",
      DESCRIBED_ENDPOINT: "http://127.0.0.1:8599",
      DISCOVERY_URL: "http://127.0.0.1:8199",
      IDENTITY_VESSEL_URL: "http://127.0.0.1:8198",
      METABOB_API_KEY: KEY,
    })
    const { produce, setResolveMs } = await import("../src/produce")
    const { KEY: activeKey } = await import("../src/config")
    const schemas = [
      { shape: "shape_schema", id: "s-bad", seq: 1, role: "described", target: "bad_neg_lift", description: "loser", inputs: ["world_changed"], schema: { type: "object", properties: { v: { type: "string" } } } },
      ...Array.from({ length: 12 }, (_, i) => ({
        shape: "shape_schema", id: `s-ok-${i}`, seq: 10 + i, role: "described", target: `coord_${String(i).padStart(2, "0")}`,
        description: `coord ${i}`, inputs: ["world_changed"], schema: { type: "object", properties: { v: { type: "string" } } },
      })),
    ]
    const ch = { shape: "channel", id: "ch1", calls: [{ pointer: { type: "llm_completion", model: "m1" }, input_field: "prompt", output_field: "content", producer_field: "model" }] }
    const ask = { shape: "world_changed", id: "w1", seq: 100, role: "person", what: "test" }
    let capturedPrompt = ""
    let hangLlm = false
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const p = (JSON.parse(String(init?.body ?? "{}")) as { pointer?: Record<string, unknown> }).pointer ?? {}
      if (p.type === "record_read" && p.shape === "shape_schema") return Response.json(schemas)
      if (p.type === "record_read" && p.shape === "channel") return Response.json([ch])
      if (p.type === "record_read" && p.shape === "requires") return Response.json([])
      if (p.type === "record_read") return Response.json([ask])
      if (p.type === "posterior") {
        const cells = (p.cells as string[]) ?? []
        return Response.json({
          at_seq: 100,
          posts: cells.map((c) => c === "schema/bad_neg_lift" ? { cell: c, alpha: 1.2, beta: 7.8, from: "cell" } : { cell: c, alpha: 1, beta: 1, from: "none" }),
        })
      }
      if (p.type === "llm_completion") {
        capturedPrompt = String(p.prompt ?? "")
        if (hangLlm) {
          return await new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener("abort", () => rej(init.signal?.reason ?? new Error("aborted")), { once: true })
          })
        }
        return Response.json({ content: JSON.stringify({ declined: "none" }), model: "m1" })
      }
      return Response.json({ ok: true })
    }) as unknown as typeof fetch

    try {
      const mkReq = () => new Request("http://127.0.0.1:8599/v2/impulses/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `ApiKey ${activeKey}` },
        body: JSON.stringify({ impulse: { pointer: { type: "interpolate", shape: "interpolate", variant: "world_changed", via_ref: "ch1", input_refs: ["w1"], selection_ref: "sel-1", call_id: "c-1" } } }),
      })
      const r1 = await produce(mkReq())
      expect(r1.status).toBe(200)
      const parsed = JSON.parse(capturedPrompt) as { target_schemas: Array<{ shape: string }> }
      expect(parsed.target_schemas.length).toBe(8)
      expect(parsed.target_schemas.some((s) => s.shape === "bad_neg_lift")).toBe(false)
      expect(parsed.target_schemas.some((s) => s.shape === "coord_11")).toBe(true)

      hangLlm = true
      setResolveMs(60)
      const t0 = performance.now()
      const r2 = await produce(mkReq())
      const elapsed = performance.now() - t0
      expect(r2.status).toBe(504)
      expect(elapsed).toBeLessThan(1000)
      const b2 = (await r2.json()) as { failure?: { status?: number; unserved?: string } }
      expect(b2.failure?.status).toBe(504)
      expect(b2.failure?.unserved).toBe("llm_completion")
    } finally {
      setResolveMs(330_000)
      globalThis.fetch = origFetch
    }
  })
})
