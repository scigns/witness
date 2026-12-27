#!/usr/bin/env python3
"""Deploys Witness to throwaway containers, loses its database in several ways, and
checks that nothing comes back that was taken away.

It uses the release images, the pilot's own Compose file, backup.sh and deploy.sh,
PostgreSQL 16, Neo4j, and an S3 store with versioning, Object Lock and one set of
rights for each role, and a real Keycloak. Everything has a name of its own and is removed afterwards.
What it leaves out is listed in docs/operations/DATABASE_RELEASE_GATES.md.

    python3 scripts/release/rehearse_recovery.py

Needs Docker, and the images that scripts/release/build-images.sh makes.
"""
import base64
import hashlib
import http.client
import json
import os
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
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
# The least that is accepted, and only for a rehearsal: it is waited for several times.
MAX_LAG_MINUTES = 1
RETENTION_DAYS = 35
# As proposed in docs/operations/BACKUP_LIFECYCLE.md.
BACKUP_DAYS = {'daily': 30, 'weekly': 90, 'monthly': 365}
# As proposed in docs/operations/STORED_FILE_RECOVERY.md.
FILE_DAYS = 750


def uuid(end):
    return '00000000-0000-4000-8000-' + end.rjust(12, '0')


ADMIN, ANA, BEN = (uuid(n) for n in ('a1', 'a2', 'a3'))
ORGANISATION, WORKSPACE = uuid('d1'), uuid('e1')
KEPT, ERASED = uuid('301'), uuid('302')
PAPER = b'%PDF-1.4\nWhat was handed out in session '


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
        self.secrets = {name: secrets.token_hex(16) for name in (
            'writer', 'recovery', 'keeper', 'sender', 'reader', 'verifier', 'files', 'root', 'database', 'graph',
            'identity')}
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

    @staticmethod
    def key_pair():
        private = run(['openssl', 'genpkey', '-algorithm', 'ed25519', '-outform', 'DER'], text=False).stdout
        public = run(['openssl', 'pkey', '-inform', 'DER', '-pubout', '-outform', 'DER'], text=False, input=private).stdout
        return base64.b64encode(private).decode(), base64.b64encode(public).decode()

    def settings(self):
        signing, self.trusted = self.key_pair()
        # Stays with whoever looks after the archive.
        self.keepers_key, checkpoints = self.key_pair()
        # And this one with whoever verifies the backups.
        self.verifiers_key, receipts = self.key_pair()
        password = self.secrets['database']
        return {
            'POSTGRES_USER': 'witness', 'POSTGRES_DB': 'witness', 'POSTGRES_PASSWORD': password,
            'KEYCLOAK_DB_USER': 'keycloak', 'KEYCLOAK_DB_PASSWORD': password,
            'KEYCLOAK_ADMIN': 'administrator', 'KEYCLOAK_ADMIN_PASSWORD': self.secrets['identity'],
            'WITNESS_IDENTITY_DATABASE_URL':
                f'postgresql://witness_identity:{self.secrets["identity"]}@postgres:5432/keycloak',
            'WITNESS_BACKUP_CERTIFICATE': self.folder / 'backup.crt',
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
            'WITNESS_OPERATOR_ALERT_EMAIL': 'operator@witness.invalid',
            'WITNESS_SECURITY_ARCHIVE_SIGNING_KEY': signing,
            'WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS': checkpoints,
            'WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES': MAX_LAG_MINUTES,
            'WITNESS_SECURITY_ARCHIVE_ENDPOINT': 'https://archive:9000', 'WITNESS_SECURITY_ARCHIVE_REGION': 'us-east-1',
            'WITNESS_SECURITY_ARCHIVE_BUCKET': 'security', 'WITNESS_SECURITY_ARCHIVE_FORCE_PATH_STYLE': 'true',
            'WITNESS_SECURITY_ARCHIVE_ACCESS_KEY_ID': 'writer',
            'WITNESS_SECURITY_ARCHIVE_SECRET_ACCESS_KEY': self.secrets['writer'],
            'WITNESS_BACKUP_STORE_ENDPOINT': 'https://archive:9000', 'WITNESS_BACKUP_STORE_REGION': 'us-east-1',
            'WITNESS_BACKUP_STORE_BUCKET': 'backups', 'WITNESS_BACKUP_STORE_FORCE_PATH_STYLE': 'true',
            'WITNESS_BACKUP_STORE_ACCESS_KEY_ID': 'sender',
            'WITNESS_BACKUP_STORE_SECRET_ACCESS_KEY': self.secrets['sender'],
            'S3_ENDPOINT': 'https://archive:9000', 'S3_REGION': 'us-east-1', 'S3_FORCE_PATH_STYLE': 'true',
            'S3_ACCESS_KEY_ID': 'files', 'S3_SECRET_ACCESS_KEY': self.secrets['files'],
            'S3_BUCKET_MEDIA': 'media', 'S3_BUCKET_DOCUMENTS': 'documents', 'ALLOW_OBJECT_STORAGE_EGRESS': 'true',
            'WITNESS_BACKUP_VERIFIER_KEYS': receipts,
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
        # Its key stays with somebody else until there is something to recover.
        run(['openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '2', '-subj', '/CN=backup',
             '-keyout', 'backup.key', '-out', 'backup.crt'], cwd=self.folder)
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


def upload(path, content, token, **fields):
    boundary = secrets.token_hex(16)
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
             for name, value in fields.items()]
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="paper.pdf"\r\n'
                 'Content-Type: application/pdf\r\n\r\n'.encode() + content + f'\r\n--{boundary}--\r\n'.encode())
    request = urllib.request.Request(API + path, b''.join(parts), method='POST', headers={
        'Authorization': f'Bearer {token}', 'Content-Type': f'multipart/form-data; boundary={boundary}'})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as error:
        raise SystemExit(f'[rehearsal] FAILED: the API answered {error.code} {error.read()[:2000]}')


def download(path, token):
    request = urllib.request.Request(API + path, headers={'Authorization': f'Bearer {token}'})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.read()
    except urllib.error.HTTPError:
        return None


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


def sent_to(path):
    """Where a browser that asks for this is sent."""
    connection = http.client.HTTPConnection('127.0.0.1', API_PORT, timeout=30)
    try:
        connection.request('GET', path)
        return connection.getresponse().getheader('Location') or ''
    finally:
        connection.close()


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


def start_identity_provider():
    start('keycloak')
    until('Keycloak answers', lambda: ask_keycloak('realms/witness') == 200, 240)


