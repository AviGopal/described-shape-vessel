// SPDX-License-Identifier: MIT
const need = (n: string, v: string | undefined): string => { if (v === undefined) { console.error(`missing env ${n}`); process.exit(1) } return v }
export const VESSEL_ID = need("DESCRIBED_VESSEL_ID", process.env.DESCRIBED_VESSEL_ID)
export const PORT = Number(need("DESCRIBED_PORT", process.env.DESCRIBED_PORT))
export const DISCOVERY_URL = need("DISCOVERY_URL", process.env.DISCOVERY_URL)
export const ENDPOINT = need("DESCRIBED_ENDPOINT", process.env.DESCRIBED_ENDPOINT)
export const IDENTITY_URL = need("IDENTITY_VESSEL_URL", process.env.IDENTITY_VESSEL_URL)
export const KEY = need("METABOB_API_KEY", process.env.METABOB_API_KEY)
export const ROUTE = { REGISTER: "/register", HEARTBEAT: "/heartbeat", HEALTH: "/health", RESOLVE: "/resolve", SERVE: "/v2/impulses/resolve", IDENTITY: "/v1/auth/resolve", AUTH: "ApiKey" } as const
export const SHAPE = {
  READ: "record_read",
  WRITE: "record_write",
  SUMMARY: "record_summary",
  POSTERIOR: "posterior",
  CHANNEL: "channel",
  SCHEMA: "shape_schema",
  AUTH: "authentication",
  DESCRIBED: "described",
  REQUIRES: "requires",
  OWNER: "owner",
  INTERPOLATE: "interpolate",
} as const
