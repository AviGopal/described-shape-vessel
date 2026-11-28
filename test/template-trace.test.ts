// SPDX-License-Identifier: MIT
// Wave 9D tests for trace-factorized activity_template validation (x-template-trace) and retired requires filtering.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { templateTraceIn } from "../src/check"
import { type Fake, fake, freePort, healthy, run, until } from "./harness"

type Row = Record<string, any>

const SHAPE_DESC = {
  content: {
    shape_descriptions: {
      git_commit: "commit changes",
      git_diff: "diff tree",
      fs_read: "read file",
      activity_template: "compose calls",
    },
    shape_answers: {
      git_commit: "gitCommitResult",
      git_diff: "gitDiff",
      fs_read: "fileText",
    },
    shape_consumes: {
      git_commit: [
        { shape: "gitWorktree", binds: { cwd: "cwd" } },
        { shape: "fileEditResult", binds: { cwd: "cwd" } },
      ],
      git_diff: [{ shape: "gitCommitResult", binds: { cwd: "cwd" } }],
      fs_read: [{ shape: "gitWorktree", binds: { cwd: "cwd" } }],
    },
  },
}

const READS = [{ type: "shapeDescriptions", answer: SHAPE_DESC }]

const TRACE_SCHEMA = {
  type: "object",
  "x-template-trace": { read: "shapeDescriptions" },
  required: ["sig", "calls"],
  properties: {
    sig: { type: "object", required: ["in", "out"] },
    calls: { type: "array", minItems: 1 },
  },
}

const BASE_ALL: Row[] = [
  { id: "r0", shape: "gitWorktree", seq: 1, cwd: "/tmp/ignored" },
  { id: "h1s", shape: "hop", phase: "started", seq: 2, call_id: "c1", pointer_type: "git_commit" },
  { id: "h1e", shape: "hop", phase: "ended", seq: 3, call_id: "c1" },
  { id: "h2s", shape: "hop", phase: "started", seq: 4, call_id: "c2", pointer_type: "git_diff" },
  { id: "h2e", shape: "hop", phase: "ended", seq: 5, call_id: "c2" },
  { id: "h3s", shape: "hop", phase: "started", seq: 6, call_id: "c3", template_ref: "tmpl-prev" },
  { id: "h3e", shape: "hop", phase: "ended", seq: 7, call_id: "c3", template_ref: "tmpl-prev" },
]

const BASE_REQS: Row[] = [
  { shape: "requires", role: "owner", seq: 1, for: "git_diff", needs: "gitCommitResult", group: "committed" },
  { shape: "requires", role: "owner", seq: 2, for: "fs_read", needs: "change_wanted" },
]