def ask_keycloak(path):
    said = services('exec', '-T', 'elsewhere', 'node', '-e',
                    'fetch("http://keycloak:8080/" + process.argv[1]).then((r) => console.log(r.status), () => 0)',
                    path, ok=False).stdout.strip()
    return int(said or 0)


def of_the_provider():
    """Only for the commands that enrol or recover it."""
    return {'WITNESS_IDENTITY_ADMIN_DATABASE_URL':
            f'postgresql://witness:{place.secrets["database"]}@postgres:5432/keycloak'}


def recover_identity(how, copy):
    """Until this has run nobody signs in, whatever Keycloak has."""
    start('api')
    until('the API answers', lambda: ask('GET', '/health')[0] == 200)
    check(f'{how}: sign-in stays closed until the identity provider is reconciled',
          'reason=sign_in_closed' in sent_to('/api/v1/auth/login') and not ready())
    if services('ps', '-q', 'keycloak').stdout.strip():
        early = operation('recover-identity', env=of_the_provider(), ok=False)
        check(f'{how}: it cannot be recovered while Keycloak uses it',
              early.returncode != 0 and 'Stop Keycloak' in early.said, early.said)
    services('stop', 'api', 'keycloak')
    said = json.loads(operation('recover-identity', env=of_the_provider()).stdout)
    log(f'recovered: {json.dumps(said)}')
    passwords = int(sql("SELECT count(*) FROM credential WHERE type = 'password'", 'keycloak'))
    check(f'{how}: it is taken for the {copy} copy, with{"" if copy == "current" else "out"} its passwords',
          said['copy'] == copy and (passwords > 0) == (copy == 'current'), said)
    check(f'{how}: accounts keep their ids', people() == place.people)
    closed = sql(f"SELECT NOT enabled FROM user_entity WHERE id = '{place.closed}'", 'keycloak')
    check(f'{how}: who was disabled at Keycloak since the backup stays so',
          closed == 't' and said['revoked'] == (1 if copy == 'restored' else 0), said)
    if copy == 'restored':
        name = f'administrator-{secrets.token_hex(4)}'
        services('run', '--rm', '-T', '--no-deps', '-e', 'NEW_PASSWORD', 'keycloak', 'bootstrap-admin', 'user',
                 '--username', name, '--password:env', 'NEW_PASSWORD', env={'NEW_PASSWORD': secrets.token_hex(16)},
                 stdin=subprocess.DEVNULL, timeout=300)
        check(f'{how}: only the administrator that was just made may use Keycloak', sql(
            "SELECT string_agg(username, ' ') FROM user_entity WHERE enabled AND realm_id ="
            " (SELECT id FROM realm WHERE name = 'master')", 'keycloak') == name)
    start_identity_provider()


def administer(*args, ok=True):
    """With Keycloak's own tool, as its administrator would."""
    tool = '/opt/keycloak/bin/kcadm.sh'
    signed_in = (f'{tool} config credentials --server http://localhost:8080 --realm master '
                 '--user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null')
    return services('exec', '-T', 'keycloak', 'sh', '-c', f'{signed_in} && {tool} "$@"', 'sh', *args, ok=ok)


def identity(name):
    return sql(f"SELECT id FROM user_entity WHERE username = '{name}'", 'keycloak')


