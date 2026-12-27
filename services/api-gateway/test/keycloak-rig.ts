/**
 * A real Keycloak for tests: its own server on a database of the test's, a mail
 * server that keeps what Keycloak sends, and a browser that follows its pages.
 *
 * Needs KEYCLOAK_HOME, an unpacked distribution of the release that is
 * deployed, and Java 17 or later.
 */

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REALM_IMPORT = fileURLToPath(
  new URL('../../../infrastructure/docker/init/keycloak/witness-realm.json', import.meta.url),
);
const THEMES = fileURLToPath(
  new URL('../../../infrastructure/docker/keycloak-theme', import.meta.url),
);

export async function freePort(): Promise<number> {
  const server = createServer();
  const port = await new Promise<number>((resolve) =>
    server.listen(0, '0.0.0.0', () => resolve((server.address() as AddressInfo).port)),
  );
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** A deployed Witness refuses an issuer on the loopback address, and rightly. */
function ownAddress(): string {
  const found = Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find(({ family, internal }) => family === 'IPv4' && !internal);
  if (found === undefined) throw new Error('This machine has no address but its own loopback.');
  return found.address;
}

/** Enough of SMTP to be sent a message, and what was in each. */
export class Mailbox {
  readonly messages: { readonly to: string; readonly text: string }[] = [];
  private server: Server | null = null;

  async start(): Promise<number> {
    this.server = createServer((socket) => {
      let [buffer, to, inData] = ['', '', false];
      socket.on('error', () => undefined);
      socket.write('220 test\r\n');
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (;;) {
          const end = inData ? '\r\n.\r\n' : '\r\n';
          const at = buffer.indexOf(end);
          if (at === -1) return;
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + end.length);
          if (inData) {
            this.messages.push({ to, text: decoded(line) });
            inData = false;
            socket.write('250 kept\r\n');
          } else if (/^data/iu.test(line)) {
            inData = true;
            socket.write('354 go on\r\n');
          } else if (/^quit/iu.test(line)) {
            socket.end('221 bye\r\n');
          } else {
            to = /^rcpt to:<([^>]+)>/iu.exec(line)?.[1] ?? to;
            socket.write('250 ok\r\n');
          }
        }
      });
    });
    return new Promise((resolve) =>
      this.server!.listen(0, '127.0.0.1', () =>
        resolve((this.server!.address() as AddressInfo).port),
      ),
    );
  }

  /** The link in the last message to them, once there is one more than `after`. */
  async linkFor(to: string, after = 0): Promise<string> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const theirs = this.messages.filter((message) => message.to === to);
      const link = /https?:\/\/\S+\/login-actions\/action-token\?[^\s"<>]+/u.exec(
        theirs.at(-1)?.text ?? '',
      )?.[0];
      if (theirs.length > after && link !== undefined) return link.replaceAll('&amp;', '&');
      await pause(100);
    }
    throw new Error(`Nothing was sent to ${to}.`);
  }

  stop(): void {
    this.server?.close();
  }
}

