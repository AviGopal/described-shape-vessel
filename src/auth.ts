// SPDX-License-Identifier: MIT
import { timingSafeEqual } from "node:crypto"
import { IDENTITY_URL, KEY, ROUTE, SHAPE } from "./config"

export type Who = { ok: boolean; self: boolean; keyId: string; transient?: true }
const known = new Map<string, string>(), digest = (k: string): Buffer => new Bun.CryptoHasher("sha256").update(k).digest(), OWN = digest(KEY), UNANSWERED = { transient: true } as const
export const keyOf = (req: Request): string => String(req.headers.get("authorization")).split(" ").slice(1).join(" ")
const validate = async (key: string): Promise<string | typeof UNANSWERED | undefined> => {
  const h = digest(key).toString("hex"); if (known.has(h)) return known.get(h)!
  const r = await fetch(new URL(ROUTE.IDENTITY, IDENTITY_URL).href, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ impulse: { type: SHAPE.AUTH, pointer: { type: "apiKey", apiKey: key } } }), timeout: false }).catch(() => undefined)
  if (!r) return UNANSWERED
  if (!r.ok) return r.status === 401 || r.status === 403 ? undefined : UNANSWERED
  const a = (await r.json().catch(() => undefined)) as { success: boolean; data: { authenticated: boolean; keyId: string } } | undefined
  if (!a) return UNANSWERED
  if (!a.success || !a.data.authenticated) return undefined
  known.set(h, String(a.data.keyId)); return String(a.data.keyId)
}
export const authenticate = async (req: Request): Promise<Who> => {
  const key = keyOf(req); if (timingSafeEqual(digest(key), OWN)) return { ok: true, self: true, keyId: "" }
  const id = await validate(key); return typeof id === "string" ? { ok: true, self: false, keyId: id } : { ok: false, self: false, keyId: "", ...id }
}