def people():
    return sql("SELECT string_agg(u.id, ' ' ORDER BY u.id) FROM user_entity u JOIN realm r ON r.id = u.realm_id"
               " WHERE r.name = 'witness'", 'keycloak')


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
    for bucket in ('media', 'documents'):
        store('mb', f'local/{bucket}')
    for period, days in {**BACKUP_DAYS, 'files': FILE_DAYS}.items():
        store('mb', '--with-lock', f'local/backups-{period}')
        store('retention', 'set', '--default', 'COMPLIANCE', f'{days}d', f'local/backups-{period}')
        store('encrypt', 'set', 'sse-s3', f'local/backups-{period}')
        store('ilm', 'rule', 'add', '--expire-days', str(days + 1), '--noncurrent-expire-days', '1',
              f'local/backups-{period}')
    allowed = {
        'writer': [(['s3:PutObject', 's3:GetObject'], f'security/{ENVIRONMENT}/*')],
        'recovery': [
            (['s3:GetObject', 's3:GetObjectRetention'], 'security*/*'),
            (['s3:ListBucket', 's3:ListBucketVersions', 's3:GetBucketVersioning',
              's3:GetBucketObjectLockConfiguration', 's3:GetEncryptionConfiguration'], 'security*'),
        ],
        'keeper': [
            (['s3:GetObject', 's3:GetObjectRetention'], 'security*/*'),
            (['s3:PutObject'], f'security*/_checkpoints/{ENVIRONMENT}/*'),
            (['s3:ListBucket', 's3:ListBucketVersions', 's3:GetBucketVersioning',
              's3:GetBucketObjectLockConfiguration', 's3:GetEncryptionConfiguration'], 'security*'),
        ],
        'sender': [
            # Each bucket by its whole name: a `*` there would reach into `_receipts/` as well.
            *((['s3:PutObject', 's3:AbortMultipartUpload'], f'backups-{period}/{ENVIRONMENT}/*')
              for period in (*BACKUP_DAYS, 'files')),
            (['s3:GetObject'], f'backups-*/_receipts/{ENVIRONMENT}/*'),
        ],
        'reader': [
            (['s3:GetObject', 's3:GetObjectVersion'], 'backups-*/*'),
            (['s3:ListBucketVersions'], 'backups-*'),
        ],
        'verifier': [
            (['s3:GetObject', 's3:GetObjectVersion', 's3:GetObjectRetention'], 'backups-*/*'),
            (['s3:PutObject'], f'backups-*/_receipts/{ENVIRONMENT}/*'),
            (['s3:ListBucket', 's3:ListBucketVersions', 's3:GetBucketVersioning', 's3:GetLifecycleConfiguration',
              's3:GetBucketObjectLockConfiguration', 's3:GetEncryptionConfiguration'], 'backups-*'),
        ],
        'files': [
            (['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], 'media/*'),
            (['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], 'documents/*'),
            (['s3:ListBucket'], 'media'), (['s3:ListBucket'], 'documents'),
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


def keeper(*args, ok=True, days=RETENTION_DAYS, bucket='security'):
    """Whoever looks after the archive, with their own key and rights and none of the service's."""
    return operation('checkpoint-archive', '--retention-days', str(days), *args, ok=ok, env={
        'WITNESS_SECURITY_ARCHIVE_BUCKET': bucket,
        'WITNESS_SECURITY_ARCHIVE_SIGNING_KEY': '', 'WITNESS_SECURITY_ARCHIVE_ACCESS_KEY_ID': '',
        'WITNESS_SECURITY_ARCHIVE_SECRET_ACCESS_KEY': '', 'WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS': place.trusted,
        'WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY': place.keepers_key,
        'WITNESS_SECURITY_ARCHIVE_INSPECTOR_ACCESS_KEY_ID': 'keeper',
        'WITNESS_SECURITY_ARCHIVE_INSPECTOR_SECRET_ACCESS_KEY': place.secrets['keeper'],
    })


def service_has_closed():
    until('the archive shows that the service has closed',
          lambda: keeper('--service-stopped', ok=False).returncode == 0, 60 * MAX_LAG_MINUTES + 90)


def last_checkpoint(how):
    """Nobody says when the service stopped. The archive's clock has to show it."""
    early = operation('recover-database', env=for_recovery(), ok=False)
    check(f'{how}: it cannot be recovered before the archive shows that the service has closed',
          early.returncode != 0 and 'last checkpoint' in early.said, early.said)
    service_has_closed()


# ── The rehearsal ────────────────────────────────────────────────────────────

def first_installation():
    log('A new installation')
    start_database()
    make_archive()
    start('elsewhere', 'neo4j')
    start_identity_provider()
    check('a new Keycloak has nobody in it', people() == '')
    for name in ('stays', 'leaves'):
        administer('create', 'users', '-r', 'witness', '-s', f'username={name}', '-s', 'enabled=true',
                   '-s', f'email={name}@agency.example', '-s', 'emailVerified=true')
        administer('set-password', '-r', 'witness', '--username', name, '--new-password', secrets.token_hex(16))
    until('Neo4j answers', lambda: services('exec', '-T', 'neo4j', 'cypher-shell', '-u', 'neo4j', '-p',
                                            place.secrets['graph'], 'RETURN 1', ok=False).returncode == 0, 180)
    in_image('api', 'node', 'node_modules/prisma/build/index.js', 'migrate', 'deploy')
    refused, said = refuses_to_start('not enrolled')
    check('the API does not start on a database that was never enrolled', refused, said)
    last = json.loads(operation('enrol-database', '--describe').stdout)['lastActivity']
    operation('enrol-database', '--in-use', last)
    start('api')
    until('the API answers', lambda: ask('GET', '/health')[0] == 200)
    check('it is not ready while its identity provider was never enrolled', not ready())
    enrol_the_identity_provider()
    start_api()
    check('once enrolled, it starts, and the archive has heard of it', len(segments()) > 0)
    services('exec', '-T', 'postgres', 'psql', '-Xq', '-v', 'ON_ERROR_STOP=1', '-U', 'witness', '-d', 'witness',
             input=(HERE / 'seed.sql').read_text())
    for token in ('admin-session', 'ana-work-session', 'ana-home-session', 'ben-session'):
        check(f'{token} opens an account', ask('GET', '/api/v1/me', token)[0] == 200)

    for session, evidence in ((KEPT, uuid('701')), (ERASED, uuid('702'))):
        upload(f'{attachment_of(session, evidence)}', PAPER + session.encode(), 'admin-session')
    place.paper = upload(f'/api/v1/workspaces/{WORKSPACE}/resources/file', PAPER + b'any', 'admin-session', title='Paper')['id']
    check('files that people upload go to the file store', len(stored_files()) == 3)
    [place.erased_file] = [key for key in stored_files() if ERASED.encode() in store('cat', f'local/{key}', text=False).stdout]
    copied = json.loads(files_script('copy-files.sh').stdout)
    check('each has an encrypted copy elsewhere', (copied['files'], copied['copied'], copied['problems']) == (3, 3, []) and all(
        b'%PDF' not in store('cat', f'local/backups-files/{key}', text=False).stdout for key in copies_of_files()), copied)

    start('graph-projector')
    until('the graph has what was confirmed', lambda: graph_has('session 01') and graph_has('session 02'))


def enrol_the_identity_provider():
    """As deploy.sh does it for an installation from before there was such a thing."""
    log('The identity provider is enrolled, and held until a backup from after that is verified')
    pilot = {'cwd': place.checkout, 'env': {**place.environment, 'WITNESS_BACKUP_WITHOUT_FILES': '1'}}
    stays = identity('stays')

    def enrol(ok=True):
        last = json.loads(operation('enrol-identity', '--describe', env=of_the_provider()).stdout)['lastActivity']
        return operation('enrol-identity', '--in-use', last, env=of_the_provider(), ok=ok)

    def is_held(when):
        for what, change in (
            ('nobody can be disabled', ('update', f'users/{stays}', '-r', 'witness', '-s', 'enabled=false')),
            ('nobody can be added', ('create', 'users', '-r', 'witness', '-s', 'username=late')),
            ('no password can be set', ('set-password', '-r', 'witness', '--username', 'stays', '--new-password',
                                        secrets.token_hex(16))),
            ('no rule can be changed', ('update', 'realms/witness', '-s', 'passwordPolicy=length(8)')),
        ):
            refused = administer(*change, ok=False)
            check(f'{when}, {what} at Keycloak', refused.returncode != 0, refused.stdout + refused.stderr)

    refused = enrol(ok=False)
    check('it is not enrolled while it may still change', refused.returncode != 0 and 'hold-identity' in refused.said, refused.said)
    operation('hold-identity', env=of_the_provider())
    is_held('before the backup that precedes the enrolment')
    refused = enrol(ok=False)
    check('nor without a backup from after that', refused.returncode != 0 and 'no backup on record' in refused.said, refused.said)
    run(['bash', 'scripts/pilot/backup.sh', str(place.folder / 'held')], **pilot)
    enrol()
    place.people = people()
    start_api()
    is_held('after the enrolment')
    refused = operation('hold-identity', '--abandon', env=of_the_provider(), ok=False)
    check('it cannot be let go by giving up', refused.returncode != 0 and 'has begun' in refused.said, refused.said)

    release = ['bash', 'scripts/ops/release-identity.sh']
    options = {'cwd': place.checkout, 'env': {**place.environment, 'WITNESS_COMPOSE': '1'}, 'ok': False}
    look_at_backups()
    before = run([*release, str(place.folder / 'held')], **options)
    check('nor by backups from before its enrolment, although they are verified', before.returncode != 0
          and 'Verified by somebody' in before.stdout and 'verified a backup of Witness from after' in before.stderr,
          before.stdout + before.stderr)
    after = place.folder / 'enrolled'
    run(['bash', 'scripts/pilot/backup.sh', str(after)], **pilot)
    uploaded = run([*release, str(after)], **options)
    check('nor by backups that were only uploaded', uploaded.returncode != 0 and 'Not verified' in uploaded.stderr, uploaded.stderr)
    is_held('until they are verified')
    look_at_backups()
    released = run([*release, str(after)], **options)
    check('once both are verified it is let go', released.returncode == 0, released.stdout + released.stderr)
    administer('update', f'users/{stays}', '-r', 'witness', '-s', 'firstName=Somebody')
    # The first of its week and month goes to all three, and those after it only to the daily ones.
    for system in ('keycloak', 'witness'):
        [found] = (place.folder / 'held').glob(f'{system}-*.dump.cms')
        digest = hashlib.sha256(found.read_bytes()).hexdigest()
        check(f'the first backup of {system} is kept for each period', all(
            any(digest in name for name in off_the_host(period)) for period in BACKUP_DAYS))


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
    backup = None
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
    certificate = hashlib.sha256(ssl.PEM_cert_to_DER_cert((place.folder / 'backup.crt').read_text())).hexdigest()
    for when, folder in (('from before', evidence), ('from after', evidence / 'migrated')):
        for system, table in (('keycloak', 'identity_backup'), ('witness', 'witness_backup')):
            [found] = folder.glob(f'{system}-*.dump.cms')
            backup = found if when == 'from before' and system == 'witness' else backup
            digest = hashlib.sha256(found.read_bytes()).hexdigest()
            check(f'its backup of {system} {when} is encrypted, and is on record with its certificate',
                  b'PGDMP' not in found.read_bytes() and sql(
                      f"SELECT certificate_sha256 FROM {table} WHERE sha256 = '{digest}'") == certificate)
            check('and is off the host', any(digest in name for name in off_the_host('daily')))
    check('nothing else is left of either', not list(evidence.rglob('*.dump')) and not list(evidence.rglob('*.tmp')))
    return backup


def attachment_of(session, evidence):
    return f'/api/v1/workspaces/{WORKSPACE}/sessions/{session}/evidence/{evidence}/attachment'


def keys_in(where):
    listing = store('ls', '--recursive', '--json', f'local/{where}').stdout
    return [json.loads(line)['key'] for line in listing.splitlines()]


def stored_files():
    return [f'{bucket}/{key}' for bucket in ('media', 'documents') for key in keys_in(f'{bucket}/')]


def copies_of_files():
    return [f'{ENVIRONMENT}/files/{key}' for key in keys_in(f'backups-files/{ENVIRONMENT}/files/')]


def files_script(name, *args, ok=True, env=None):
    return run(['bash', f'scripts/ops/{name}', *args], cwd=place.checkout, ok=ok, stdin=subprocess.DEVNULL,
               env={**place.environment, 'WITNESS_COMPOSE': '1', **(env or {})})


def look_at_files(ok=True):
    """Whoever looks after the backups, as for those of the databases."""
    result = in_image('backup-store', 'node', 'dist/operations/inspect-files.js', '--days', str(FILE_DAYS),
                      '--backup-days', str(max(BACKUP_DAYS.values())), ok=ok,
                      env={'WITNESS_BACKUP_IMAGE': IMAGES['api'], 'WITNESS_BACKUP_STORE_ACCESS_KEY_ID': '',
                           'WITNESS_BACKUP_STORE_SECRET_ACCESS_KEY': '',
                           'WITNESS_BACKUP_STORE_VERIFIER_ACCESS_KEY_ID': 'verifier',
                           'WITNESS_BACKUP_STORE_VERIFIER_SECRET_ACCESS_KEY': place.secrets['verifier']})
    result.said = result.stdout + result.stderr
    return result


def shown_state():
    """What people are told of the paper, by the list they find it in."""
    found = done(ask('GET', f'/api/v1/workspaces/{WORKSPACE}/resources', 'fresh-session'))['resources']
    return next(one['fileState'] for one in found if one['id'] == place.paper)


def files_lost(how):
    log(f'{how}: the file store is lost as well')
    check(f'{how}: the erased file was not in it any more', not any(
        ERASED.encode() in store('cat', f'local/{key}', text=False).stdout for key in stored_files()))
    for bucket in ('media', 'documents'):
        store('rm', '--recursive', '--force', f'local/{bucket}/')
    paper = f'/api/v1/workspaces/{WORKSPACE}/resources/{place.paper}/content'
    recording = f'{attachment_of(KEPT, uuid("701"))}/content'
    check(f'{how}: no file is said to be recovered before it was compared', shown_state() == 'unverified')
    check(f'{how}: nothing is left of the files', stored_files() == [] and download(paper, 'fresh-session') is None)
    looked = files_script('recover-files.sh', '--check', ok=False)
    check(f'{how}: it is said which are gone, and nothing is changed',
          looked.returncode != 0 and len(json.loads(looked.stdout)['lost']) == 2 and stored_files() == [], looked.stdout)
    check(f'{how}: and people see that it is missing', shown_state() == 'missing')
    no_key = files_script('recover-files.sh', str(place.certificates / 'private.key'), env=for_reading(), ok=False)
    check(f'{how}: no other key opens a copy',
          no_key.returncode != 0 and json.loads(no_key.stdout)['broughtBack'] == 0, no_key.stdout + no_key.stderr)
    # One of them comes back, and the copy of the other is not what it was. Object Lock keeps the
    # real one from that, so what is damaged is only what the database says of it.
    damaged = f"UPDATE file_copy SET sealed_sha256 = %s WHERE resource_id = '{place.paper}'"
    right = sql(f"SELECT sealed_sha256 FROM file_copy WHERE resource_id = '{place.paper}'")
    sql(damaged % "repeat('0', 64)")
    part = files_script('recover-files.sh', str(place.folder / 'backup.key'), env=for_reading(), ok=False)
    found = json.loads(part.stdout)
    check(f'{how}: a recovery that brings back only some is not complete, and says of which', part.returncode != 0
          and (found['broughtBack'], found['lost'], found['complete']) == (1, [f'resource {place.paper}'], False)
          and shown_state() == 'missing' and sql('SELECT completed_at IS NULL FROM file_recovery') == 't', part.stdout)
    sql(damaged % f"'{right}'")
    said = json.loads(files_script('recover-files.sh', str(place.folder / 'backup.key'), env=for_reading()).stdout)
    check(f'{how}: every file that the database still has a record of is back',
          (said['broughtBack'], said['whole'], said['lost'], said['altered'], said['complete']) == (1, 1, [], [], True)
          and shown_state() == 'available', said)
    check(f'{how}: and people can open them, as they were', download(paper, 'fresh-session') == PAPER + b'any'
          and download(recording, 'fresh-session') == PAPER + KEPT.encode())
    check(f'{how}: what was erased did not come back', len(stored_files()) == 2 and not any(
        ERASED.encode() in store('cat', f'local/{key}', text=False).stdout for key in stored_files()))

    # The file store is put back to an earlier state of its own, and has what nobody knows.
    stranger = f'documents/{secrets.token_hex(4)}-0000-4000-8000-000000000000/resource/{uuid("999")}'
    for key in (place.erased_file, stranger):
        store('pipe', f'local/{key}', input=f'%PDF {ERASED}')
    looked = files_script('recover-files.sh', '--check', ok=False)
    found = json.loads(looked.stdout)
    check(f'{how}: what was erased, and is there again, is found', looked.returncode != 0
          and (found['erased'], found['quarantined']) == ([place.erased_file], [stranger]), looked.stdout)
    said = json.loads(files_script('recover-files.sh', str(place.folder / 'backup.key'), env=for_reading()).stdout)
    left = stored_files()
    check(f'{how}: and deleted, by what the security archive has of its erasure',
          said['erased'] == [place.erased_file] and place.erased_file not in left, said)
    check(f'{how}: a file of an organisation that nobody knows is kept, and put in quarantine', stranger in left
          and said['ofUnknownOrganisations'] == 1 and said['complete'] and sql(
              f"SELECT organisation_known FROM quarantined_file WHERE storage_key = '{stranger.split('/', 1)[1]}'") == 'f', said)
    store('rm', f'local/{stranger}')

    [altered] = [key for key in stored_files() if place.paper in key]
    # As long as what it was, and it has a copy that is whole.
    store('pipe', f'local/{altered}', input=(PAPER + b'any').decode().replace('any', 'one'))
    nightly = files_script('copy-files.sh', env={'WITNESS_FILE_VERIFY_DAYS': '1'}, ok=False)
    check(f'{how}: a file that was altered and kept its size is found by the nightly run', nightly.returncode != 0
          and json.loads(nightly.stdout)['problems'] == [{'file': f'resource {place.paper}', 'problem': 'altered'}],
          nightly.stdout + nightly.stderr)
    check(f'{how}: and is served to nobody', shown_state() == 'altered' and download(paper, 'fresh-session') is None)
    seen = files_script('recover-files.sh', str(place.folder / 'backup.key'), env=for_reading(), ok=False)
    check(f'{how}: a file that somebody altered is reported, and left for somebody to look at',
          seen.returncode != 0 and json.loads(seen.stdout)['altered'] == [f'resource {place.paper}'], seen.stdout)
    files_script('recover-files.sh', '--replace-altered', str(place.folder / 'backup.key'), env=for_reading())
    check(f'{how}: and replaced when they say so', download(paper, 'fresh-session') == PAPER + b'any'
          and shown_state() == 'available')


def uploaded_is_not_verified():
    log('Whether anybody but the production host has seen the backups')
    evidence = place.folder / 'evidence'
    options = {'cwd': place.checkout, 'env': {**place.environment, 'WITNESS_COMPOSE': '1'}, 'ok': False}
    confirm = ['bash', 'scripts/ops/confirm-backups.sh', str(evidence)]
    refused = run(confirm, **options)
    check('what was uploaded is not confirmed by that', refused.returncode != 0 and 'Not verified' in refused.stderr, refused.stderr)
    copies = list((evidence / 'migrated').glob('*.dump.cms'))
    for copy in copies:
        os.utime(copy, (time.time() - 20 * 86400,) * 2)
    send = ['bash', 'scripts/ops/send-backups.sh', str(evidence / 'migrated')]
    kept = run(send, **options)
    check('and no local copy is deleted by it, however old', kept.returncode == 0 and all(
        copy.exists() for copy in copies), kept.stdout + kept.stderr)
    found = look_at_backups()
    periods = json.loads(found.stdout)['periods']
    check('whoever verifies them reads each to its end, and signs for it', len(periods['daily']['verified']) >= 4 and all(
        one['receipts'] == one['count'] > 0 for one in periods.values()), found.said)
    confirmed = run(confirm, **options)
    check('then they are confirmed', confirmed.returncode == 0, confirmed.stdout + confirmed.stderr)
    ended = run(send, **options)
    check('and an old local copy may go', ended.returncode == 0 and not any(
        copy.exists() for copy in copies), ended.stdout + ended.stderr)


def off_the_host(period):
    listing = store('ls', '--json', f'local/backups-{period}/{ENVIRONMENT}/').stdout
    return [json.loads(line)['key'] for line in listing.splitlines()]


def look_at_backups(ok=True, days=None):
    """Whoever looks after the backups, with their own rights, and neither a key nor the database."""
    days = days or BACKUP_DAYS
    result = in_image('backup-store', 'node', 'dist/operations/inspect-backups.js',
                      *(part for period, n in days.items() for part in (f'--{period}-days', str(n))), ok=ok,
                      env={'WITNESS_BACKUP_IMAGE': IMAGES['api'], 'WITNESS_BACKUP_STORE_ACCESS_KEY_ID': '',
                           'WITNESS_BACKUP_STORE_SECRET_ACCESS_KEY': '',
                           'WITNESS_BACKUP_STORE_VERIFIER_ACCESS_KEY_ID': 'verifier',
                           'WITNESS_BACKUP_STORE_VERIFIER_SECRET_ACCESS_KEY': place.secrets['verifier'],
                           'WITNESS_BACKUP_VERIFIER_SIGNING_KEY': place.verifiers_key})
    result.said = result.stdout + result.stderr
    return result


def for_reading():
    return {'WITNESS_BACKUP_IMAGE': IMAGES['api'], 'WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID': 'reader',
            'WITNESS_BACKUP_STORE_READER_SECRET_ACCESS_KEY': place.secrets['reader']}


def rights_over_the_backups():
    log('What the production host could do to the backups')
    sent = f'backups-daily/{ENVIRONMENT}/{off_the_host("daily")[0]}'
    version = json.loads(store('ls', '--versions', '--json', f'local/{sent}').stdout.splitlines()[0])['versionId']
    for what, command in (
        ('list them', ('ls', f'sender/backups-daily/{ENVIRONMENT}/')),
        ('read one', ('cat', f'sender/{sent}')),
        ('delete one', ('rm', f'sender/{sent}')),
        ('delete a version', ('rm', '--version-id', version, f'sender/{sent}')),
        ('shorten how long one is kept', ('retention', 'set', '--version-id', version, 'GOVERNANCE', '1d', f'sender/{sent}')),
        ('reach the security archive', ('ls', 'sender/security/')),
    ):
        refused = store(*command, ok=False)
        check(f'it cannot {what}', refused.returncode != 0, refused.stdout)
    copy = copies_of_files()[0]
    for what, command in (
        ('list the copies of files', ('ls', f'sender/backups-files/{ENVIRONMENT}/files/')),
        ('read one', ('cat', f'sender/backups-files/{copy}')),
        ('delete one', ('rm', f'sender/backups-files/{copy}')),
    ):
        refused = store(*command, ok=False)
        check(f'it cannot {what}', refused.returncode != 0, refused.stdout)
    seen = look_at_files()
    found = json.loads(seen.stdout)
    check('seen from outside, every copy of a file is whole, locked, and lasts long enough',
          found['verified'] >= 2 and found['problems'] == [], seen.said)
    check('and every backup of Witness from since there are copies has those that it needs',
          found['backups'] >= 2, seen.said)
    forced = store('rm', '--version-id', version, '--bypass', f'local/{sent}', ok=False)
    check('not even the store’s administrator can delete one before its time', forced.returncode != 0, forced.stdout)
    refused = store('pipe', f'reader/backups-daily/{ENVIRONMENT}/x', input='x', ok=False)
    check('whoever reads them can add nothing', refused.returncode != 0, refused.stdout)
    receipt = f'backups-daily/_receipts/{ENVIRONMENT}/{off_the_host("daily")[0]}.json'
    check('it can read what was signed about one', store('cat', f'sender/{receipt}').returncode == 0)
    for what, command in (('sign for one itself', ('pipe', f'sender/{receipt.replace("keycloak", "x")}')),
                          ('replace a receipt', ('pipe', f'sender/{receipt}'))):
        refused = store(*command, ok=False, input='{}')
        check(f'it cannot {what}', refused.returncode != 0, refused.stdout)
    refused = store('pipe', f'verifier/backups-daily/{ENVIRONMENT}/x', input='x', ok=False)
    check('whoever verifies them can add no backup', refused.returncode != 0, refused.stdout)
    refused = store('rm', '--version-id', version, f'verifier/{sent}', ok=False)
    check('and can delete none', refused.returncode != 0, refused.stdout)
    whole = look_at_backups()
    found = json.loads(whole.stdout)
    check('seen from outside, they are whole, locked, and will end', found['problems'] == [] and all(
        one['receipts'] == one['count'] for one in found['periods'].values()), whole.said)
    longer = look_at_backups(ok=False, days={**BACKUP_DAYS, 'daily': 60})
    check('and it is said when they are kept for less than was agreed',
          longer.returncode != 0 and 'has to be at least 60' in longer.said, longer.said)


def brought_back(folder):
    """The newest of each, from the store alone."""
    fetch = ['bash', 'scripts/ops/fetch-backup.sh']
    options = {'cwd': place.checkout, 'env': {**place.environment, **for_reading(), 'WITNESS_COMPOSE': '1'}}
    listed = [line.split() for line in run([*fetch, '--list'], **options).stdout.splitlines()]
    names = [max(name for period, name, *_ in listed if period == 'daily' and name.startswith(system))
             for system in ('witness', 'keycloak')]
    for name in names:
        run([*fetch, 'daily', name, str(folder)], **options)
    return [folder / name for name in names]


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
    done(ask('PUT', f'/api/v1/workspaces/{WORKSPACE}/retention', 'admin-session', {'months': 12}))
    erasure = f'/api/v1/workspaces/{WORKSPACE}/retention/co_design_session/{ERASED}/erasure'
    plan = done(ask('GET', erasure, 'admin-session'))['plan']
    done(ask('POST', erasure, 'admin-session', {'plan': plan}))
    # At Keycloak itself, which is told so only once the archive has it.
    place.closed = identity('leaves')
    # Its connections were cut when the host stopped, and it finds out one by one.
    until('Keycloak has its database again', lambda: administer(
        'get', f'users/{place.closed}', '-r', 'witness', ok=False).returncode == 0)
    administer('update', f'users/{place.closed}', '-r', 'witness', '-s', 'enabled=false')
    check('what Keycloak closed is in the archive the moment that Keycloak says so', sql(
        "SELECT NOT enabled AND archived_sequence = sequence FROM provider_identity, security_journal_state "
        f"WHERE provider_identity.id = '{place.closed}'") == 't')
    # Recorded by stewards, with no route of its own yet.
    sql(f"""UPDATE knowledge_entity SET community_restriction_id = gen_random_uuid(), sensitivity_class = 'restricted'
            WHERE id = '{uuid('801')}'""")
    until('the archive has it all', lambda: sql(
        'SELECT archived_sequence = sequence FROM security_journal_state') == 't', 30)


def archive_outage():
    log(f'The archive cannot be reached for {MAX_LAG_MINUTES} minutes')
    check('until then people are served', ask('GET', '/api/v1/me', 'admin-session')[0] == 200)
    services('stop', 'archive')
    withdrawal = ('POST', f'/api/v1/workspaces/{WORKSPACE}/sessions/{KEPT}/participants/{uuid("401")}/consent/withdraw',
                  'admin-session', {'expectedVersion': 1})
    status, body = ask(*withdrawal)
    check('a withdrawal is in force at once', sql(
        f"SELECT withdrawn_at IS NOT NULL FROM participant_consent_record WHERE id = '{uuid('601')}'") == 't')
    check('and nobody is told that it is final', (status, body['error']['code']) == (
        503, 'SECURITY_CHANGE_NOT_CONFIRMED'), body)
    until('the API closes', lambda: ask('GET', '/api/v1/me', 'admin-session')[0] == 503, 60 * MAX_LAG_MINUTES + 60)
    status, body = ask('GET', '/api/v1/me', 'admin-session')
    check('without the archive every request is refused', (status, body['error']['code']) == (503, 'ACCESS_RESTRICTED'))
    start('archive')
    until('the API opens again', lambda: ask('GET', '/api/v1/me', 'admin-session')[0] == 200)
    # Sign-in waits for its own next look at the identity provider's database.
    until('sign-in opens again', ready, 30)
    checked.append('it opens again by itself once the archive answers')
    status, body = ask(*withdrawal)
    check('and answers about the withdrawal again', status not in (0, 503), body)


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
    vouched = f'security/_checkpoints/{ENVIRONMENT}/{"9" * 12}-0.json'
    for who, what in (('writer', 'the service'), ('recovery', 'whoever recovers it')):
        refused = store('pipe', f'{who}/{vouched}', input='{}', ok=False)
        check(f'{what} cannot make a checkpoint', refused.returncode != 0, refused.stdout)
    refused = store('pipe', f'keeper/security/{ENVIRONMENT}/{"9" * 12}.json', input='{}', ok=False)
    check('its keeper can add nothing but checkpoints', refused.returncode != 0, refused.stdout)
    refused = store('rm', '--version-id', version, f'keeper/{first}', ok=False)
    check('and can delete nothing either', refused.returncode != 0, refused.stdout)
    whole = keeper()
    check('its keeper finds it whole and protected, and hears from the service',
          json.loads(whole.stdout)['shortcomings'] == [], whole.said)
    longer = keeper(ok=False, days=RETENTION_DAYS + 1)
    check('and says so when backups are kept longer than it', 'has to be at least' in longer.said, longer.said)


def restore(backup, env=None, ok=True):
    result = run(['bash', 'scripts/ops/restore.sh', str(backup), str(place.folder / 'backup.key')], cwd=place.checkout, ok=ok,
                 env={**place.environment, 'WITNESS_COMPOSE': '1', 'WITNESS_BACKUP_IMAGE': IMAGES['api'],
                      **(for_recovery() if env is None else env)})
    result.said = result.stdout + result.stderr
    return result


def restore_dump(backup):
    services('stop', 'api')
    services('exec', '-T', 'postgres', 'sh', '-c',
             'dropdb --force -U witness witness && createdb -U witness witness', stdin=subprocess.DEVNULL)
    restore(backup)
    in_image('api', 'node', 'node_modules/prisma/build/index.js', 'migrate', 'deploy')


def restore_only_what_is_on_record(backup):
    """The host has the certificate, so whoever has the host can make a file that the key opens."""
    keeper()
    services('stop', 'api')
    before = sql('SELECT count(*) FROM audit_event')
    forged = place.folder / 'witness-20260101T000000Z.dump.cms'
    run(['openssl', 'cms', '-encrypt', '-binary', '-stream', '-aes-256-gcm', '-outform', 'DER',
         '-recip', str(place.folder / 'backup.crt'), '-out', str(forged)], input='DROP SCHEMA public CASCADE;')
    # Even where somebody has said that the database may be overwritten.
    sure = {**for_recovery(), 'WITNESS_RESTORE_CONFIRM': 'witness'}
    refused = restore(forged, sure, ok=False)
    check('a backup that the archive does not know is refused before any of it is run', refused.returncode != 0
          and 'no such backup' in refused.said and 'Nothing was decrypted' in refused.said, refused.said)
    refused = restore(backup, {'WITNESS_RESTORE_CONFIRM': 'witness'}, ok=False)
    check('and so is every one, without the credentials to ask', refused.returncode != 0 and 'RECOVERY' in refused.said, refused.said)
    check('the database is as it was', sql('SELECT count(*) FROM audit_event') == before)


def refused_without_protection():
    """The whole archive, checkpoints and all, where each time one thing does not protect it."""
    lock = ('mb', '--with-lock')
    kept = ('retention', 'set', '--default', 'COMPLIANCE', f'{RETENTION_DAYS}d')
    encrypted = ('encrypt', 'set', 'sse-s3')
    for label, what, why, settings in (
        ('unversioned', 'versioning', 'Versioning is not on', (('mb',), encrypted)),
        ('unlocked', 'Object Lock', 'Object Lock is not on', (('mb',), ('version', 'enable'), encrypted)),
        ('liftable', 'a lock that nobody can lift', 'not in compliance mode',
         (lock, ('retention', 'set', '--default', 'GOVERNANCE', f'{RETENTION_DAYS}d'), encrypted)),
        ('short', 'enough retention', 'has to be at least',
         (lock, ('retention', 'set', '--default', 'COMPLIANCE', f'{RETENTION_DAYS - 1}d'), encrypted)),
        ('plain', 'encryption', 'Default encryption is not on', (lock, kept)),
        ('late', 'a lock on what it had before', 'locked', None),
    ):
        bucket = f'security-{label}'
        on = f'local/{bucket}'
        for setting in settings or (lock, encrypted):
            store(*setting, on)
        store('cp', '--recursive', 'local/security/', f'{on}/')
        if settings is None:
            # Everything is as it should be, but only from now on.
            store(*kept, on)
            # And nobody has looked at it before.
            store('rm', '--recursive', '--versions', '--force', f'{on}/_checkpoints/')
        found = keeper('--service-stopped', ok=False, bucket=bucket)
        check(f'without {what} its keeper makes no checkpoint',
              found.returncode != 0 and why in found.said and json.loads(found.stdout)['checkpoint'] is None, found.said)
        refused = operation('recover-database', env=for_recovery(bucket), ok=False)
        expected = 'no checkpoint' if settings is None else 'not protected'
        check('and nothing is recovered from it, whatever was vouched for before',
              refused.returncode != 0 and expected in refused.said, refused.said)


def refused_without_all_of_it():
    """Each of these must leave the restored database closed, and as it was."""
    [first, *_, last] = names = segments()
    before = sql('SELECT count(*) FROM identity_link')

    def refuses(what, why, env):
        result = operation('recover-database', env=env, ok=False)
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
    refuses('nor one that ends too early', 'Something is missing', for_recovery(cut))

    changed = damaged_copy('changed')
    path = f'local/{changed}/{ENVIRONMENT}/{taken}'
    signed = store('cat', path).stdout
    content = signed.replace(ENVIRONMENT, 'rehearsal-other', 1)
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


def recover(how, copy):
    said = json.loads(operation('recover-database', env=for_recovery()).stdout)
    log(f'recovered: {json.dumps(said)}')
    nothing_came_back(how)
    recover_identity(how, copy)
    start_api()
    for token in ('admin-session', 'ana-work-session', 'ana-home-session', 'ben-session'):
        check(f'{how}: {token} opens nothing any more', ask('GET', '/api/v1/me', token)[0] == 401)
    # The administrator signs in again. Signing in itself is the identity provider's.
    sql(f"""INSERT INTO auth_session (id, session_token_hash, user_id, identity_link_id, authenticated_at, expires_at)
            VALUES (gen_random_uuid(), encode(sha256('fresh-session'), 'hex'), '{ADMIN}', '{uuid('b1')}', now(),
            now() + interval '1 hour')""")
    check(f'{how}: people are sent to sign in again',
          sent_to('/api/v1/auth/login').startswith('https://identity.invalid/realms/witness/'))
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


def host_lost_at_once():
    log('The host is lost the moment somebody was told that it is done')
    third, fourth = uuid('303'), uuid('304')
    sql(f"""INSERT INTO co_design_session SELECT (r).* FROM (SELECT jsonb_populate_record(s, jsonb_build_object('id', n)) r
              FROM co_design_session s, unnest(ARRAY['{third}', '{fourth}']) n WHERE id = '{KEPT}') x;
            INSERT INTO session_participant SELECT (r).* FROM (SELECT jsonb_populate_record(s, jsonb_build_object(
              'id', '{uuid("403")}', 'session_id', '{third}', 'withdrawn_at', NULL, 'consent_status_summary', 'granted')) r
              FROM session_participant s WHERE id = '{uuid("401")}') x;
            INSERT INTO participant_consent_record SELECT (r).* FROM (SELECT jsonb_populate_record(s, jsonb_build_object(
              'id', '{uuid("603")}', 'session_id', '{third}', 'participant_id', '{uuid("403")}', 'withdrawn_at', NULL,
              'withdrawal_reason', NULL, 'version', 1)) r FROM participant_consent_record s WHERE id = '{uuid("601")}') x""")
    backups = place.folder / 'before-the-loss'
    run(['bash', 'scripts/pilot/backup.sh', str(backups)], cwd=place.checkout, env=place.environment)
    done(ask('PUT', f'/api/v1/workspaces/{WORKSPACE}/retention', 'fresh-session', {'months': 12}))
    erasure = f'/api/v1/workspaces/{WORKSPACE}/retention/co_design_session/{fourth}/erasure'
    plan = done(ask('GET', erasure, 'fresh-session'))['plan']
    containers = [services('ps', '-q', name).stdout.strip() for name in ('api', 'postgres', 'keycloak')]

    answers = [
        ask('POST', f'/api/v1/organisations/{ORGANISATION}/memberships/{uuid("1a2")}/status', 'fresh-session',
            {'action': 'revoke'}),
        ask('POST', f'/api/v1/workspaces/{WORKSPACE}/sessions/{third}/participants/{uuid("403")}/consent/withdraw',
            'fresh-session', {'expectedVersion': 1}),
        ask('POST', erasure, 'fresh-session', {'plan': plan}),
    ]
    run([place.docker, 'kill', '--signal', 'KILL', *containers])
    check('a revocation, a withdrawal and an erasure were each said to be done',
          all(status == 200 for status, _ in answers), answers)
    services('rm', '-f', '-s', 'api', 'postgres', 'keycloak', 'graph-projector')
    run([place.docker, 'volume', 'rm', f'{PROJECT}_postgres-data'])
    check('nothing is left of that database', run(
        [place.docker, 'volume', 'inspect', f'{PROJECT}_postgres-data'], ok=False).returncode != 0)
    # The backups that were on it are lost as well.
    shutil.rmtree(backups)
    shutil.rmtree(place.folder / 'evidence')
    backup, identities = brought_back(place.folder / 'brought-back')
    check('lost host: both backups come back from the store, whole', backup.exists() and identities.exists())

    start_database()
    refused = restore(backup, ok=False)
    check('lost host: it is not restored before somebody vouches for the archive’s record of it',
          refused.returncode != 0 and 'have another checkpoint made' in refused.said, refused.said)
    vouched = keeper(ok=False)
    check('lost host: its keeper does, whether or not the service is known to have stopped',
          json.loads(vouched.stdout)['checkpoint'] is not None, vouched.said)
    restore_dump(backup)
    inside = (
        ('the revocation', f"(SELECT state FROM organisation_membership WHERE id = '{uuid('1a2')}') = 'revoked'"),
        ('the withdrawal', f"(SELECT withdrawn_at IS NOT NULL FROM participant_consent_record WHERE id = '{uuid('603')}')"),
        ('the erasure', f"NOT EXISTS (SELECT 1 FROM co_design_session WHERE id = '{fourth}')"),
    )
    for what, statement in inside:
        check(f'lost host: the backup knows nothing of {what}', sql(f'SELECT {statement}') == 'f')
    # By now that may have been long enough ago for the first one.
    service_has_closed()
    operation('recover-database', env=for_recovery())
    for what, statement in inside:
        check(f'lost host: {what} is in force', sql(f'SELECT {statement}') == 't')
    command = ['bash', 'scripts/ops/identity-restore.sh', str(identities)]
    options = {'cwd': place.checkout, 'env': {**place.environment, 'WITNESS_COMPOSE': '1'}}
    wrong = run([*command, str(place.certificates / 'private.key')], ok=False, **options)
    check('lost host: the backup opens with no other key', wrong.returncode != 0 and 'as it was' in wrong.stderr, wrong.stderr)
    run([*command, str(place.folder / 'backup.key')], **options)
    start('keycloak')
    until('Keycloak is refused', lambda: 'permission denied for database' in services('logs', 'keycloak').stdout, 120)
    check('lost host: Keycloak cannot use what was restored before it is reconciled', ask_keycloak('realms/witness') == 0)
    services('rm', '-f', '-s', 'keycloak')
    recover_identity('lost host', 'restored')
    start_api()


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
    uploaded_is_not_verified()

    log('The host itself stops, and its disk is copied')
    snapshot(f'{PROJECT}_postgres-data', f'{PROJECT}_snapshot')
    until('the API notices', lambda: ask('GET', '/api/v1/me', 'admin-session')[0] == 503, 30)
    check('while the database is away every request is refused', not ready())
    start_database()
    until('the API opens again', ready)

    everything_that_must_last()
    archive_outage()
    rights_in_the_archive()
    rights_over_the_backups()

    log('The backup from before all that is restored')
    restore_only_what_is_on_record(backup)
    restore_dump(backup)
    refused, said = refuses_to_start('not settled')
    check('the API does not start on a restored backup', refused, said)
    again = operation('enrol-database', '--in-use', 'none', ok=False)
    check('it cannot be enrolled as if it were new', 'enrolled before' in again.said, again.said)
    stuck = in_image('graph-projector', 'node', 'dist/rebuild.js', ok=False)
    check('the graph is not rebuilt from it', stuck.returncode != 0 and 'refused' in stuck.stderr, stuck.stderr)
    last_checkpoint('restored backup')
    refused_without_all_of_it()
    refused_without_protection()
    recover('restored backup', 'current')
    files_lost('restored backup')
    graph_after('restored backup')

    log('The disk is put back as it was, seal and all')
    services('stop', 'api', 'graph-projector')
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
    last_checkpoint('old disk')
    recover('old disk', 'restored')

    host_lost_at_once()
    whole = keeper()
    check('after all three, the archive is still one whole history', json.loads(whole.stdout)['shortcomings'] == [], whole.said)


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