/** Quoted-printable, as Keycloak sends it. */
function decoded(text: string): string {
  return text
    .replace(/=\r\n/gu, '')
    .replace(/=([\dA-F]{2})/gu, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
}

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface Page {
  readonly status: number;
  /** Where the last answer sent the browser, if that is not somewhere it follows. */
  readonly left: URL | null;
  readonly url: URL;
  readonly text: string;
}

/** Keeps its cookies, follows Keycloak's pages, and stops where it is sent elsewhere. */
export class Browser {
  private readonly cookies = new Map<string, string>();

  constructor(
    private readonly origin: string,
    private readonly ca: Buffer,
  ) {}

  async open(to: string | URL, form?: Record<string, string>): Promise<Page> {
    let url = new URL(to);
    let body = form === undefined ? undefined : new URLSearchParams(form).toString();
    for (let hop = 0; hop < 15; hop += 1) {
      const { status, location, text } = await this.once(url, body);
      if (location === null) return { status, left: null, url, text };
      const next = new URL(location, url);
      if (next.origin !== this.origin) return { status, left: next, url, text };
      [url, body] = [next, undefined];
    }
    throw new Error('Sent around in circles.');
  }

  /** Fills in the page's form, with the fields it has already. */
  submit(page: Page, fields: Record<string, string>): Promise<Page> {
    const action = /<form[^>]*\saction="([^"]+)"/u.exec(page.text)?.[1];
    if (action === undefined) throw new Error(`No form there: ${inWords(page)}`);
    return this.open(new URL(action.replaceAll('&amp;', '&'), page.url), fields);
  }

  private once(url: URL, body: string | undefined) {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise<{ status: number; location: string | null; text: string }>(
      (resolve, reject) => {
        const headers: Record<string, string> = {
          cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
          ...(body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
        };
        const method = body === undefined ? 'GET' : 'POST';
        const asked = send(url, { method, headers, ca: this.ca }, (response) => {
          for (const cookie of response.headers['set-cookie'] ?? []) {
            const [, name, value] = /^([^=]+)=([^;]*)/u.exec(cookie)!;
            if (value === '' || /max-age=0\b/iu.test(cookie)) this.cookies.delete(name!);
            else this.cookies.set(name!, value!);
          }
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (text += chunk));
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              location: response.headers.location ?? null,
              text,
            }),
          );
        });
        asked.on('error', reject);
        asked.end(body);
      },
    );
  }
}

