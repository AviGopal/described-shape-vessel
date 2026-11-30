// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { shapeIn, unseenIn, shownIn, seqsToIds, dropUnshown, nonConstitutionalTargetIn } from "../src/check"

const arraySchema = (props: Record<string, unknown>): unknown =>
  Object.assign(["not", "an", "object"], props)

describe("array-object schema guard", () => {
  test("[MUST-FAIL] an array carrying shape rules is rejected instead of read as a Record", () => {
    const reads = [{ type: "shapeDescriptions", answer: { content: { shape_inputs: { bounded_shell: {} } } } }]
    const shapeInArr = arraySchema({ "x-shape-in": { read: "shapeDescriptions", keys_of: "content.shape_inputs" } })
    expect(shapeIn(shapeInArr, "git_commit", reads)).toEqual([])

    const shownArr = arraySchema({ "x-shown": true })
    expect(unseenIn(shownArr, "row-id", new Set<string>())).toEqual([])
    expect(shownIn(shownArr, "row-id", new Set<string>())).toEqual([])
    expect(seqsToIds(shownArr, "5", new Map([["5", "id-5"]]))).toBe("5")
    expect(dropUnshown(arraySchema({ "x-shown": "drop" }), "stray-id", new Set<string>())).toBe("stray-id")
    expect(nonConstitutionalTargetIn(arraySchema({ "x-non-constitutional-target": true }), { target: "request" })).toEqual([])
  })

  test("[GUARD] plain array schemas stay no-ops", () => {
    const arrSchema = ["not", "an", "object"]
    expect(shapeIn(arrSchema, "foo", [])).toEqual([])
    expect(unseenIn(arrSchema, "foo", new Set<string>())).toEqual([])
    expect(shownIn(arrSchema, "foo", new Set<string>())).toEqual([])
    expect(seqsToIds(arrSchema, { a: "1" }, new Map())).toEqual({ a: "1" })
    expect(dropUnshown(arrSchema, "foo", new Set<string>())).toBe("foo")
    expect(nonConstitutionalTargetIn(arrSchema, { target: "test" })).toEqual([])
  })
})