describe("templateTraceIn", () => {
  test("returns [] when x-template-trace is absent", () => {
    const errs = templateTraceIn({ type: "object" }, { sig: { in: ["bad"], out: ["bad"] }, calls: [{ shape: "fs_read" }] }, [], [], READS)
    expect(errs).toEqual([])
  })

  test("[MUST-FAIL] accepts valid trace-factorized template matching ended hops, data shapes, prerequisites and placeholders", () => {
    const body = {
      sig: { in: ["gitWorktree"], out: ["gitCommitResult", "gitDiff"] },
      calls: [
        { shape: "git_commit", pointer: { type: "git_commit", cwd: "{{ sig.in[0].cwd }}", message: "fix" } },
        { shape: "git_diff", pointer: { type: "git_diff", cwd: "{{ sig.in.0.cwd }}", ref: "{{ calls[0].output.commit }}", fmt: "{{.State.Running}}" } },
      ],
    }
    expect(templateTraceIn(TRACE_SCHEMA, body, BASE_ALL, BASE_REQS, READS)).toEqual([])
  })

  test("[MUST-FAIL] check (a): rejects calls not appearing in order among ended hops, and accepts template_ref as activity_template", () => {
    const outOfOrder = {
      sig: { in: ["gitWorktree"], out: ["gitDiff", "gitCommitResult"] },
      calls: [
        { shape: "git_diff", pointer: { type: "git_diff", cwd: "{{ sig.in[0].cwd }}" } },
        { shape: "git_commit", pointer: { type: "git_commit", cwd: "{{ sig.in[0].cwd }}" } },
      ],
    }
    const errs = templateTraceIn(TRACE_SCHEMA, outOfOrder, BASE_ALL, BASE_REQS, READS)
    expect(errs.some((e) => e.includes("does not appear in order in ended hops"))).toBe(true)

    const unendedOnly = BASE_ALL.filter((r) => r.id !== "h2e")
    const missingEnded = {
      sig: { in: ["gitWorktree"], out: ["gitCommitResult", "gitDiff"] },
      calls: [{ shape: "git_commit" }, { shape: "git_diff" }],
    }
    expect(templateTraceIn(TRACE_SCHEMA, missingEnded, unendedOnly, BASE_REQS, READS).length).toBeGreaterThan(0)

    const composed = {
      sig: { in: ["gitWorktree"], out: ["gitCommitResult"] },
      calls: [
        { shape: "git_commit", pointer: { cwd: "{{ sig.in[0].cwd }}" } },
        { shape: "activity_template", pointer: { cwd: "{{ sig.in[0].cwd }}" } },
      ],
    }
    expect(templateTraceIn(TRACE_SCHEMA, composed, BASE_ALL, BASE_REQS, READS)).toEqual([])
  })

  test("[MUST-FAIL] check (b): rejects hex IDs, move kinds, empty strings, unknown shapes, and unproduced sig.out", () => {
    const body = {
      sig: {
        in: ["0123456789abcdef", "call/run_command", ""],
        out: ["produce/request", "gitDiff"],
      },
      calls: [{ shape: "git_commit", pointer: { cwd: "{{ sig.in[0].cwd }}" } }],
    }
    const errs = templateTraceIn(TRACE_SCHEMA, body, BASE_ALL, BASE_REQS, READS)
    expect(errs.some((e) => e.includes("/sig/in/0"))).toBe(true)
    expect(errs.some((e) => e.includes("/sig/in/1"))).toBe(true)
    expect(errs.some((e) => e.includes("/sig/in/2"))).toBe(true)
    expect(errs.some((e) => e.includes("/sig/out/0"))).toBe(true)
    expect(errs.some((e) => e.includes("/sig/out/1") && e.includes("not produced"))).toBe(true)
  })

  test("[MUST-FAIL] check (c): rejects missing data prerequisites (ungrouped and grouped), skips root gates, and allows sig.in or earlier step outputs", () => {
    const missingSigIn = {
      sig: { in: [], out: ["gitCommitResult"] },
      calls: [{ shape: "git_commit", pointer: {} }],
    }
    expect(templateTraceIn(TRACE_SCHEMA, missingSigIn, BASE_ALL, BASE_REQS, READS).some((e) => e.includes("gitWorktree"))).toBe(true)

    const missingCommittedGroup = {
      sig: { in: ["gitWorktree"], out: ["gitDiff"] },
      calls: [{ shape: "git_diff", pointer: { cwd: "{{ sig.in[0].cwd }}" } }],
    }
    const diffErrs = templateTraceIn(TRACE_SCHEMA, missingCommittedGroup, BASE_ALL, BASE_REQS, READS)
    expect(diffErrs.some((e) => e.includes("gitCommitResult"))).toBe(true)
    expect(diffErrs.some((e) => e.includes("committed"))).toBe(true)

    const fsAll: Row[] = [
      ...BASE_ALL,
      { id: "h4s", shape: "hop", phase: "started", seq: 8, call_id: "c4", pointer_type: "fs_read" },
      { id: "h4e", shape: "hop", phase: "ended", seq: 9, call_id: "c4" },
    ]
    const rootGateAllowed = {
      sig: { in: ["gitWorktree"], out: ["fileText"] },
      calls: [{ shape: "fs_read", pointer: { cwd: "{{ sig.in[0].cwd }}" } }],
    }
    expect(templateTraceIn(TRACE_SCHEMA, rootGateAllowed, fsAll, BASE_REQS, READS)).toEqual([])

    const reqsWithStab: Row[] = [
      ...BASE_REQS,
      { shape: "requires", role: "owner", seq: 3, for: "activity_template", needs: "stability", where: { keeps_up: true } },
    ]
    const nestedStab = {
      sig: { in: ["gitWorktree"], out: ["gitCommitResult"] },
      calls: [
        { shape: "git_commit", pointer: { cwd: "{{ sig.in[0].cwd }}", message: "fix" } },
        { shape: "activity_template", pointer: { template_ref: "tmpl-prev" } },
      ],
    }
    expect(templateTraceIn(TRACE_SCHEMA, nestedStab, BASE_ALL, reqsWithStab, READS)).toEqual([])
  })

  test("[MUST-FAIL] check (d): rejects /walk-trees/, /tmp/, out-of-bounds sig.in, backward/self calls.n.output, and malformed placeholders", () => {
    const badPointers = [
      { cwd: "/var/lib/substrate/walk-trees/abc" },
      { cwd: "/tmp/scratch-repo" },
      { cwd: "{{ sig.in[1].cwd }}" },
      { ref: "{{ calls.0.output.hash }}" },
      { ref: "{{ calls.1.output.hash }}" },
      { ref: "{{ unknown.placeholder }}" },
      { ref: "{{ sig.in[0].cwd" },
    ]
    for (const pointer of badPointers) {
      const body = {
        sig: { in: ["gitWorktree"], out: ["gitCommitResult"] },
        calls: [{ shape: "git_commit", pointer }],
      }
      const errs = templateTraceIn(TRACE_SCHEMA, body, BASE_ALL, BASE_REQS, READS)
      expect(errs.length).toBeGreaterThan(0)
    }
  })
})

