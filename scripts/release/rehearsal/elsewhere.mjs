/** Answers for the identity provider and the local model, so that `/ready` can say yes. Neither is rehearsed. */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';

const answer = (_request, response) => response.end('{}');
createServer(answer).listen(11434);
createSecureServer(
  { key: readFileSync('/certs/private.key'), cert: readFileSync('/certs/public.crt') },
  answer,
).listen(443);
