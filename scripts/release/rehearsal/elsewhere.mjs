/** The way to Keycloak by its public name, over TLS, and an answer for the local model, so that `/ready` can say yes. */
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as createSecureServer } from 'node:https';

createServer((_request, response) => response.end('{}')).listen(11434);
createSecureServer(
  { key: readFileSync('/certs/private.key'), cert: readFileSync('/certs/public.crt') },
  (asked, response) => {
    const { method, url: path, headers } = asked;
    const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-host': headers.host };
    const onward = request(
      { host: 'keycloak', port: 8080, method, path, headers: { ...headers, ...forwarded } },
      (answer) => {
        response.writeHead(answer.statusCode, answer.headers);
        answer.pipe(response);
      },
    );
    onward.on('error', () => response.writeHead(502).end());
    asked.pipe(onward);
  },
).listen(443);
