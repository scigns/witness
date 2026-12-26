#!/usr/bin/env python3
"""Deploys Witness to throwaway containers, loses its database in several ways, and
checks that nothing comes back that was taken away.

It uses the release images, the pilot's own Compose file, backup.sh and deploy.sh,
PostgreSQL 16, Neo4j, and an S3 store with versioning, Object Lock and one set of
rights for each role. Everything has a name of its own and is removed afterwards.
What it leaves out is listed in docs/operations/DATABASE_RELEASE_GATES.md.

    python3 scripts/release/rehearse_recovery.py

Needs Docker, and the images that scripts/release/build-images.sh makes.
"""
import base64
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent / 'rehearsal'
RUN = secrets.token_hex(4)
PROJECT = f'witness-rehearsal-{RUN}'
ENVIRONMENT = f'rehearsal-{RUN}'
SHA = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
IMAGES = {kind: f'witness-artifact-{kind}:{SHA}' for kind in ('api', 'web')}
GRAPH_IMAGE = f'witness-artifact-graph:{SHA}'
STORE_IMAGE = os.environ.get('WITNESS_REHEARSAL_STORE_IMAGE', 'witness-rehearsal-store')
# The least that is accepted, so that an outage can be waited for.
MAX_LAG_MINUTES = 2
RETENTION_DAYS = 35


def uuid(end):
    return '00000000-0000-4000-8000-' + end.rjust(12, '0')


ADMIN, ANA, BEN = (uuid(n) for n in ('a1', 'a2', 'a3'))
ORGANISATION, WORKSPACE = uuid('d1'), uuid('e1')
KEPT, ERASED = uuid('301'), uuid('302')


def free_port():
    with socket.socket() as found:
        found.bind(('127.0.0.1', 0))
        return found.getsockname()[1]


API_PORT, WEB_PORT = free_port(), free_port()
API = f'http://127.0.0.1:{API_PORT}'
WEB = f'http://127.0.0.1:{WEB_PORT}'


def log(text):
    print(f'[rehearsal] {text}', flush=True)


checked = []


def check(what, holds, found=''):
    """Stops at the first thing that is not as it should be."""
    if not holds:
        raise SystemExit(f'[rehearsal] FAILED: {what}\n{str(found)[-4000:]}')
    checked.append(what)
    log(f'✓ {what}')


def run(command, *, ok=True, text=True, **options):
    result = subprocess.run(command, text=text, capture_output=True, **options)
    if ok and result.returncode != 0:
        raise SystemExit(f'[rehearsal] FAILED: {command[:12]}\n{result.stdout[-3000:]}\n{result.stderr[-3000:]}')
    return result


def until(what, met, seconds=120):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if met():
            return
        time.sleep(1)
    said = services('logs', '--no-color', '--tail', '8', ok=False)
    raise SystemExit(f'[rehearsal] FAILED: waited {seconds}s, and not: {what}\n{said.stdout}{ask("GET", "/ready")}')


