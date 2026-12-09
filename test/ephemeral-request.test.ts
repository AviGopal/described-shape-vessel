// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { check } from "../src/check"

describe("Single-pointer request & supersedes shape_schema validation", () => {
  const requestSchema = {
    type: "object",
    anyOf: [{ required: ["pointer"] }, { required: ["none"] }],
    properties: {
      pointer: {
        type: "object",
        required: ["type"],
        properties: { type: { type: "string", minLength: 1 } },
        additionalProperties: true,
      },
      none: { type: "string", minLength: 1 },
      uses: { type: "array", items: { type: "string" } },
    },
  }

  test("[MUST-FAIL] accepts single atomic pointer or none and rejects multi-step calls without pointer", () => {
    expect(check(requestSchema, { pointer: { type: "fs_read", path: "/a" }, uses: ["row-1"] }).ok).toBe(true)
    expect(check(requestSchema, { none: "already observed", uses: ["row-1"] }).ok).toBe(true)
    expect(check(requestSchema, { calls: [{ shape: "fs_read", pointer: { path: "/a" } }] }).ok).toBe(false)
  })

  test("[MUST-FAIL] validates optional supersedes on x-non-constitutional-target schemas", () => {
    const meta = {
      type: "object",
      "x-non-constitutional-target": true,
      required: ["target", "description", "schema", "inputs"],
      properties: {
        target: { type: "string" },
        description: { type: "string" },
        schema: { type: "object" },
        inputs: { type: "array", minItems: 1 },
        supersedes: { type: "string" },
      },
    }
    const base = {
      target: "narrow_target",
      description: "Extract narrower coordinate",
      inputs: ["world_changed"],
      schema: { type: "object", properties: { coord: { type: "string", minLength: 1 } } },
    }
    expect(check(meta, { ...base, supersedes: "broad_target" }).ok).toBe(true)
    expect(check(meta, { ...base, supersedes: "request" }).ok).toBe(false)
    expect(check(meta, { ...base, target: "interpolate" }).ok).toBe(false)
  })
})
