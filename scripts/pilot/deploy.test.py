"""Exercise the existing deploy script with fake infrastructure; never contacts a host."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[2]
CANDIDATE = "a" * 40
PREVIOUS = "b" * 40
OLD_API = "sha256:" + "1" * 64
OLD_WEB = "sha256:" + "2" * 64
NEW_API = "sha256:" + "3" * 64
NEW_WEB = "sha256:" + "4" * 64

FAKE = r'''#!/usr/bin/env python3
import json, os, sys, hashlib
from pathlib import Path
root = Path(os.environ['FAKE_ROOT'])
name = Path(sys.argv[0]).name
args = sys.argv[1:]
with (root / 'calls').open('a') as log:
    log.write(json.dumps([name, args]) + '\n')
if name == 'git':
    if args == ['rev-parse', '--show-toplevel']: print(root)
    elif args == ['rev-parse', 'HEAD']: print('a' * 40)
    elif args[:1] == ['diff']: sys.exit(0)
    else: sys.exit(3)
elif name == 'docker':
    if args[:1] == ['inspect']:
        print('sha256:' + ('1' if args[-1] == 'api-container' else '2') * 64)
    elif args[:2] == ['image', 'inspect']:
        if args[-1].startswith('ghcr.io/'):
            kind = 'api' if 'witness-api@' in args[-1] else 'web'
            recovery = args[-1].endswith('d'*64) or args[-1].endswith('e'*64)
            labels = {'org.opencontainers.image.revision': ('c' if recovery else ('b' if os.environ.get('WRONG_REVISION') == '1' else 'a')) * 40,
                      'org.opencontainers.image.version': '0.4.1', 'org.opencontainers.image.source': 'https://github.com/scigns/witness'}
            labels.update({'io.witness.web.api-url':'https://api.buildwithwitness.com','io.witness.web.profile':'hybrid'})
            print(json.dumps([{'Id':'sha256:' + (('8' if kind == 'api' else '9') if recovery else ('3' if kind == 'api' else '4')) * 64,
                'RepoDigests': [] if os.environ.get('WRONG_REPO_DIGEST') == '1' else [args[-1]],
                'Os':'linux','Architecture':'amd64','Config':{'Labels': labels, 'Env':['WITNESS_BUILD_ID='+('c' if recovery else 'a')*40]}}]))
    elif args[:1] == ['pull']:
        if os.environ.get('FAIL_PULL') == '1': sys.exit(11)
    elif args[:1] == ['run']:
        if '--input-type=module' in args:
            assert '--network' in args and args[args.index('--network')+1] == 'none'
            json.load(sys.stdin)
            sys.exit(1 if os.environ.get('INVALID_RUNTIME') == '1' else 0)
        files = [root/'services/api-gateway/prisma/schema.prisma', root/'services/api-gateway/prisma/migrations/fixture/migration.sql']
        print(json.dumps([{'path':str(p.relative_to(root/'services/api-gateway/prisma')), 'sha256':hashlib.sha256(p.read_bytes()).hexdigest()} for p in files]))
    elif args[:1] == ['compose']:
        if 'config' in args:
            print(json.dumps({'services':{'api':{'environment':{'SECRET':'fixture-secret','WITNESS_DEPLOYMENT_PROFILE':'hybrid',
                **{key: '' if os.environ.get('MISSING_SUPPLIER') == '1' else 'synthetic fixture' for key in
                ('BILLING_LEGAL_NAME','BILLING_ADDRESS','BILLING_EMAIL','BILLING_BANK_ACCOUNT_NAME','BILLING_BANK_BSB','BILLING_BANK_ACCOUNT_NUMBER')}}},
                'web':{'environment':{'WITNESS_IMAGE_API_URL':'https://api.buildwithwitness.com',
                'WITNESS_IMAGE_PROFILE':'sovereign' if os.environ.get('WRONG_PUBLIC_INPUT') == '1' else 'hybrid','WITNESS_IMAGE_BASE_PATH':''}}}}))
        elif 'ps' in args: print(args[-1] + '-container')
        elif 'exec' in args:
            if 'sh' in args:
                command = args[args.index('sh') + 2]
                if command.startswith('psql -XAtq'):
                    assert 'identity_provider_state' in sys.stdin.read()
                    print(os.environ.get('NOT_ENROLLED', ''))
                    sys.exit(0)
                if command.startswith('pg_restore'):
                    assert args[-1] == 'witness_rehearsal' and sys.stdin.buffer.read().startswith(b'PGDMP')
                    if '1' in (os.environ.get('FAIL_RESTORE'), os.environ.get('FAIL_ARCHIVE')): sys.exit(12)
                print('migration|checksum|finished|')
                sys.exit(0)
            if os.environ.get('FAIL_BACKUP') == '1': sys.exit(7)
            released = (root / 'state').exists() and (root / 'state').read_text() == 'new'
            if os.environ.get('FAIL_BACKUP_AFTER') == '1' and released and 'pg_dump' in args: sys.exit(7)
            if 'pg_restore' in args and os.environ.get('FAIL_ARCHIVE') == '1': sys.exit(9)
            if 'pg_restore' in args: sys.stdin.buffer.read()
            sys.stdout.buffer.write(b'PGDMP synthetic fixture')
        elif 'backup-store' in args:
            if args[args.index('backup-store') + 2].endswith('read-receipts.js'):
                sys.exit(0)
            # What leaves the host: encrypted, with the image that is being released.
            sent = sys.stdin.buffer.read()
            assert sent and b'PGDMP' not in sent and args[args.index('backup-store') + 2].endswith('store-backup.js')
            assert os.environ['WITNESS_BACKUP_IMAGE'] == 'sha256:' + '3' * 64
            if os.environ.get('FAIL_STORE') == '1': sys.exit(13)
        elif 'run' in args:
            # Compose has no --no-build here, and would refuse it.
            assert '--no-build' not in args and args[args.index('--pull') + 1] == 'never'
            files = [args[i + 1] for i, a in enumerate(args[:-1]) if a == '-f']
            image = Path(files[-1]).read_text()
            if 'migrate' in args:
                (root/'migration-image.txt').write_text(image)
                sys.exit(1 if os.environ.get('FAIL_MIGRATION') == '1' else 0)
            if 'sh' not in args:
                sys.exit(1 if os.environ.get('FAIL_CHECK') == '1' else 0)
            script, given = args[args.index('-euc') + 1], args[args.index('-euc') + 3:]
            identity = [one for one in ('hold-identity', 'enrol-identity') if one in script]
            if identity or 'enrol-database' in script:
                # Always the one that is named, and with this release's image.
                assert ('sha256:' + '3' * 64) in image
                assert given[:1] == ['keycloak'] if identity else True
                if '--abandon' not in script: assert given[-1] == 'fixture-environment' and '"$WITNESS_ENVIRONMENT_ID"' in script
                flag = 'FAIL_HOLD' if 'hold-identity' in script else 'FAIL_ENROLMENT'
                if '--abandon' in script: flag = 'FAIL_ABANDON'
                sys.exit(1 if os.environ.get(flag) == '1' else 0)
            assert args[-1] == 'witness_rehearsal' and 'DATABASE_URL=' in args[-3]
            candidate = ('sha256:' + '3' * 64) in image
            assert candidate == ('rehearse-recovery' in args[-3])
            flag = 'FAIL_REHEARSAL' if candidate else 'OLD_RECOVERY'
            sys.exit(1 if os.environ.get(flag) == '1' else 0)
        elif 'up' in args:
            assert '--no-build' in args
            files = [args[i + 1] for i, a in enumerate(args[:-1]) if a == '-f']
            text = Path(files[-1]).read_text()
            recovery = ('sha256:' + '8' * 64) in text
            rollback = ('sha256:' + '1' * 64) in text or recovery
            if not rollback and os.environ.get('FAIL_RECREATE') == '1': sys.exit(10)
            if rollback and os.environ.get('WITNESS_BUILD_ID') != ('c' if recovery else 'b') * 40: sys.exit(8)
            (root / 'state').write_text('recovery' if recovery else ('old' if rollback else 'new'))
    else: sys.exit(3)
elif name == 'curl':
    assert not any(a.startswith('-') and 'k' in a for a in args)
    if args[-1].endswith('/api/build-identity'):
        print(json.dumps({'buildId': ('b' if os.environ.get('WRONG_WEB_BUILD') == '1' else 'a') * 40}))
    if args[-1].endswith('/ready'):
        state = (root / 'state').read_text() if (root / 'state').exists() else 'old'
        wrong = os.environ.get('WRONG_BUILD') == '1'
        build = 'c' * 40 if state == 'recovery' else ('a' * 40 if state == 'new' and not wrong else 'b' * 40)
        print(json.dumps({'status': 'ok', 'buildId': build, 'version': '0.4.0'}))
'''


class DeploySafety(unittest.TestCase):
    def test_wrong_web_artifact_rolls_back(self):
        result, calls, root = self.run_deploy(WRONG_WEB_BUILD='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((root / 'state').read_text(), 'old')

    def run_deploy(self, **flags):
        temporary = tempfile.TemporaryDirectory(prefix="witness-deploy-test-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        for relative in ["scripts/pilot/deploy.sh", "scripts/pilot/backup.sh", "scripts/ops/backup.sh", "scripts/ops/send-backups.sh", "scripts/ops/backup-store-common.sh", "scripts/ops/backup-status.sh", "scripts/ops/identity-backup.sh", "scripts/ops/identity-common.sh", "scripts/release/artifacts.py", "scripts/release/image-build.json"]:
            destination = root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(SOURCE / relative, destination)
        (root / "deployments/cloud-managed").mkdir(parents=True)
        (root / "services/api-gateway/prisma/migrations/fixture").mkdir(parents=True)
        (root / "services/api-gateway/prisma/schema.prisma").write_text('// fixture')
        (root / "services/api-gateway/prisma/migrations/fixture/migration.sql").write_text('SELECT 1;')
        (root / "package.json").write_text(json.dumps({"version": "0.4.1"}))
        (root / ".env").write_text("POSTGRES_USER=fixture\nPOSTGRES_DB=fixture\nPOSTGRES_PASSWORD=fixture\nKEYCLOAK_DB_USER=fixture\nKEYCLOAK_DB_PASSWORD=fixture\nWITNESS_BACKUP_CERTIFICATE=backup.crt\n")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=fixture",
                        "-keyout", os.devnull, "-out", str(root / "backup.crt")], check=True, capture_output=True)
        binary = root / "bin"
        binary.mkdir()
        for name in ["git", "docker", "curl"]:
            script = binary / name
            script.write_text(FAKE)
            script.chmod(0o700)
        import hashlib
        migration_root = root / "services/api-gateway/prisma"
        manifest = {'schema_version':1, 'published':True, 'git_sha':CANDIDATE, 'version':'0.4.1', 'platform':'linux/amd64',
                    'created_at':'2026-10-06T00:00:00Z',
                    'build':{'workflow':'.github/workflows/ci.yml','run_id':'123'},
                    'publication':{'workflow':'.github/workflows/release-artifacts.yml','run_id':'456'},
                    'build_inputs':json.loads((root/'scripts/release/image-build.json').read_text()),
                    'migrations':[{'path':str(p.relative_to(migration_root)), 'sha256':hashlib.sha256(p.read_bytes()).hexdigest()}
                                  for p in [migration_root/'schema.prisma',migration_root/'migrations/fixture/migration.sql']],
                    'images':{kind:{'repository':f'ghcr.io/scigns/witness-{kind}','digest':'sha256:'+digit*64,'oci_revision':CANDIDATE}
                              for kind,digit in [('api','6'),('web','7')]}}
        patch = flags.pop('MANIFEST_PATCH', None)
        if patch: patch(manifest)
        manifest_file = root/'release-manifest.json'
        manifest_file.write_text(json.dumps(manifest))
        environment = dict(os.environ, PATH=f"{binary}:{os.environ['PATH']}", FAKE_ROOT=str(root),
                           WITNESS_ENV_FILE=str(root / ".env"), WITNESS_DEPLOY_EVIDENCE_DIR=str(root / "evidence"),
                           WITNESS_APPROVED_RELEASE_SHA=CANDIDATE, WITNESS_DEPLOY_HEALTH_TIMEOUT_SECONDS="2",
                           WITNESS_RELEASE_MANIFEST=str(manifest_file), WITNESS_APPROVED_ARTIFACT_RUN_ID='456',
                           WITNESS_APPROVED_API_IMAGE='ghcr.io/scigns/witness-api@sha256:'+'6'*64,
                           WITNESS_APPROVED_WEB_IMAGE='ghcr.io/scigns/witness-web@sha256:'+'7'*64,
                           WITNESS_APPROVED_ROLLBACK_RELEASE_SHA=CANDIDATE,
                           WITNESS_APPROVED_ROLLBACK_API_IMAGE=OLD_API, WITNESS_APPROVED_ROLLBACK_WEB_IMAGE=OLD_WEB,
                           WITNESS_PILOT_API_URL="https://api.fixture.example", WITNESS_PILOT_WEB_URL="https://app.fixture.example")
        if flags.pop('WITH_RECOVERY', False):
            import copy
            recovery = copy.deepcopy(manifest)
            recovery['git_sha'] = 'c' * 40
            recovery['publication']['run_id'] = '789'
            for kind, digit in [('api', 'd'), ('web', 'e')]:
                recovery['images'][kind].update(digest='sha256:' + digit * 64, oci_revision='c' * 40)
            recovery_patch = flags.pop('RECOVERY_PATCH', None)
            if recovery_patch: recovery_patch(recovery)
            recovery_file = root / 'recovery-manifest.json'
            recovery_file.write_text(json.dumps(recovery))
            environment.update(WITNESS_ROLLBACK_MANIFEST=str(recovery_file),
                WITNESS_APPROVED_ROLLBACK_SHA='c' * 40,
                WITNESS_APPROVED_ROLLBACK_ARTIFACT_RUN_ID='789',
                WITNESS_APPROVED_ROLLBACK_API_REF='ghcr.io/scigns/witness-api@sha256:'+'d'*64,
                WITNESS_APPROVED_ROLLBACK_WEB_REF='ghcr.io/scigns/witness-web@sha256:'+'e'*64,
                WITNESS_APPROVED_ROLLBACK_API_IMAGE='sha256:'+'8'*64,
                WITNESS_APPROVED_ROLLBACK_WEB_IMAGE='sha256:'+'9'*64)
        environment.update(flags)
        result = subprocess.run(["bash", str(root / "scripts/pilot/deploy.sh")], cwd=root, env=environment, capture_output=True, text=True, timeout=30)
        calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()]
        return result, calls, root

    def test_failed_candidate_uses_compatible_recovery_not_legacy_images(self):
        result, calls, root = self.run_deploy(WITH_RECOVERY=True, WRONG_WEB_BUILD='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((root / 'state').read_text(), 'recovery')
        self.assertIn('rollback succeeded', result.stdout)
        self.assertIn('sha256:'+'8'*64, (root / 'evidence/recovery.txt').read_text())
        self.assertIn(OLD_API, (root / 'evidence/manifest.txt').read_text())
        self.assertTrue((root / 'evidence/recovery-manifest.json').exists())

    def test_incompatible_recovery_refuses_before_backup_or_migration(self):
        result, calls, root = self.run_deploy(WITH_RECOVERY=True,
            RECOVERY_PATCH=lambda m: m.update(migrations=[]))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any('pg_dump' in args or 'up' in args or 'migrate' in args for _, args in calls))

    def test_missing_approval_never_touches_infrastructure(self):
        result, calls, _ = self.run_deploy(WITNESS_APPROVED_RELEASE_SHA="")
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(all(name == "git" for name, _ in calls))

    def test_missing_or_stale_rollback_approval_prevents_mutation(self):
        for flags in [dict(WITNESS_APPROVED_ROLLBACK_RELEASE_SHA=""),
                      dict(WITNESS_APPROVED_ROLLBACK_RELEASE_SHA=PREVIOUS),
                      dict(WITNESS_APPROVED_ROLLBACK_API_IMAGE=NEW_API),
                      dict(WITNESS_APPROVED_ROLLBACK_WEB_IMAGE=NEW_WEB)]:
            with self.subTest(flags=flags):
                result, calls, root = self.run_deploy(**flags)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((root / "evidence").exists())
                self.assertFalse(any(any(action in args for action in ["build", "migrate", "up", "pg_dump"]) for _, args in calls))

    def test_bad_digest_repository_and_sha_refuse_before_pull(self):
        patches = [lambda m: m['images']['api'].update(digest='latest'),
                   lambda m: m['images']['web'].update(repository='ghcr.io/attacker/web'),
                   lambda m: m.update(git_sha=PREVIOUS),
                   lambda m: m.update(migrations=[])]
        for patch in patches:
            result, calls, _ = self.run_deploy(MANIFEST_PATCH=patch)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(any(name=='docker' for name,_ in calls))

    def test_missing_image_and_run_approval_refuse_before_pull(self):
        for flag in ['WITNESS_APPROVED_API_IMAGE','WITNESS_APPROVED_WEB_IMAGE','WITNESS_APPROVED_ARTIFACT_RUN_ID']:
            result, calls, _ = self.run_deploy(**{flag:''})
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(any(name=='docker' for name,_ in calls))

    def test_registry_failure_and_wrong_metadata_refuse_before_backup(self):
        for flag in ['FAIL_PULL', 'WRONG_REVISION', 'WRONG_REPO_DIGEST', 'WRONG_PUBLIC_INPUT']:
            result, calls, _ = self.run_deploy(**{flag:'1'})
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(any(any(action in args for action in ['build','migrate','up','pg_dump']) for _,args in calls))

    def test_invalid_commercial_config_refuses_before_backup_migration_or_recreation(self):
        for flag in ('MISSING_SUPPLIER', 'INVALID_RUNTIME'):
            with self.subTest(flag=flag):
                result, calls, _ = self.run_deploy(**{flag: '1'})
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(any(any(action in args for action in ('pg_dump', 'migrate', 'up'))
                                     for _, args in calls))

    def test_no_build_and_migration_uses_verified_artifact(self):
        result, calls, root = self.run_deploy()
        self.assertEqual(result.returncode, 0, result.stdout+result.stderr)
        self.assertFalse(any('build' in args for _,args in calls))
        pulls = [args[-1] for name,args in calls if name=='docker' and args[:1]==['pull']]
        self.assertEqual(pulls,['ghcr.io/scigns/witness-api@sha256:'+'6'*64,'ghcr.io/scigns/witness-web@sha256:'+'7'*64])
        self.assertIn(NEW_API,(root/'migration-image.txt').read_text())
        self.assertIn(NEW_WEB,(root/'migration-image.txt').read_text())
        for _,args in calls:
            if 'up' in args:
                self.assertIn('--no-build',args)

    def test_success_records_exact_images_and_backs_up_before_migration(self):
        result, calls, root = self.run_deploy()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        manifest = (root / "evidence/manifest.txt").read_text()
        for value in [CANDIDATE, PREVIOUS, OLD_API, OLD_WEB, NEW_API, NEW_WEB]:
            self.assertIn(value, manifest)
        backups = [i for i, (_, args) in enumerate(calls) if "pg_dump" in args]
        migration = next(i for i, (_, args) in enumerate(calls) if "migrate" in args)
        # Both databases before, and both again once the release is served.
        self.assertEqual(len(backups), 4)
        self.assertLess(backups[1], migration)
        served = max(i for i, (_, args) in enumerate(calls) if "up" in args)
        self.assertGreater(backups[2], served)

    def test_wrong_build_rolls_back_exact_previous_images_and_identity(self):
        result, _, root = self.run_deploy(WRONG_BUILD="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("rollback succeeded", result.stdout)
        self.assertEqual((root / "state").read_text(), "old")

    def test_recreate_failure_rolls_back(self):
        result, _, root = self.run_deploy(FAIL_RECREATE="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("rollback succeeded", result.stdout)
        self.assertEqual((root / "state").read_text(), "old")

    def test_invalid_archive_prevents_migration(self):
        result, calls, _ = self.run_deploy(FAIL_ARCHIVE="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any("migrate" in args or "up" in args for _, args in calls))

    def test_restoration_is_rehearsed_before_the_api_is_stopped_and_migrated(self):
        result, calls, root = self.run_deploy()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        flat = [" ".join(args) for _, args in calls]
        # What comes after the release is served is looked at below.
        served = max(i for i, call in enumerate(flat) if " up " in call)
        def last(text): return max(i for i, call in enumerate(flat[:served + 1]) if text in call)
        # The dump is restored while it is taken, and the identity provider's comes after both.
        steps = [last("createdb"), last("pg_restore --exit-on-error"), last("pg_dump"), last("backup-store"), last("rehearse-recovery"),
                 last("dropdb"), last(" stop api"), next(i for i, (_, args) in enumerate(calls) if "migrate" in args),
                 next(i for i, (_, args) in enumerate(calls) if "dist/operations/check-database.js" in args), last(" up ")]
        self.assertEqual(steps, sorted(steps))
        self.assertIn("restoration=rehearsed", (root / "evidence/manifest.txt").read_text())

    def test_the_migrated_database_is_backed_up_and_that_backup_rehearsed(self):
        result, calls, root = self.run_deploy()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        flat = [" ".join(args) for _, args in calls]
        after = flat[max(i for i, call in enumerate(flat) if " up " in call):]
        def at(text): return next(i for i, call in enumerate(after) if text in call)
        steps = [at("createdb"), at("pg_dump"), at("backup-store"), at("rehearse-recovery"),
                 max(i for i, call in enumerate(after) if "dropdb" in call)]
        self.assertEqual(steps, sorted(steps))
        self.assertIn("migrated_restoration=rehearsed", (root / "evidence/manifest.txt").read_text())
        for system in ("witness", "keycloak"):
            self.assertEqual(len(list((root / "evidence/migrated").glob(f"{system}-*.dump.cms"))), 1)
        # Uploaded is not verified, and it says so.
        self.assertIn("verified by nobody yet", result.stdout)
        self.assertIn("confirm-backups.sh", result.stdout)

    def test_a_failed_backup_afterwards_is_told_and_takes_nothing_down(self):
        result, calls, root = self.run_deploy(FAIL_BACKUP_AFTER="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ITS BACKUP FAILED", result.stderr)
        self.assertEqual((root / "state").read_text(), "new")
        self.assertIn("success_without_backup", (root / "deployments/cloud-managed/.deploy-history.log").read_text())
        self.assertIn("dropdb", " ".join(calls[-1][1]))

    def test_what_is_not_enrolled_is_found_before_anything_changes(self):
        for missing in ("database\nidentity", "identity"):
            with self.subTest(missing=missing):
                result, calls, root = self.run_deploy(NOT_ENROLLED=missing)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("WITNESS_FIRST_ENROLMENT", result.stderr)
                self.assertFalse(any(any(action in args for action in ("pg_dump", "migrate", "stop", "up")) for _, args in calls))

    def test_first_enrolment_is_asked_for_and_followed_by_a_backup(self):
        # Nor when it is named, and there is nothing left to enrol.
        for named in ("", "fixture-environment"):
            result, calls, root = self.run_deploy(WITNESS_FIRST_ENROLMENT=named)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(any("enrol-database" in " ".join(args) for _, args in calls))
        result, calls, root = self.run_deploy(WITNESS_FIRST_ENROLMENT="fixture-environment", NOT_ENROLLED="identity")
        self.assertEqual(result.returncode, 0, result.stderr)
        flat = [" ".join(args) for _, args in calls]
        # Only what is missing.
        self.assertFalse(any("enrol-database" in call for call in flat))
        enrolled = next(i for i, call in enumerate(flat) if "enrol-identity" in call)
        self.assertGreater(enrolled, next(i for i, (_, args) in enumerate(calls) if "migrate" in args))
        # Before anybody is served, and only once.
        served = max(i for i, call in enumerate(flat) if " up " in call)
        self.assertEqual(sum("pg_dump" in call for call in flat[enrolled:served]), 2)
        self.assertEqual(sum("pg_dump" in call for call in flat[served:]), 0)
        self.assertTrue(list((root / "evidence/migrated").glob("witness-*.dump.cms")))
        self.assertTrue(list((root / "evidence/migrated").glob("keycloak-*.dump.cms")))

    def holds(self, calls):
        return ["abandon" if "--abandon" in " ".join(args) else "hold"
                for _, args in calls if "hold-identity" in " ".join(args)]

    FIRST = dict(WITNESS_FIRST_ENROLMENT="fixture-environment", NOT_ENROLLED="identity")

    def test_the_identity_provider_is_held_from_before_the_backup_until_somebody_releases_it(self):
        result, calls, root = self.run_deploy(**self.FIRST)
        self.assertEqual(result.returncode, 0, result.stderr)
        flat = [" ".join(args) for _, args in calls]
        steps = [next(i for i, call in enumerate(flat) if text in call)
                 for text in ("hold-identity", "pg_dump", " migrate ", "enrol-identity")]
        self.assertEqual(steps, sorted(steps))
        self.assertEqual(self.holds(calls), ["hold"])
        self.assertIn("release-identity.sh", result.stdout)
        self.assertIn("NOBODY CAN REGISTER", result.stdout)
        # And one that was enrolled before is never held.
        result, calls, root = self.run_deploy()
        self.assertEqual(self.holds(calls), [])
        self.assertNotIn("release-identity.sh", result.stdout)

    def test_a_release_that_ends_before_the_migration_holds_nobody_up(self):
        for flag, outcome in (("FAIL_BACKUP", "backup_failed"), ("FAIL_STORE", "backup_failed"), ("FAIL_REHEARSAL", "rehearsal_failed"),
                              ("OLD_RECOVERY", "rehearsal_failed"), ("FAIL_HOLD", "hold_failed")):
            with self.subTest(flag=flag):
                result, calls, root = self.run_deploy(**self.FIRST, **{flag: "1"})
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(any("migrate" in args or "stop" in args for _, args in calls))
                self.assertEqual(self.holds(calls), ["hold", "abandon"])
                self.assertIn(outcome, (root / "deployments/cloud-managed/.deploy-history.log").read_text())
        result, calls, root = self.run_deploy(**self.FIRST, FAIL_BACKUP="1", FAIL_ABANDON="1")
        self.assertIn("STILL REFUSES EVERY CHANGE", result.stderr)

    def test_a_release_that_ends_after_the_migration_leaves_it_held(self):
        for flag in ("FAIL_MIGRATION", "FAIL_ENROLMENT", "FAIL_CHECK", "WRONG_BUILD"):
            with self.subTest(flag=flag):
                result, calls, root = self.run_deploy(**self.FIRST, **{flag: "1"})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.holds(calls), ["hold"])

    def test_where_nothing_was_on_record_before_there_is_a_backup_between_the_enrolments(self):
        result, calls, root = self.run_deploy(WITNESS_FIRST_ENROLMENT="fixture-environment", NOT_ENROLLED="database\nidentity")
        self.assertEqual(result.returncode, 0, result.stderr)
        flat = [" ".join(args) for _, args in calls]
        first = next(i for i, call in enumerate(flat) if "enrol-database" in call)
        second = next(i for i, call in enumerate(flat) if "enrol-identity" in call)
        self.assertEqual(sum("pg_dump" in call for call in flat[first:second]), 2)
        self.assertTrue(list((root / "evidence/held").glob("keycloak-*.dump.cms")))

    def test_backups_are_only_ever_encrypted_and_leave_the_host(self):
        result, calls, root = self.run_deploy()
        self.assertEqual(result.returncode, 0, result.stderr)
        for system in ("witness", "keycloak"):
            [backup] = (root / "evidence").glob(f"{system}-*[!6]")
            self.assertTrue(backup.name.endswith(".dump.cms"))
            self.assertNotIn(b"PGDMP", backup.read_bytes())
        self.assertEqual(sum(any("store-backup" in arg for arg in args) for _, args in calls), 4)

    def test_a_backup_that_does_not_leave_the_host_stops_the_release(self):
        result, calls, root = self.run_deploy(FAIL_STORE="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not reach the daily backups", result.stderr)
        self.assertFalse(any("migrate" in args or "up" in args or "stop" in args for _, args in calls))
        self.assertIn("dropdb", " ".join(calls[-1][1]))
        self.assertEqual(len(list((root / "evidence").glob("*.dump.cms"))), 2)

    def test_without_a_certificate_there_is_no_backup_and_no_release(self):
        result, calls, root = self.run_deploy(WITNESS_BACKUP_CERTIFICATE="/nonexistent")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("WITNESS_BACKUP_CERTIFICATE", result.stderr)
        self.assertFalse(list((root / "evidence").glob("*.dump*")))
        self.assertFalse(any("migrate" in args or "up" in args for _, args in calls))

    def test_failed_enrolment_starts_nothing(self):
        result, calls, root = self.run_deploy(WITNESS_FIRST_ENROLMENT="fixture-environment",
                                              NOT_ENROLLED="database\nidentity", FAIL_ENROLMENT="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any("up" in args for _, args in calls))
        self.assertIn("enrolment_failed", (root / "deployments/cloud-managed/.deploy-history.log").read_text())

    def test_failed_rehearsal_leaves_production_running_and_no_copy(self):
        for flag in ("FAIL_RESTORE", "FAIL_REHEARSAL", "OLD_RECOVERY"):
            with self.subTest(flag=flag):
                result, calls, root = self.run_deploy(**{flag: "1"})
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(any("migrate" in args or "up" in args or "stop" in args for _, args in calls))
                self.assertIn("dropdb", " ".join(calls[-1][1]))
                failure = "backup_failed" if flag == "FAIL_RESTORE" else "rehearsal_failed"
                self.assertIn(failure, (root / "deployments/cloud-managed/.deploy-history.log").read_text())

    def test_failed_migration_or_refused_database_starts_no_api(self):
        for flag, outcome in (("FAIL_MIGRATION", "migration_failed"), ("FAIL_CHECK", "database_refused")):
            with self.subTest(flag=flag):
                result, calls, root = self.run_deploy(**{flag: "1"})
                self.assertNotEqual(result.returncode, 0)
                self.assertTrue(any("stop" in args for _, args in calls))
                self.assertFalse(any("up" in args for _, args in calls))
                self.assertIn(outcome, (root / "deployments/cloud-managed/.deploy-history.log").read_text())

    def test_failed_backup_prevents_migration_and_recreation(self):
        result, calls, _ = self.run_deploy(FAIL_BACKUP="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any("migrate" in args or "up" in args for _, args in calls))


if __name__ == "__main__":
    unittest.main()