class Place:
    """One disposable installation: a checkout, its settings, and its containers."""

    def __init__(self, folder):
        self.folder = folder
        self.checkout = folder / 'checkout'
        self.env_file = folder / 'env'
        self.certificates = folder / 'certificates'
        self.secrets = {name: secrets.token_hex(16) for name in ('writer', 'recovery', 'root', 'database', 'graph')}
        self.docker = shutil.which('docker')
        self.environment = {
            **os.environ,
            'PATH': f'{HERE}{os.pathsep}{os.environ["PATH"]}',
            'WITNESS_ENV_FILE': str(self.env_file),
            'COMPOSE_PROJECT_NAME': PROJECT,
            'REHEARSAL_DOCKER': self.docker,
            'REHEARSAL_COMPOSE': str(HERE / 'compose.yml'),
            'REHEARSAL_IMAGES': json.dumps(IMAGES),
        }

    def settings(self):
        key = run(['openssl', 'genpkey', '-algorithm', 'ed25519', '-outform', 'DER'], text=False).stdout
        password = self.secrets['database']
        return {
            'POSTGRES_USER': 'witness', 'POSTGRES_DB': 'witness', 'POSTGRES_PASSWORD': password,
            'KEYCLOAK_DB_USER': 'keycloak', 'KEYCLOAK_DB_PASSWORD': password,
            'KEYCLOAK_ADMIN': 'unused', 'KEYCLOAK_ADMIN_PASSWORD': 'unused', 'WITNESS_REALM_SEED_PASSWORD': 'unused',
            'DATABASE_URL': f'postgresql://witness:{password}@postgres:5432/witness?schema=public',
            'WITNESS_DEPLOYMENT_PROFILE': 'hybrid', 'WITNESS_INSTANCE_NAME': 'Rehearsal',
            'WITNESS_DATA_RESIDENCY': 'none', 'WITNESS_PUBLIC_URL': 'https://witness.invalid',
            'WITNESS_WEB_ORIGIN': 'https://witness.invalid', 'OIDC_PUBLIC_URL': 'https://identity.invalid',
            'OIDC_ISSUER': 'https://identity.invalid/realms/witness',
            'WITNESS_OIDC_REDIRECT_URI': 'https://api.witness.invalid/api/v1/auth/callback',
            'NEXT_PUBLIC_WITNESS_API_URL': 'https://api.buildwithwitness.com',
            'WITNESS_VERSION': json.loads((ROOT / 'package.json').read_text())['version'],
            'WITNESS_BUILD_ID': SHA, 'WITNESS_API_IMAGE': IMAGES['api'], 'WITNESS_WEB_IMAGE': IMAGES['web'],
            **{f'BILLING_{name}': 'Rehearsal' for name in (
                'LEGAL_NAME', 'ADDRESS', 'BANK_ACCOUNT_NAME', 'BANK_BSB', 'BANK_ACCOUNT_NUMBER')},
            'BILLING_EMAIL': 'billing@witness.invalid', 'KEYCLOAK_SMTP_HOST': '',
            'CLOUDFLARE_TUNNEL_ID': 'unused',
            'NEO4J_PASSWORD': self.secrets['graph'], 'NEO4J_URI': 'bolt://neo4j:7687',
            'NEO4J_READONLY_USER': 'neo4j', 'NEO4J_READONLY_PASSWORD': self.secrets['graph'], 'NEO4J_HEAP': '512m',
            'WITNESS_ENVIRONMENT_ID': ENVIRONMENT,
            'WITNESS_SECURITY_ARCHIVE_SIGNING_KEY': base64.b64encode(key).decode(),
            'WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES': MAX_LAG_MINUTES,
            'WITNESS_SECURITY_ARCHIVE_ENDPOINT': 'https://archive:9000', 'WITNESS_SECURITY_ARCHIVE_REGION': 'us-east-1',
            'WITNESS_SECURITY_ARCHIVE_BUCKET': 'security', 'WITNESS_SECURITY_ARCHIVE_FORCE_PATH_STYLE': 'true',
            'WITNESS_SECURITY_ARCHIVE_ACCESS_KEY_ID': 'writer',
            'WITNESS_SECURITY_ARCHIVE_SECRET_ACCESS_KEY': self.secrets['writer'],
            'REHEARSAL_FOLDER': HERE, 'REHEARSAL_CERTIFICATES': self.certificates,
            'REHEARSAL_STORE_IMAGE': STORE_IMAGE, 'REHEARSAL_GRAPH_IMAGE': GRAPH_IMAGE,
            'REHEARSAL_STORE_ROOT_USER': 'administrator', 'REHEARSAL_STORE_ROOT_PASSWORD': self.secrets['root'],
            'REHEARSAL_STORE_KMS_KEY': 'rehearsal:' + base64.b64encode(secrets.token_bytes(32)).decode(),
            'REHEARSAL_API_PORT': API_PORT, 'REHEARSAL_WEB_PORT': WEB_PORT,
        }

    def make(self):
        run(['git', 'worktree', 'add', '--detach', str(self.checkout), SHA], cwd=ROOT)
        self.certificates.mkdir()
        run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=rehearsal',
             '-addext', 'subjectAltName=DNS:archive,DNS:identity.invalid,IP:127.0.0.1',
             '-keyout', 'private.key', '-out', 'public.crt'], cwd=self.certificates)
        self.env_file.write_text(''.join(f'{name}={value}\n' for name, value in self.settings().items()))
        self.env_file.chmod(0o600)

    def remove(self):
        for kind in ('container', 'volume', 'network'):
            of = ['--filter', f'label=com.docker.compose.project={PROJECT}']
            listing = run([self.docker, kind, 'ls', '-q', *(['-a'] if kind == 'container' else []), *of], ok=False)
            for name in listing.stdout.split():
                force = ['-f', '-v'] if kind == 'container' else []
                run([self.docker, kind, 'rm', *force, name], ok=False)
        run([self.docker, 'volume', 'rm', f'{PROJECT}_snapshot'], ok=False)
        run(['git', 'worktree', 'remove', '--force', str(self.checkout)], cwd=ROOT, ok=False)