describe("produce with x-template-trace and retired requires", () => {
  const NODE_KEY = "node-key-wave9d-test"
  let schemas: Row[] = []
  let channels: Row[] = []
  let storeRows: Row[] = []
  let requiresRows: Row[] = []
  let llmContent = ""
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
    if (p.type === "shapeDescriptions") return Response.json(SHAPE_DESC)
    if (p.type === "llm_completion") return Response.json({ content: llmContent, model: "model-served" })
    if (p.type === "record_write") return Response.json({ ...p.row, id: "row-written", writer: p.writer, role: p.role })
    return Response.json({ error: "Not found" }, { status: 404 })
  }

  const callProduce = async (inputIds: string[]) => {
    const r = await fetch(`http://127.0.0.1:${port}/v2/impulses/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `ApiKey ${NODE_KEY}` },
      body: JSON.stringify({
        impulse: {
          pointer: {
            type: "activity_template",
            shape: "activity_template",
            via_ref: "ch1",
            input_refs: inputIds,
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
      shape: "shape_schema", id: "s1", target: "activity_template", description: "template",
      inputs: ["world_changed"], context: ["hop", "gitWorktree"], reads: [{ type: "shapeDescriptions" }],
      schema: {
        type: "object",
        "x-template-trace": { read: "shapeDescriptions" },
        required: ["sig", "calls"],
        properties: {
          sig: { type: "object", required: ["in", "out"], properties: { in: { type: "array" }, out: { type: "array" } } },
          calls: {
            type: "array", minItems: 1,
            items: {
              type: "object", required: ["shape"],
              properties: {
                shape: { type: "string", "x-shape-in": { read: "shapeDescriptions", keys_of: "content.shape_descriptions", also: ["activity_template"] } },
                pointer: { type: "object" },
              },
            },
          },
        },
      },
    }]
    discovery = fake((path, body) => {
      if (path === "/resolve") return resolve(body.pointer)
      return Response.json(path === "/heartbeat" ? { nextHeartbeatMs: 600000 } : { ok: true })
    })
    identity = fake(() => Response.json({ success: false }, { status: 401 }))
    port = freePort()
    vessel = run("src/index.ts", {
      DESCRIBED_VESSEL_ID: "described-wave9d-test",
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
    // Simulate historical requires row followed by newer retired: true row withdrawing gitWorktree for git_diff.
    requiresRows = [
      { id: "req-1", shape: "requires", role: "owner", seq: 1, for: "git_diff", needs: "gitCommitResult", group: "committed" },
      { id: "req-2", shape: "requires", role: "owner", seq: 2, for: "git_diff", needs: "gitWorktree", group: "committed" },
      { id: "req-3", shape: "requires", role: "owner", seq: 3, for: "git_diff", needs: "gitWorktree", retired: true },
    ]
    storeRows = [
      { id: "w1", shape: "world_changed", seq: 1, what: "fix" },
      { id: "sel-1", shape: "selection", seq: 100, root: "w1" },
      { id: "wt1", shape: "gitWorktree", seq: 2, root: "w1", input_refs: ["w1"], cwd: "/var/tmp/repo" },
      { id: "h1s", shape: "hop", phase: "started", seq: 3, root: "w1", input_refs: ["w1"], call_id: "c1", pointer_type: "git_commit" },
      { id: "h1e", shape: "hop", phase: "ended", seq: 4, root: "w1", input_refs: ["w1"], call_id: "c1" },
      { id: "h2s", shape: "hop", phase: "started", seq: 5, root: "w1", input_refs: ["w1"], call_id: "c2", pointer_type: "git_diff" },
      { id: "h2e", shape: "hop", phase: "ended", seq: 6, root: "w1", input_refs: ["w1"], call_id: "c2" },
    ]
  })

  test("[MUST-FAIL] retired requires row cannot satisfy git_diff committed group; adding git_commit succeeds", async () => {
    llmContent = JSON.stringify({
      sig: { in: ["gitWorktree"], out: ["gitDiff"] },
      calls: [{ shape: "git_diff", pointer: { type: "git_diff", cwd: "{{ sig.in[0].cwd }}" } }],
    })
    const refused = await callProduce(["w1", "wt1", "h1s", "h1e", "h2s", "h2e"])
    expect(refused.status).toBe(422)
    expect(String(refused.body?.failure?.body ?? "")).toContain("committed")

    llmContent = JSON.stringify({
      sig: { in: ["gitWorktree"], out: ["gitCommitResult", "gitDiff"] },
      calls: [
        { shape: "git_commit", pointer: { type: "git_commit", cwd: "{{ sig.in[0].cwd }}" } },
        { shape: "git_diff", pointer: { type: "git_diff", cwd: "{{ sig.in[0].cwd }}" } },
      ],
    })
    const ok = await callProduce(["w1", "wt1", "h1s", "h1e", "h2s", "h2e"])
    expect(ok.status).toBe(200)
  })
})
