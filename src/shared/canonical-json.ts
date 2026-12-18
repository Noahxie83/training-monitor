/** JSON with deterministic object key order, retaining the order of arrays. */
export function canonicalJson(value: unknown): string {
  const serialized = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const fields = entry as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]]));
  });
  if (serialized === undefined) throw new TypeError('INVALID_JSON_VALUE');
  return serialized;
}