def services(*args, ok=True, env=None, **options):
    """Compose, as deploy.sh calls it, and with the same additions."""
    return run(['docker', 'compose', '--env-file', str(place.env_file), '-f',
                'deployments/cloud-managed/docker-compose.pilot.yml', '--profile', 'knowledge-graph', *args],
               cwd=place.checkout, env={**place.environment, **(env or {})}, ok=ok, **options)


def in_image(service, *command, ok=True, env=None):
    """One command in a new container. What it is told by `env` is never an argument."""
    given = [part for name in (env or {}) for part in ('-e', name)]
    return services('run', '--rm', '-T', '--no-deps', *given, service, *command, ok=ok, env=env,
                    stdin=subprocess.DEVNULL, timeout=300)


def operation(name, *args, ok=True, env=None):
    result = in_image('api', 'node', f'dist/operations/{name}.js', *args, ok=ok, env=env)
    result.said = result.stdout + result.stderr
    return result


def sql(statement, database='witness'):
    return services('exec', '-T', 'postgres', 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'witness', '-d', database,
                    input=statement).stdout.strip()


def store(*command, ok=True, **options):
    return services('exec', '-T', 'archive', 'mc', '--insecure', *command, ok=ok, **options)


def ask(method, path, token=None, body=None):
    request = urllib.request.Request(API + path, method=method)
    if token:
        request.add_header('Authorization', f'Bearer {token}')
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        request.add_header('Content-Type', 'application/json')
    try:
        with urllib.request.urlopen(request, data, timeout=30) as response:
            text = response.read()
            return response.status, json.loads(text) if text else None
    except urllib.error.HTTPError as error:
        text = error.read()
        return error.code, json.loads(text) if text else None
    except OSError:
        return 0, None


def done(answer):
    if not 200 <= answer[0] < 300:
        raise SystemExit(f'[rehearsal] FAILED: the API answered {answer}')
    return answer[1]


def ready():
    status, body = ask('GET', '/ready')
    return status == 200 and body['status'] == 'ok'


def start(*names):
    services('up', '-d', '--no-deps', '--no-build', *names)


def start_database():
    start('postgres')
    until('PostgreSQL answers', lambda: services(
        'exec', '-T', 'postgres', 'pg_isready', '-h', '127.0.0.1', '-U', 'witness', ok=False).returncode == 0)


def start_api():
    start('api')
    until('the API is ready', ready)


def refuses_to_start(why):
    """The API as it is deployed. It must stop by itself, and say why."""
    result = in_image('api', ok=False)
    return result.returncode != 0 and why in result.stdout + result.stderr, result.stdout + result.stderr


def graph_has(session):
    query = f"MATCH (n) WHERE any(k IN keys(n) WHERE n[k] = 'Known from {session}') RETURN count(n)"
    said = services('exec', '-T', 'neo4j', 'cypher-shell', '-u', 'neo4j', '-p', place.secrets['graph'],
                    '--format', 'plain', query).stdout.split()
    return int(said[-1]) > 0


def search_graph():
    return ask('GET', f'/api/v1/organisations/{ORGANISATION}/workspaces/{WORKSPACE}/knowledge/graph/search?q=Concept',
               'fresh-session')


# ── The archive, and who may do what in it ───────────────────────────────────

