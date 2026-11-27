// SPDX-License-Identifier: MIT
// A request asked for with a scope (the call its pointer makes, and the fields the walk bound from the root's newest row)
// is shown that scope as the ask's own fact, and an answer outside it is refused (refused "scope"); an answer with no
// pointer (a decline, none) declines it, as on any request. An ask with no scope is produced as before.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

const NODE_KEY = "node-key-for-test"
const CWD = "/workspace/git/walk-trees/demo"

// a request's schema as the owner's seed writes it: the next call (pointer), or a decline (none), and the rows it uses,
// each a row shown or dropped
const SCHEMA = {
  shape: "shape_schema", id: "s-req", target: "request", description: "a call the walk makes next", inputs: ["fileEditResult"], context: ["hop"],
  schema: {
    type: "object",
    anyOf: [{ required: ["pointer"] }, { required: ["none"] }],
    properties: {
      pointer: { type: "object", required: ["type"], properties: { type: { type: "string", minLength: 1 } } },
      none: { type: "string", minLength: 1 },
      uses: { type: "array", items: { type: "string", "x-shown": "drop" } },
    },
  },
}
const CHANNEL = {
  shape: "channel", id: "ch1",
  calls: [{ pointer: { type: "llm_completion", model: "model-asked" }, input_field: "prompt", output_field: "content", producer_field: "model" }],
}
// the root's newest made row, an edit in the root's clone
const EDIT = { shape: "fileEditResult", id: "e1", seq: 40, role: "walk", call_id: "c-edit", cwd: CWD, path: "src/a.ts" }
const INPUTS = [EDIT, { shape: "hop", id: "h1", role: "walk", phase: "ended", call_id: "c-edit" }]

let answer: Record<string, unknown> = {}
let prompts: string[] = []
let discovery: Fake
let identity: Fake
let port: number
let vessel: ReturnType<typeof run>

const resolve = (p: Record<string, any>): Response => {
  if (p.type === "record_read" && p.shape === "shape_schema") return Response.json([SCHEMA])
  if (p.type === "record_read" && p.shape === "requires") return Response.json([])
  if (p.type === "record_read" && p.shape === "channel") return Response.json((p.ids as string[]).includes(CHANNEL.id) ? [CHANNEL] : [])
  if (p.type === "record_read") return Response.json(INPUTS.filter((r) => (p.ids as string[]).includes(r.id)))
  if (p.type === "llm_completion") { prompts.push(String(p.prompt)); return Response.json({ content: JSON.stringify(answer), model: "model-served" }) }
  if (p.type === "record_write") return Response.json({ ...p.row, id: "row-1", writer: p.writer, role: p.role })
  return Response.json({ error: "Not found" }, { status: 404 })
}

// the ask as the walk sends it: a produce of a request through a channel, over the root's rows
const ask = async (more: Record<string, unknown> = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
    body: JSON.stringify({ impulse: { pointer: { type: "request", shape: "request", via_ref: "ch1", input_refs: ["e1", "h1"], selection_ref: "sel-1", call_id: "call-1", ...more } } }),
  })
  return { status: r.status, body: (await r.json()) as any }
}
const SCOPE = { call: "git_commit", bound: { cwd: CWD } }

beforeAll(async () => {
  discovery = fake((path, body) => path === "/resolve" ? resolve(body.pointer) : Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true }))
  identity = fake(() => Response.json({ success: false }, { status: 401 }))
  port = freePort()
  vessel = run("src/index.ts", {
    DESCRIBED_VESSEL_ID: "described-test", DESCRIBED_PORT: String(port), DISCOVERY_URL: discovery.url,
    DESCRIBED_ENDPOINT: `http://127.0.0.1:${port}`, IDENTITY_VESSEL_URL: identity.url, METABOB_API_KEY: NODE_KEY,
  })
  await healthy(port)
  await until(() => discovery.seen.some((s) => s.path === "/register"), "/register")
})

afterAll(() => {
  vessel?.kill()
  discovery?.stop()
  identity?.stop()
})

