// SPDX-License-Identifier: MIT
export const onServeError = (e: unknown): Response => {
  console.error(e instanceof Error ? (e.stack ?? String(e)) : String(e))
  return Response.json({ failure: { status: 500, body: "" } }, { status: 500 })
}