def make_archive():
    start('archive')
    root = ('alias', 'set', 'local', 'https://127.0.0.1:9000', 'administrator', place.secrets['root'])
    until('the archive answers', lambda: store(*root, ok=False).returncode == 0)
    store('mb', '--with-lock', 'local/security')
    store('retention', 'set', '--default', 'COMPLIANCE', f'{RETENTION_DAYS}d', 'local/security')
    store('encrypt', 'set', 'sse-s3', 'local/security')
    allowed = {
        'writer': [(['s3:PutObject', 's3:GetObject'], f'security/{ENVIRONMENT}/*')],
        'recovery': [
            (['s3:GetObject'], 'security*/*'),
            (['s3:ListBucket', 's3:ListBucketVersions', 's3:GetBucketVersioning',
              's3:GetBucketObjectLockConfiguration', 's3:GetEncryptionConfiguration'], 'security*'),
        ],
        # For the damaged copies further down, which only the rehearsal writes to.
        'copies': [(['s3:PutObject', 's3:GetObject'], 'security-*/*')],
    }
    for name, statements in allowed.items():
        policy = {'Version': '2012-10-17', 'Statement': [
            {'Effect': 'Allow', 'Action': actions, 'Resource': [f'arn:aws:s3:::{on}']} for actions, on in statements]}
        services('exec', '-T', 'archive', 'sh', '-c', f'cat > /tmp/{name}.json', input=json.dumps(policy))
        password = place.secrets['writer' if name == 'copies' else name]
        store('admin', 'policy', 'create', 'local', name, f'/tmp/{name}.json')
        store('admin', 'user', 'add', 'local', name, password)
        store('admin', 'policy', 'attach', 'local', name, '--user', name)
        store('alias', 'set', name, 'https://127.0.0.1:9000', name, password)


def segments(bucket='security'):
    listing = store('ls', '--json', f'local/{bucket}/{ENVIRONMENT}/').stdout
    return sorted(json.loads(line)['key'] for line in listing.splitlines())


def damaged_copy(label):
    """A copy that nothing protects, to be damaged as no one could damage the real one."""
    bucket = f'security-{label}'
    store('mb', f'local/{bucket}')
    store('version', 'enable', f'local/{bucket}')
    store('cp', '--recursive', 'local/security/', f'local/{bucket}/')
    return bucket


def for_recovery(bucket='security'):
    return {
        'WITNESS_SECURITY_ARCHIVE_BUCKET': bucket,
        'WITNESS_SECURITY_ARCHIVE_ACCESS_KEY_ID': 'writer' if bucket == 'security' else 'copies',
        'WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID': 'recovery',
        'WITNESS_SECURITY_ARCHIVE_RECOVERY_SECRET_ACCESS_KEY': place.secrets['recovery'],
    }


# ── The rehearsal ────────────────────────────────────────────────────────────

def first_installation():
    log('A new installation')
    start_database()
    make_archive()
    start('elsewhere', 'neo4j')
    until('Neo4j answers', lambda: services('exec', '-T', 'neo4j', 'cypher-shell', '-u', 'neo4j', '-p',
                                            place.secrets['graph'], 'RETURN 1', ok=False).returncode == 0, 180)
    in_image('api', 'node', 'node_modules/prisma/build/index.js', 'migrate', 'deploy')
    refused, said = refuses_to_start('not enrolled')
    check('the API does not start on a database that was never enrolled', refused, said)
    last = json.loads(operation('enrol-database', '--describe').stdout)['lastActivity']
    operation('enrol-database', '--in-use', last)
    start_api()
    check('once enrolled, it starts, and the archive has heard of it', len(segments()) > 0)
    services('exec', '-T', 'postgres', 'psql', '-Xq', '-v', 'ON_ERROR_STOP=1', '-U', 'witness', '-d', 'witness',
             input=(HERE / 'seed.sql').read_text())
    for token in ('admin-session', 'ana-work-session', 'ana-home-session', 'ben-session'):
        check(f'{token} opens an account', ask('GET', '/api/v1/me', token)[0] == 200)

    start('graph-projector')
    until('the graph has what was confirmed', lambda: graph_has('session 01') and graph_has('session 02'))


