// HTTP helpers shared by the plugin's routes on the official /api.

/** A JSON response that is never cached, with the given status. */
export const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
