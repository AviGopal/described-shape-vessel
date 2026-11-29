// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { check, shapeIn } from "../src/check"

describe("A4 ephemeral Floor request.calls validation", () => {
  const requestSchema = {
    type: "object",
    properties: {
      pointer: { type: "object" },
      calls: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        items: {
          type: "object",
          required: ["shape", "pointer"],
          properties: {
            shape: { type: "string", "x-shape-in": { read: "shapeDescriptions", keys_of: "shape_inputs" } },
            pointer: { type: "object" },
          },
        },
      },
      uses: { type: "array", items: { type: "string" } },
    },
  }
  const reads = [{
    type: "shapeDescriptions",
    answer: { shape_inputs: { fs_read: {}, fs_edit: {}, git_commit: {}, git_diff: {} } },
  }]

  test("[MUST-FAIL] accepts served multi-step request.calls with placeholder dataflow and rejects unserved step shapes", () => {
    const valid = {
      calls: [
        { shape: "fs_edit", pointer: { path: "/walk-trees/lt-1/src/a.ts", old_string: "a", new_string: "b" } },
        { shape: "git_commit", pointer: { cwd: "{{ calls.0.output.cwd }}", message: "fix" } },
        { shape: "git_diff", pointer: { cwd: "{{ calls.1.output.cwd }}" } },
      ],
      uses: ["row-1"],
    }
    expect(check(requestSchema, valid).ok).toBe(true)
    expect(shapeIn(requestSchema, valid, reads)).toEqual([])

    const unserved = {
      calls: [
        { shape: "fs_edit", pointer: { path: "/walk-trees/lt-1/src/a.ts", old_string: "a", new_string: "b" } },
        { shape: "invented_tool", pointer: {} },
      ],
    }
    expect(check(requestSchema, unserved).ok).toBe(true)
    const errs = shapeIn(requestSchema, unserved, reads)
    expect(errs.length).toBe(1)
    expect(errs[0]).toContain("invented_tool")
  })
})