def ordinary_release():
    """deploy.sh as it is, up to its own smoke test. Returns the backup it took."""
    log('A release, with scripts/pilot/deploy.sh')
    manifest = place.folder / 'manifest.json'
    recorded = {'GITHUB_RUN_ID': '1', 'GITHUB_RUN_ATTEMPT': '1'}
    artifacts = ['python3', 'scripts/release/artifacts.py', 'create', str(manifest)]
    run(artifacts, cwd=place.checkout, env={**place.environment, **recorded})
    published = json.loads(manifest.read_text())
    published.update(published=True, publication={'workflow': '.github/workflows/release-artifacts.yml', 'run_id': '1'})
    for image in published['images'].values():
        image['digest'] = image['local_id']
    manifest.write_text(json.dumps(published))
    refs = {kind: f'{image["repository"]}@{image["digest"]}' for kind, image in published['images'].items()}
    start('web')
    evidence = place.folder / 'evidence'
    # The release that is running is this same one, so it is also what to go back to.
    running = {kind: run([place.docker, 'inspect', '--format', '{{.Image}}',
                          services('ps', '-q', kind).stdout.strip()]).stdout.strip() for kind in ('api', 'web')}
    result = run(['bash', 'scripts/pilot/deploy.sh'], cwd=place.checkout, ok=False, env={
        **place.environment, 'WITNESS_PILOT_API_URL': API, 'WITNESS_PILOT_WEB_URL': WEB,
        'WITNESS_APPROVED_RELEASE_SHA': SHA, 'WITNESS_RELEASE_MANIFEST': str(manifest),
        'WITNESS_APPROVED_ARTIFACT_RUN_ID': '1', 'WITNESS_DEPLOY_EVIDENCE_DIR': str(evidence),
        'WITNESS_APPROVED_API_IMAGE': refs['api'], 'WITNESS_APPROVED_WEB_IMAGE': refs['web'],
        'WITNESS_APPROVED_ROLLBACK_RELEASE_SHA': SHA, 'WITNESS_APPROVED_ROLLBACK_API_IMAGE': running['api'],
        'WITNESS_APPROVED_ROLLBACK_WEB_IMAGE': running['web'],
    })
    said = result.stdout + result.stderr
    check('deploy.sh rehearses its own backup, migrates and deploys',
          result.returncode == 0 and 'deploy succeeded' in said, said)
    check('and leaves no copy of the database behind',
          sql("SELECT count(*) FROM pg_database WHERE datname = 'witness_rehearsal'") == '0')
    [backup] = evidence.glob('witness-*.dump')
    return backup


def snapshot(source, target):
    """What a hosting provider's disk snapshot holds: the server's own files."""
    services('stop', 'postgres')
    run([place.docker, 'volume', 'create', target])
    run([place.docker, 'run', '--rm', '-v', f'{source}:/from:ro', '-v', f'{target}:/to', STORE_IMAGE,
         'sh', '-c', 'rm -rf /to/* && cp -a /from/. /to/'])


def everything_that_must_last():
    """Through the API, by the people whose decision it is, wherever there is a way to."""
    log('Access, consent and content that is taken away after the backup')
    # The graph still has what is erased now, as it might on the day.
    services('stop', 'graph-projector')
    done(ask('DELETE', f'/api/v1/me/sign-ins/{uuid("b2")}', 'ana-home-session'))
    done(ask('PUT', f'/api/v1/workspaces/{WORKSPACE}/memberships/{uuid("2a2")}/role', 'admin-session', {'role': 'reader'}))
    done(ask('POST', f'/api/v1/organisations/{ORGANISATION}/memberships/{uuid("1a3")}/status', 'admin-session',
             {'action': 'revoke'}))
    done(ask('POST', f'/api/v1/workspaces/{WORKSPACE}/sessions/{KEPT}/participants/{uuid("401")}/consent/withdraw',
             'admin-session', {'expectedVersion': 1}))
    done(ask('PUT', f'/api/v1/workspaces/{WORKSPACE}/retention', 'admin-session', {'months': 12}))
    erasure = f'/api/v1/workspaces/{WORKSPACE}/retention/co_design_session/{ERASED}/erasure'
    plan = done(ask('GET', erasure, 'admin-session'))['plan']
    done(ask('POST', erasure, 'admin-session', {'plan': plan}))
    # Recorded by stewards, with no route of its own yet.
    sql(f"""UPDATE knowledge_entity SET community_restriction_id = gen_random_uuid(), sensitivity_class = 'restricted'
            WHERE id = '{uuid('801')}'""")
    until('the archive has it all', lambda: sql(
        'SELECT archived_sequence = sequence FROM security_journal_state') == 't', 30)


