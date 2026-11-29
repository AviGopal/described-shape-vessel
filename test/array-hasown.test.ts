// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { shapeIn } from "../src/check"

describe("shapeIn array-hasown guard", () => {
  test("[MUST-FAIL] rejects array indices and length property when keys is an array", () => {
    const schema = {
      "x-shape-in": {
        read: "shapeDescriptions",
        keys_of: "content.shape_inputs",
      },
    }
    const reads = [
      {
        type: "shapeDescriptions",
        answer: {
          content: {
            shape_inputs: ["bounded_shell", "git_commit"],
          },
        },
      },
    ]

    expect(shapeIn(schema, "length", reads)).toEqual([
      '/ "length" is not in shapeDescriptions.content.shape_inputs',
    ])
    expect(shapeIn(schema, "0", reads)).toEqual([
      '/ "0" is not in shapeDescriptions.content.shape_inputs',
    ])
    expect(shapeIn(schema, "bounded_shell", reads)).toEqual([
      '/ "bounded_shell" is not in shapeDescriptions.content.shape_inputs',
    ])
  })

  test("[GUARD] accepts valid keys when keys is a record object", () => {
    const schema = {
      "x-shape-in": {
        read: "shapeDescriptions",
        keys_of: "content.shape_inputs",
      },
    }
    const reads = [
      {
        type: "shapeDescriptions",
        answer: {
          content: {
            shape_inputs: {
              bounded_shell: {},
              git_commit: {},
            },
          },
        },
      },
    ]

    expect(shapeIn(schema, "bounded_shell", reads)).toEqual([])
    expect(shapeIn(schema, "git_commit", reads)).toEqual([])
    expect(shapeIn(schema, "non_existent", reads)).toEqual([
      '/ "non_existent" is not in shapeDescriptions.content.shape_inputs',
    ])
  })
})
