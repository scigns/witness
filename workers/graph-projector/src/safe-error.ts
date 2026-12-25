/**
 * What this worker's log may say about a failure. PostgreSQL and Neo4j both
 * quote the row or node they refused, which is someone's words, so the message
 * is left out and only fields that cannot hold content are read. The API has
 * its own version of this rule; the worker shares no code with it.
 */

const CODE = /^(?:[0-9A-Z]{5}|[A-Z][A-Z0-9_]{1,63}|Neo\.[A-Za-z]+\.[A-Za-z]+\.[A-Za-z]+)$/u;
const CLASS_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/u;
const FRAME = /^ {4}at .*:\d+:\d+\)?$/u;

export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'Error';
  const name = CLASS_NAME.test(error.constructor.name) ? error.constructor.name : 'Error';
  const { code } = error as { code?: unknown };
  const first = typeof code === 'string' && CODE.test(code) ? `${name}, code ${code}` : name;

  // Only after the message, which may contain lines that look like frames.
  const stack = error.stack ?? '';
  const at = stack.indexOf(error.message);
  const frames =
    at === -1
      ? []
      : stack
          .slice(at + error.message.length)
          .split('\n')
          .filter((line) => FRAME.test(line));
  return [first, ...frames].join('\n');
}