def archive_outage():
    log(f'The archive cannot be reached for {MAX_LAG_MINUTES} minutes')
    check('until then people are served', ask('GET', '/api/v1/me', 'admin-session')[0] == 200)
    services('stop', 'archive')
    until('the API closes', lambda: ask('GET', '/api/v1/me', 'admin-session')[0] == 503, 60 * MAX_LAG_MINUTES + 60)
    status, body = ask('GET', '/api/v1/me', 'admin-session')
    check('without the archive every request is refused', (status, body['error']['code']) == (503, 'ACCESS_RESTRICTED'))
    start('archive')
    until('the API opens again', lambda: ask('GET', '/api/v1/me', 'admin-session')[0] == 200)
    check('it opens again by itself once the archive answers', ready())


def rights_in_the_archive():
    log('What the production service could do to the archive')
    first = f'security/{ENVIRONMENT}/{segments()[0]}'
    version = json.loads(store('ls', '--versions', '--json', f'local/{first}').stdout.splitlines()[0])['versionId']
    check('it cannot list', store('ls', f'writer/security/{ENVIRONMENT}/', ok=False).returncode != 0)
    check('it cannot delete', store('rm', f'writer/{first}', ok=False).returncode != 0)
    check('it cannot delete a version', store('rm', '--version-id', version, f'writer/{first}', ok=False).returncode != 0)
    shorter = store('retention', 'set', '--version-id', version, 'GOVERNANCE', '1d', f'writer/{first}', ok=False)
    check('it cannot shorten how long it is kept', shorter.returncode != 0)
    forced = store('rm', '--version-id', version, '--bypass', f'local/{first}', ok=False)
    check('not even the administrator can delete a version before its time', forced.returncode != 0, forced.stdout)
    whole = operation('verify-archive', '--retention-days', str(RETENTION_DAYS), env=for_recovery())
    check('verify-archive finds it whole and protected', json.loads(whole.stdout)['shortcomings'] == [], whole.said)
    longer = operation('verify-archive', '--retention-days', str(RETENTION_DAYS + 1), env=for_recovery(), ok=False)
    check('and says so when backups are kept longer than it', 'has to be at least' in longer.said, longer.said)


def restore_dump(backup):
    services('stop', 'api')
    services('exec', '-T', 'postgres', 'sh', '-c',
             'dropdb --force -U witness witness && createdb -U witness witness', stdin=subprocess.DEVNULL)
    with backup.open('rb') as archive:
        services('exec', '-T', 'postgres', 'pg_restore', '--exit-on-error', '--no-owner', '-U', 'witness', '-d', 'witness',
                 stdin=archive)
    in_image('api', 'node', 'node_modules/prisma/build/index.js', 'migrate', 'deploy')


