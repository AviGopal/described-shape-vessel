// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { shapeIn, unseenIn, shownIn, seqsToIds, dropUnshown, nonConstitutionalTargetIn } from "../src/check"

describe("array-object schema guard", () => {
  test("[MUST-FAIL] rejects array schema without treating array as plain object", () => {
    const arrSchema = ["not", "an", "object"]
    expect(shapeIn(arrSchema, "foo", [])).toEqual([])
    expect(unseenIn(arrSchema, "foo", new Set())).toEqual([])
    expect(shownIn(arrSchema, "foo", new Set())).toEqual([])
    expect(seqsToIds(arrSchema, { a: "1" }, new Map())).toEqual({ a: "1" })
    expect(dropUnshown(arrSchema, "foo", new Set())).toEqual("foo")
    expect(nonConstitutionalTargetIn(arrSchema, { target: "test" })).toEqual([])
  })
})
