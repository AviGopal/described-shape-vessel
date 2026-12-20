// SPDX-License-Identifier: MIT
import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { check } from "../src/check"

const BANNED = ["READABLE_KEYS", "GRAD_SHAPE_RE", "matchedGradShape", "diffShapesByTree", "STATEFUL_CALL_SHAPES", "prior_episode_steps", "episode_requests", "cut_tails", "stripViewObj", "compactViewState", "EXPLORATORY_CALLS", "EXPLORATORY_SHAPES"]
const ALLOWED_HOST = /^(?:127(?:\.\d{1,3}){3}|0\.0\.0\.0|localhost|\[::1\]|(?:[A-Za-z0-9-]+\.)*(?:test|example|invalid|localhost)|example\.(?:com|org|net)|(?:www\.)?w3\.org|json-schema\.org)$/i

test("[MUST-FAIL] described-shape-vessel src/*.ts respects hard LOC ceiling and zero domain/prosthetic/external-URL cheats", () => {
  expect(check({ type: "object" }, {}).ok).toBe(true)
  const srcDir = resolve(import.meta.dir, "../src")
  let loc = 0
  for (const f of readdirSync(srcDir)) {
    if (!f.endsWith(".ts") || /\.(test|spec)\.ts$/.test(f)) continue
    const text = readFileSync(join(srcDir, f), "utf8")
    loc += text.split("\n").length - (text.endsWith("\n") ? 1 : 0)
    for (const tok of BANNED) expect(text.includes(tok)).toBe(false)
    for (const line of text.split("\n")) {
      const t = line.trimStart()
      if (t.startsWith("//") || t.startsWith("*")) continue
      for (const m of line.matchAll(/\bhttps?:\/\/([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?=[/:?"'`)\s]|$)/g)) expect(ALLOWED_HOST.test(m[1] ?? "")).toBe(true)
    }
  }
  expect(loc).toBeLessThanOrEqual(1240)
})