def refused_without_all_of_it(stopped):
    """Each of these must leave the restored database closed, and as it was."""
    [first, *_, last] = names = segments()
    before = sql('SELECT count(*) FROM identity_link')

    def refuses(what, why, env):
        result = operation('recover-database', '--stopped-at', stopped, env=env, ok=False)
        check(what, result.returncode != 0 and why in result.said, result.said)
        closed = operation('check-database', ok=False)
        check('and the database stays closed and as it was',
              closed.returncode != 0 and sql('SELECT count(*) FROM identity_link') == before, closed.said)

    service_only = {name: value for name, value in for_recovery().items() if 'RECOVERY' not in name}
    refuses('the service’s own credentials cannot recover it', 'RECOVERY', service_only)

    gap = damaged_copy('gap')
    taken = names[-2]
    store('rm', '--versions', '--force', f'local/{gap}/{ENVIRONMENT}/{taken}')
    refuses('nor can an archive with an entry missing', 'missing', for_recovery(gap))

    cut = damaged_copy('cut')
    known = int(sql('SELECT segment FROM security_journal_state'))
    for name in names[known:]:
        store('rm', '--versions', '--force', f'local/{cut}/{ENVIRONMENT}/{name}')
    refuses('nor one that ends too early', 'stopped', for_recovery(cut))

    changed = damaged_copy('changed')
    path = f'local/{changed}/{ENVIRONMENT}/{taken}'
    signed = store('cat', path).stdout
    content = signed.replace(stopped[:4], '1999', 1)
    assert content != signed
    store('rm', '--versions', '--force', path)
    store('pipe', path, input=content)
    refuses('nor one with an entry that was changed', 'sign', for_recovery(changed))

    twice = damaged_copy('twice')
    store('pipe', f'local/{twice}/{ENVIRONMENT}/{first}', input='{}')
    refuses('nor one with an entry that was written over', 'written over', for_recovery(twice))

    check('the last entry of the real one was never replaced', segments()[-1] == last)


def nothing_came_back(how):
    def one(statement):
        return sql(f'SELECT {statement}') == 't'

    check(f'{how}: the removed sign-in is gone and cannot be used again', one(
        f"NOT EXISTS (SELECT 1 FROM identity_link WHERE id = '{uuid('b2')}')"
        " AND EXISTS (SELECT 1 FROM retired_identity)"))
    check(f'{how}: the account keeps its id and its own sign-in', one(
        f"EXISTS (SELECT 1 FROM identity_link WHERE id = '{uuid('b4')}' AND user_id = '{ANA}' AND personal)"))
    check(f'{how}: the revoked membership is revoked', one(
        f"(SELECT state FROM organisation_membership WHERE id = '{uuid('1a3')}') = 'revoked'"))
    check(f'{how}: the reduced role is reduced', one(
        f"NOT EXISTS (SELECT 1 FROM role_assignment WHERE user_id = '{ANA}' AND role = 'facilitator')"))
    check(f'{how}: the withdrawn consent is withdrawn', one(
        f"(SELECT withdrawn_at IS NOT NULL FROM participant_consent_record WHERE id = '{uuid('601')}')"
        f" AND (SELECT consent_status_summary FROM session_participant WHERE id = '{uuid('401')}') = 'withdrawn'"))
    check(f'{how}: the community’s restriction holds', one(
        f"(SELECT community_restriction_id IS NOT NULL FROM knowledge_entity WHERE id = '{uuid('801')}')"))
    check(f'{how}: what was erased is erased', one(
        f"NOT EXISTS (SELECT 1 FROM co_design_session WHERE id = '{ERASED}')"
        " AND NOT EXISTS (SELECT 1 FROM evidence WHERE content LIKE '%session 02%')"
        " AND NOT EXISTS (SELECT 1 FROM knowledge_entity_attribute WHERE attribute_value LIKE '%session 02%')"))
    check(f'{how}: what nobody touched is still there', one(
        f"EXISTS (SELECT 1 FROM evidence WHERE session_id = '{KEPT}')"))
    check(f'{how}: nobody is signed in', one('NOT EXISTS (SELECT 1 FROM auth_session)'))


def recover(how, stopped):
    said = json.loads(operation('recover-database', '--stopped-at', stopped, env=for_recovery()).stdout)
    log(f'recovered: {json.dumps(said)}')
    nothing_came_back(how)
    start_api()
    for token in ('admin-session', 'ana-work-session', 'ana-home-session', 'ben-session'):
        check(f'{how}: {token} opens nothing any more', ask('GET', '/api/v1/me', token)[0] == 401)
    # The administrator signs in again. Signing in itself is the identity provider's.
    sql(f"""INSERT INTO auth_session (id, session_token_hash, user_id, identity_link_id, authenticated_at, expires_at)
            VALUES (gen_random_uuid(), encode(sha256('fresh-session'), 'hex'), '{ADMIN}', '{uuid('b1')}', now(),
            now() + interval '1 hour')""")
    check(f'{how}: a new session is served', ask('GET', '/api/v1/me', 'fresh-session')[0] == 200)


