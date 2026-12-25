/** Well under PostgreSQL's limit on parameters in one statement. */
const IDS_PER_QUERY = 10_000;

export function* batches(ids: readonly string[]): Generator<string[]> {
  for (let at = 0; at < ids.length; at += IDS_PER_QUERY) yield ids.slice(at, at + IDS_PER_QUERY);
}
