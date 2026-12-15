// Exact 4-tuple capability route. Never mix fields across different offers.
const FIELDS = ['host', 'channel', 'model', 'capability']

export function route(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !FIELDS.includes(k))
  ) {
    throw new Error('Expected route with host, channel, model, capability')
  }
  const ordered = FIELDS.map((k) => value[k])
  if (ordered.some((v) => typeof v !== 'string' || !v.trim() || v.length > 180)) {
    throw new Error('Incomplete route: host, channel, model, capability must be nonempty strings')
  }
  return JSON.stringify(ordered)
}

export function describe(key) {
  const [host, channel, model, capability] = JSON.parse(key)
  return { host, channel, model, capability }
}