describe("a request asked for with a scope", () => {
  test("[MUST-FAIL] an answer whose pointer calls another call is refused, refused scope", async () => {
    answer = { pointer: { type: "git_diff", cwd: CWD }, uses: ["e1"] }
    const r = await ask({ scope: SCOPE })
    expect(r.status).toBe(422)
    expect(r.body.failure.refused).toBe("scope")
    expect(r.body.failure.body).toContain("this request calls git_commit")
  })

  test("[MUST-FAIL] the call asked for, with a bound field changed, is refused, refused scope", async () => {
    answer = { pointer: { type: "git_commit", cwd: "/workspace/git/walk-trees/other", message: "edit a.ts" }, uses: ["e1"] }
    const r = await ask({ scope: SCOPE })
    expect(r.status).toBe(422)
    expect(r.body.failure.refused).toBe("scope")
    expect(r.body.failure.body).toContain("pointer cwd")
  })

  test("[MUST-FAIL] a bound value is compared as written: the number 40 is not the string \"40\", nor true \"true\"", async () => {
    answer = { pointer: { type: "git_commit", cwd: CWD, line: "40", staged: "true" }, uses: ["e1"] }
    const r = await ask({ scope: { call: "git_commit", bound: { cwd: CWD, line: 40 } } })
    expect(r.status).toBe(422)
    expect(r.body.failure.refused).toBe("scope")
    const t = await ask({ scope: { call: "git_commit", bound: { cwd: CWD, staged: true } } })
    expect(t.status).toBe(422)
    expect(t.body.failure.refused).toBe("scope")
    answer = { pointer: { type: "git_commit", cwd: CWD, line: 40, staged: true }, uses: ["e1"] }
    expect((await ask({ scope: { call: "git_commit", bound: { cwd: CWD, line: 40, staged: true } } })).status).toBe(200)
  })

  test("[MUST-FAIL] a bound field left out is refused: the walk set it, so the answer holds it", async () => {
    answer = { pointer: { type: "git_commit", message: "edit a.ts" }, uses: ["e1"] }
    const r = await ask({ scope: SCOPE })
    expect(r.status).toBe(422)
    expect(r.body.failure.refused).toBe("scope")
  })

  test("[MUST-FAIL] with nothing bound, the call is still the scope's: another call is refused", async () => {
    answer = { pointer: { type: "git_diff" }, uses: ["e1"] }
    const r = await ask({ scope: { call: "git_commit", bound: {} } })
    expect(r.status).toBe(422)
    expect(r.body.failure.refused).toBe("scope")
  })

  test("[GUARD] a decline (none, no pointer) declines the call, as on any request: written, not refused", async () => {
    answer = { none: "the edit is not one to commit", uses: ["e1"] }
    const r = await ask({ scope: SCOPE })
    expect(r.status).toBe(200)
    expect(r.body.pointer).toBeUndefined()
    expect(r.body.none).toBe("the edit is not one to commit")
  })

  test("[MUST-FAIL] a pointer beside none is held to the scope: another call is refused, refused scope", async () => {
    answer = { none: "nothing to commit", pointer: { type: "git_diff", cwd: CWD }, uses: ["e1"] }
    const r = await ask({ scope: SCOPE })
    expect(r.status).toBe(422)
    expect(r.body.failure.refused).toBe("scope")
  })

  test("[GUARD] the call asked for, bound fields as set, and fields the walk did not bind: written as answered", async () => {
    answer = { pointer: { type: "git_commit", cwd: CWD, message: "edit a.ts" }, uses: ["e1"] }
    const r = await ask({ scope: SCOPE })
    expect(r.status).toBe(200)
    expect(r.body.pointer).toEqual({ type: "git_commit", cwd: CWD, message: "edit a.ts" })
  })

  test("[MUST-FAIL] the row written carries the scope it was asked under, a decline's too, and never one the model wrote", async () => {
    answer = { pointer: { type: "git_commit", cwd: CWD, message: "m" }, scope: { call: "git_push", bound: {} } }
    expect((await ask({ scope: SCOPE })).body.scope).toEqual(SCOPE)
    answer = { none: "not one to commit", scope: { call: "git_push", bound: {} } }
    expect((await ask({ scope: SCOPE })).body.scope).toEqual(SCOPE)
  })

  test("[MUST-FAIL] an unscoped ask's row carries no scope, though the model wrote one", async () => {
    answer = { pointer: { type: "git_diff", cwd: CWD }, scope: { call: "git_diff", bound: { cwd: CWD } } }
    const r = await ask()
    expect(r.status).toBe(200)
    expect(r.body.scope).toBeUndefined()
  })

  test("[GUARD] a scoped answer's uses naming no row shown are dropped, as on any request", async () => {
    answer = { pointer: { type: "git_commit", cwd: CWD, message: "edit a.ts" }, uses: ["e1", "not-shown"] }
    const r = await ask({ scope: SCOPE })
    expect(r.status).toBe(200)
    expect(r.body.uses).toEqual(["e1"])
    expect(r.body.shown_dropped).toEqual([{ at: "/uses/1", value: "not-shown" }])
  })

  test("[GUARD] the prompt states the scope as the ask's fact: the call and each field set", async () => {
    prompts = []
    answer = { pointer: { type: "git_commit", cwd: CWD, message: "m" } }
    await ask({ scope: SCOPE })
    expect(JSON.parse(prompts[0]).scope).toBe(`this request calls git_commit; these fields of its pointer are set: cwd = ${JSON.stringify(CWD)}`)
  })

  test("[GUARD] an ask with no scope: the prompt is the scoped one less its scope line, and any call is written", async () => {
    prompts = []
    answer = { pointer: { type: "git_diff", cwd: CWD } }
    const plain = await ask()
    await ask({ scope: SCOPE })
    expect(plain.status).toBe(200)
    const [unscoped, scoped] = prompts
    expect(JSON.parse(unscoped).scope).toBeUndefined()
    const { scope: _s, ...rest } = JSON.parse(scoped)
    expect(unscoped).toBe(JSON.stringify(rest))
  })

  test("[GUARD] a scope naming no call, or bound fields that are not an object of strings, numbers or booleans, is refused before any producer is asked", async () => {
    prompts = []
    answer = { pointer: { type: "git_commit", cwd: CWD } }
    for (const scope of [{ bound: { cwd: CWD } }, { call: "", bound: {} }, { call: "git_commit", bound: ["cwd"] }, "git_commit",
      { call: "git_commit", bound: { cwd: { at: CWD } } }, { call: "git_commit", bound: { cwd: null } }]) {
      const r = await ask({ scope })
      expect(r.status).toBe(422)
      expect(r.body.failure.refused).toBeUndefined()
    }
    expect(prompts).toEqual([])
  })
})