def graph_after(how):
    check(f'{how}: the graph still has what was erased', graph_has('session 02'))
    status, body = search_graph()
    check(f'{how}: so the API does not read it', (status, body['error']['code']) == (503, 'GRAPH_BEING_REBUILT'), body)
    start('graph-projector')
    until('the worker says why it waits', lambda: 'has to be rebuilt' in services('logs', 'graph-projector').stdout)
    services('stop', 'graph-projector')
    in_image('graph-projector', 'node', 'dist/rebuild.js')
    check(f'{how}: rebuilt, the graph has only what is left', graph_has('session 01') and not graph_has('session 02'))
    status, body = search_graph()
    check(f'{how}: and the API reads it again', status == 200, body)
    start('graph-projector')


def main():
    for image in IMAGES.values():
        run([place.docker, 'image', 'inspect', image])
    # These two are not part of a release artifact, so they may have to be made.
    for image, file, context in ((GRAPH_IMAGE, 'workers/graph-projector/Dockerfile', '.'),
                                 (STORE_IMAGE, HERE / 'store.Dockerfile', HERE)):
        if run([place.docker, 'image', 'inspect', image], ok=False).returncode != 0:
            log(f'building {image}')
            run([place.docker, 'build', '-q', '-f', str(file), '-t', image, str(context)], cwd=ROOT)
    place.make()
    first_installation()
    backup = ordinary_release()

    log('The host itself stops, and its disk is copied')
    snapshot(f'{PROJECT}_postgres-data', f'{PROJECT}_snapshot')
    until('the API notices', lambda: ask('GET', '/api/v1/me', 'admin-session')[0] == 503, 30)
    check('while the database is away every request is refused', not ready())
    start_database()
    until('the API opens again', ready)

    everything_that_must_last()
    archive_outage()
    rights_in_the_archive()

    log('The backup from before all that is restored')
    services('stop', 'api')
    stopped = datetime.now(timezone.utc).isoformat()
    restore_dump(backup)
    refused, said = refuses_to_start('not settled')
    check('the API does not start on a restored backup', refused, said)
    again = operation('enrol-database', '--in-use', 'none', ok=False)
    check('it cannot be enrolled as if it were new', 'enrolled before' in again.said, again.said)
    stuck = in_image('graph-projector', 'node', 'dist/rebuild.js', ok=False)
    check('the graph is not rebuilt from it', stuck.returncode != 0 and 'refused' in stuck.stderr, stuck.stderr)
    refused_without_all_of_it(stopped)
    recover('restored backup', stopped)
    graph_after('restored backup')

    log('The disk is put back as it was, seal and all')
    services('stop', 'api', 'graph-projector')
    stopped = datetime.now(timezone.utc).isoformat()
    snapshot(f'{PROJECT}_snapshot', f'{PROJECT}_postgres-data')
    start_database()
    check('it has the removed sign-in again, and looks settled', sql(
        f"SELECT count(*) FROM identity_link WHERE id = '{uuid('b2')}'") == '1' and sql(
        'SELECT count(*) FROM database_seal') == '1')
    refused = in_image('graph-projector', 'node', 'dist/rebuild.js', ok=False)
    check('the graph is not rebuilt from it before the archive was asked', refused.returncode != 0, refused.stderr)
    refused, said = refuses_to_start('later history')
    check('the API asks the archive, finds that it is old, and does not start', refused, said)
    closed = operation('check-database', ok=False)
    check('and it stays closed', closed.returncode != 0, closed.said)
    recover('old disk', stopped)

    whole = operation('verify-archive', '--retention-days', str(RETENTION_DAYS), env=for_recovery())
    check('after both, the archive is still one whole history', json.loads(whole.stdout)['shortcomings'] == [], whole.said)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='witness-rehearsal-') as temporary:
        place = Place(Path(temporary))
        began = time.monotonic()
        try:
            main()
        finally:
            place.remove()
    log(f'Passed: {len(checked)} checks in {round(time.monotonic() - began)}s, at {SHA}')
    sys.exit(0)
