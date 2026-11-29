// SPDX-License-Identifier: MIT
import { AGAIN_MS, again } from "./again"
import { DISCOVERY_URL, ENDPOINT, KEY, ROUTE, VESSEL_ID } from "./config"

const post = async (path: string, payload: object): Promise<{ ok: true; nextHeartbeatMs: number } | { ok: false; status: number; why: string }> => {
  try {
    const r = await fetch(new URL(path, DISCOVERY_URL).href, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `${ROUTE.AUTH} ${KEY}` }, body: JSON.stringify(payload), timeout: false })
    return r.ok ? { ok: true, nextHeartbeatMs: ((await r.json()) as { nextHeartbeatMs: number }).nextHeartbeatMs } : { ok: false, status: r.status, why: (await r.text().catch(() => "")).slice(0, 200) }
  } catch (e) { return { ok: false, status: 0, why: e instanceof Error ? `${e.name}: ${e.message}` : String(e) } }
}
const said = (p: string, r: { status: number; why: string }, w: number): void => console.error(`[described] ${p} ${r.status === 0 ? "had no answer" : `answered ${r.status}`} (${r.why}); asking again in ${Math.round(w / 1000)} s`)
export const register = async (shapes: string[]): Promise<void> => {
  for (let w = AGAIN_MS; ; w = again(w)) { const p = await post(ROUTE.REGISTER, { vesselId: VESSEL_ID, endpoint: ENDPOINT, shapes, resolve_timeout_ms: 2147483647 }); if (p.ok) return; said(ROUTE.REGISTER, p, w); await Bun.sleep(w) }
}
export const beat = async (shapes: string[], targets: () => Promise<string[] | null>): Promise<void> => {
  let served = [...shapes].sort()
  for (let w = AGAIN_MS; ;) {
    const p = await post(ROUTE.HEARTBEAT, { vesselId: VESSEL_ID })
    if (!p.ok) { said(ROUTE.HEARTBEAT, p, w); if (p.status === 404) { await register(served); continue } await Bun.sleep(w); w = again(w); continue }
    w = AGAIN_MS; await Bun.sleep(p.nextHeartbeatMs)
    const now = await targets().catch(() => null)
    if (now !== null && JSON.stringify([...now].sort()) !== JSON.stringify(served)) { await register(now); served = [...now].sort() }
  }
}
