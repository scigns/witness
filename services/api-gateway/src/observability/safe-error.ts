/**
 * What a deployed log may say about a failure.
 *
 * An error's message is written by whoever raised it, and a database, FFmpeg
 * or a speech recogniser will quote what it was working on: someone's words.
 * No pattern can recognise every way they do that, so nothing here edits a
 * message. It is left out, and only fields that cannot hold content are read.
 */

/** Fixed vocabularies: `ENOENT`, `P2002`, `ERR_JWT_EXPIRED`. Never a sentence. */
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/u;
const SQLSTATE = /^[0-9A-Z]{5}$/u;
const SIGNAL = /^SIG[A-Z0-9]{2,10}$/u;
const CLASS_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/u;
const FRAME = /^ {4}at .*:\d+:\d+\)?$/u;
/** The class a stack opens with. Anything else there may already be the message. */
const STACK_CLASS = /^[A-Z][A-Za-z0-9]{0,63}(?:Error|Exception)(?=:|\n|$)|^Error(?=:|\n|$)/u;

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

function matching(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/** One line: the kind of error, its code, and how a subprocess ended. */
export function describeFailure(error: unknown): string {
  const kind = error instanceof Error ? matching(error.constructor.name, CLASS_NAME) : undefined;
  const code = field(error, 'code');
  const parts = [kind ?? 'Error'];

  // Node reports a subprocess's exit status in the same field as its own codes.
  if (typeof code === 'number') parts.push(`exit code ${code}`);
  const named = matching(code, CODE) ?? matching(field(field(error, 'cause'), 'code'), CODE);
  if (named !== undefined) parts.push(`code ${named}`);
  const state = matching(field(field(error, 'meta'), 'code'), SQLSTATE);
  if (state !== undefined) parts.push(`database state ${state}`);
  const signal = matching(field(error, 'signal'), SIGNAL);
  if (signal !== undefined) parts.push(`signal ${signal}`);
  // `killed` is what a subprocess's time limit sets, `TimeoutError` a request's.
  if (field(error, 'killed') === true || field(error, 'name') === 'TimeoutError') {
    parts.push('stopped by its time limit');
  }
  return parts.join(', ');
}

/**
 * The same for an error that arrives already taken apart, as Nest hands every
 * unhandled one to the logger. Where it happened is kept.
 */
export function describeStack(
  message: string,
  stack: string | undefined,
): { readonly kind: string; readonly frames: string | undefined } {
  const kind = STACK_CLASS.exec(stack ?? '')?.[0] ?? 'Error';
  // Frames are looked for only after the message, which may contain lines
  // that look like them.
  const at = stack?.indexOf(message) ?? -1;
  if (stack === undefined || at === -1) return { kind, frames: undefined };
  const frames = stack
    .slice(at + message.length)
    .split('\n')
    .filter((line) => FRAME.test(line));
  return { kind, frames: frames.length === 0 ? undefined : frames.join('\n') };
}

/**
 * Before the API accepts requests, a failure is about configuration and an
 * operator needs to read why. A rejected query is the exception, because
 * start-up also tidies up interrupted jobs.
 */
export function startupMessageIsSafe(kind: string): boolean {
  return !kind.startsWith('PrismaClient') || kind === 'PrismaClientInitializationError';
}