/** What a person would read. */
export function inWords({ text }: Page): string {
  return text
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export class Keycloak {
  readonly folder = mkdtempSync(join(tmpdir(), 'witness-keycloak-'));
  readonly certificate = join(this.folder, 'public.crt');
  readonly origin: string;
  readonly issuer: string;
  private readonly home: string;
  private server: ChildProcess | null = null;
  private said = '';
  private built = false;

  private constructor(
    distribution: string,
    readonly port: number,
    private readonly env: Record<string, string>,
  ) {
    this.home = join(this.folder, 'keycloak');
    cpSync(distribution, this.home, {
      recursive: true,
      filter: (path) => !path.startsWith(join(distribution, 'data')),
    });
    mkdirSync(join(this.home, 'data', 'import'), { recursive: true });
    cpSync(REALM_IMPORT, join(this.home, 'data', 'import', 'witness-realm.json'));
    cpSync(THEMES, join(this.home, 'themes'), { recursive: true });
    const address = ownAddress();
    this.origin = `https://${address}:${port}`;
    this.issuer = `${this.origin}/realms/witness`;
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test'],
        ...['-addext', `subjectAltName=IP:${address}`],
        ...['-keyout', join(this.folder, 'private.key'), '-out', this.certificate],
      ],
      { stdio: 'ignore' },
    );
  }

  static async prepare(distribution: string, env: Record<string, string>): Promise<Keycloak> {
    return new Keycloak(distribution, await freePort(), env);
  }

  get ca(): Buffer {
    return readFileSync(this.certificate);
  }

  browser(): Browser {
    return new Browser(this.origin, this.ca);
  }

  /** On this database, as its own role. The first time it makes the realm from the release's file. */
  async start(jdbcUrl: string): Promise<void> {
    const env = { ...process.env, ...this.env, KC_DB: 'postgres', KC_DB_URL: jdbcUrl };
    this.build(env);
    this.said = '';
    const server = spawn(
      join(this.home, 'bin', 'kc.sh'),
      [
        ...['start', '--optimized', '--import-realm', '--cache', 'local'],
        ...[`--https-port=${this.port}`, `--hostname=${this.origin}`],
        `--https-certificate-file=${this.certificate}`,
        `--https-certificate-key-file=${join(this.folder, 'private.key')}`,
      ],
      // Of its own, so that the server that the script starts ends with it.
      { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    this.server = server;
    server.stdout.on('data', (chunk: Buffer) => (this.said += chunk.toString()));
    server.stderr.on('data', (chunk: Buffer) => (this.said += chunk.toString()));
    const browser = this.browser();
    for (let attempt = 0; attempt < 240 && server.exitCode === null; attempt += 1) {
      // Not Witness's own realm, which a recovery may have switched off.
      const page = await browser.open(`${this.origin}/realms/master`).catch(() => null);
      if (page?.status === 200) return;
      await pause(500);
    }
    await this.stop();
    throw new Error(`Keycloak did not start: ${this.said.slice(-3000)}`);
  }

  async stop(): Promise<void> {
    const { server } = this;
    this.server = null;
    if (server === null || server.exitCode !== null) return;
    const ended = new Promise((resolve) => server.once('exit', resolve));
    process.kill(-server.pid!, 'SIGTERM');
    const late = setTimeout(() => process.kill(-server.pid!, 'SIGKILL'), 20_000);
    await ended;
    clearTimeout(late);
  }

  /** As if the power had gone. */
  async kill(): Promise<void> {
    const { server } = this;
    this.server = null;
    if (server === null || server.exitCode !== null) return;
    const ended = new Promise((resolve) => server.once('exit', resolve));
    process.kill(-server.pid!, 'SIGKILL');
    await ended;
  }

  /** As the runbook does it, while the server is stopped. */
  makeAdministrator(jdbcUrl: string, username: string, password: string): string {
    const env = {
      ...{ ...process.env, ...this.env, KC_DB: 'postgres', KC_DB_URL: jdbcUrl },
      NEW_ADMINISTRATOR: password,
    };
    const args = ['bootstrap-admin', 'user', '--optimized', '--username', username];
    const made = spawnSync(
      join(this.home, 'bin', 'kc.sh'),
      [...args, '--password:env', 'NEW_ADMINISTRATOR'],
      { env, encoding: 'utf8' },
    );
    return `${made.stdout}${made.stderr}`;
  }

  /** The administrator's own API, which Witness itself never uses. */
  async admin(username: string, password: string): Promise<AdminApi> {
    let [token, since] = [await this.token(username, password), Date.now()];
    return async (method, path, body) => {
      // Keycloak's are good for a minute, and some tests wait for longer.
      if (Date.now() - since > 20_000) {
        [token, since] = [await this.token(username, password), Date.now()];
      }
      return this.ask(token, method, path, body);
    };
  }

  private async token(username: string, password: string): Promise<string> {
    const browser = this.browser();
    const page = await browser.open(`${this.origin}/realms/master/protocol/openid-connect/token`, {
      grant_type: 'password',
      client_id: 'admin-cli',
      username,
      password,
    });
    if (page.status !== 200) throw new Error(`No administrator: ${page.text}`);
    return (JSON.parse(page.text) as { access_token: string }).access_token;
  }

  private ask(token: string, method: string, path: string, body?: unknown) {
    return new Promise<unknown>((resolve, reject) => {
      const asked = httpsRequest(
        `${this.origin}/admin/realms/witness${path}`,
        {
          ...{ method, ca: this.ca },
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        },
        (response) => {
          let text = '';
          response.on('data', (chunk: Buffer) => (text += chunk.toString()));
          response.on('end', () => {
            if ((response.statusCode ?? 500) >= 400) {
              reject(new Error(`${method} ${path}: ${response.statusCode} ${text}`));
            } else resolve(text === '' ? null : JSON.parse(text));
          });
        },
      );
      asked.on('error', reject);
      asked.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  private build(env: NodeJS.ProcessEnv): void {
    if (this.built) return;
    const { status, stdout, stderr } = spawnSync(join(this.home, 'bin', 'kc.sh'), ['build'], {
      env,
      encoding: 'utf8',
    });
    if (status !== 0) throw new Error(`Keycloak was not built: ${stdout}${stderr}`);
    this.built = true;
  }

  async remove(): Promise<void> {
    await this.stop();
    rmSync(this.folder, { recursive: true, force: true });
  }
}

export type AdminApi = (method: string, path: string, body?: unknown) => Promise<unknown>;
