#!/usr/bin/env python3
"""Read-only offline exercise for the primary companion. Use python3 -IB drill.py."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch


ROOT = Path(__file__).resolve().parent
UNIT = 'hub-tunnel.service'
SCRIPT = ROOT / 'primary.py'


def disallow_external(event, args):
    if event in ('subprocess.Popen', 'os.system', 'os.posix_spawn', 'socket.connect',
                 'socket.bind', 'socket.getaddrinfo', 'os.exec', 'os.fork'):
        raise RuntimeError('forbidden operation during offline exercise')


def digest(label):
    return hashlib.sha256(label.encode()).hexdigest()


def remove_fixture(root):
    assert root.parent == Path(tempfile.gettempdir()).resolve()
    assert root.name.startswith('hub-drill-') and root.stat().st_uid == os.getuid()
    paths = list(root.rglob('*'))
    for p in paths:
        mode = p.lstat().st_mode
        assert p.resolve() == p and (stat.S_ISDIR(mode) or stat.S_ISREG(mode))
        assert p.stat().st_uid == os.getuid()
    for p in paths:
        if p.is_file():
            p.unlink()
    for p in sorted(paths, key=lambda p: len(p.parts), reverse=True):
        if p.is_dir():
            p.rmdir()
    root.rmdir()
    assert not root.exists()


class Primary(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='hub-drill-')).resolve()
        self.addCleanup(remove_fixture, self.root)
        self.base = self.root / '.local/share/hub-ha'
        self.hub = self.base.parent / 'cliproxy-hub'
        self.base.mkdir(parents=True)
        for d in (self.hub / 'team-keys', self.hub / 'devices', self.root / '.cli-proxy-api'):
            d.mkdir(parents=True)
        self.now = 1800000000
        self.state, self.ready, self.gateway, self.management = 'active', True, True, True
        self.actions = []
        self.stop_error, self.start_error = False, False
        self.delayed_stop, self.delayed_start = False, False
        self.unauthenticated_status = 401
        self.bad_calls = []
        self.routes = [{'name': 'alpha', 'primary': ['id=a'], 'access': ['id=b']},
                       {'name': 'beta', 'primary': ['id=a']},
                       {'name': 'gamma', 'primary': ['id=c']}]
        self.write(self.root / '.cli-proxy-api/management-key', 'synthetic-management')
        users = []
        for name in ('alpha', 'beta', 'gamma', 'disabled'):
            key = 'synthetic-' + name
            users.append({'enabled': name != 'disabled', 'name': name, 'email': name+'@example.test',
                          'keyHash': digest(key)})
            self.write(self.hub / 'team-keys' / (name+'.key'), key)
        self.write(self.hub / 'gateway-users.json', {'users': users})
        self.write(self.hub / 'account-ownership.json',
                   {'accounts': {i: {'visibility': 'team' if i != 'c' else 'personal'} for i in 'abc'}})
        self.write(self.hub / 'access-sync.json', {'enabled': True})
        for name, scope in [('alpha', 'full'), ('alpha', 'usage'), ('alpha','unknown'),
                            ('beta','full'), ('gamma','full'), ('disabled','full')]:
            d = {'enabled': True, 'name': name, 'email': name+'@example.test'}
            if scope != 'full':
                d['scope'] = scope
            self.write(self.hub / 'devices' / (digest(name+scope)+'.json'), d)
        self.ctx = {'__name__':'isolated_primary', '__file__':str(self.base / 'primary.py')}
        # Synthetic HOME both at module import and for every subsequent method.
        env = patch.dict(os.environ, {'HOME': str(self.root), 'XDG_RUNTIME_DIR':str(self.root)}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        code = SCRIPT.read_bytes()
        exec(compile(code, str(SCRIPT), 'exec'), self.ctx)
        self.assertEqual((self.ctx['BASE'], self.ctx['HUB']), (self.base, self.hub))
        self.ctx.update(get=self.get, run=self.run_command, time=SimpleNamespace(time=lambda: self.now))
        self.addCleanup(self.assertEqual, self.bad_calls, [])

    def write(self, path, value):
        path.write_text(value if isinstance(value, str) else json.dumps(value))

    def unknown(self, name):
        self.bad_calls.append(name)
        raise AssertionError('unrecognized call')

    def get(self, port, path, key=None):
        if (port,path) == (8317,'/v0/management/plugins/key-router/config') and key == 'synthetic-management':
            return (200 if self.management else 503), json.dumps({'enabled':True, 'users':self.routes})
        if (port,path) == (18317,'/v1/models'):
            if not self.gateway:
                raise ConnectionError('mock gateway is offline')
            if key is None:
                return self.unauthenticated_status, '{}'
            return 200, '{"data":[{}]}'
        if (port,path) == (51234,'/ready'):
            return 200, json.dumps({'readyConnections':int(self.ready)})
        return self.unknown('HTTP')

    def run_command(self, *args):
        if args[:2] == ('/usr/bin/systemctl', '--user'):
            action = args[2:]
            if action == ('show', UNIT, '-p','MainPID','--value'):
                return '42' if self.state in ('active','activating','deactivating') else '0'
            if action == ('show',UNIT,'-p','ActiveState','--value'):
                return self.state
            if action == ('stop','--no-block',UNIT):
                self.actions.append('stop')
                if not self.stop_error:
                    self.state = 'deactivating' if self.delayed_stop else 'inactive'
                return ''
            if action == ('start','--no-block',UNIT):
                self.actions.append('start')
                if not self.start_error:
                    self.state = 'activating' if self.delayed_start else 'active'
                return ''
        if args == ('/usr/bin/lsof','-nP','-a','-p','42','-iTCP','-sTCP:LISTEN','-Fn'):
            return 'n127.0.0.1:51234\n'
        return self.unknown('process')

    def flag(self, name, age=0):
        f = self.base / name
        f.touch()
        os.utime(f,(self.now-age,)*2)

    def step(self, seconds=0):
        self.now += seconds
        started = self.now
        self.ctx['step']()
        p = self.base / 'current.json'
        self.assertEqual(stat.S_IMODE(p.stat().st_mode),0o600)
        self.assertEqual(list(self.base.glob('current.tmp.*')),[])
        event = json.loads(p.read_bytes())
        self.assertEqual(event['time'],started)
        return event

    def test_normal_operation_filters_nonshared_devices(self):
        s = self.step()
        self.assertTrue(s['healthy'] and s['edge'] and not s['parked'])
        self.assertEqual(s['snapshot'], {'members':1,'grants':{digest('synthetic-alpha'):'full',
                         digest('alphafull'):'full',digest('alphausage'):'usage'}})
        self.assertEqual(self.actions,[])

    def test_access_sync_off_exports_no_grants(self):
        self.write(self.hub / 'access-sync.json',{'enabled':False})
        self.assertEqual(self.step()['snapshot'],{'members':0,'grants':{}})

    def test_missing_or_stale_or_future_confirmation_cannot_park(self):
        self.gateway = False
        for age in [None,35,36,-1]:
            if age is not None:
                self.flag('standby-live',age)
            self.assertFalse(self.step()['parked'])
        self.assertEqual(self.actions,[])

    def test_failover_failback_and_idempotence(self):
        self.gateway = False
        self.flag('standby-live')
        self.assertTrue(self.step()['parked'])
        self.assertFalse(self.step(7)['edge'])
        self.assertEqual(self.actions,['stop'])
        self.gateway = True
        self.assertTrue(self.step(7)['edge'])
        self.assertFalse(self.step(7)['parked'])
        self.assertEqual(self.actions,['stop','start'])

    def test_expired_confirmation_restores_primary(self):
        self.gateway = False
        self.flag('standby-live')
        self.assertTrue(self.step(34)['parked'])
        self.assertFalse(self.step(1)['parked'])
        self.assertEqual(self.actions,['stop','start'])

    def test_manual_override_requires_confirmation_and_expires(self):
        self.flag('manual',898)
        self.assertFalse(self.step()['parked'])
        self.flag('standby-live')
        self.assertTrue(self.step(1)['parked'])
        self.assertFalse(self.step(1)['parked'])
        self.assertEqual(self.actions,['stop','start'])

    def test_damaged_export_healthy_api_remains_live(self):
        self.flag('standby-live')
        self.write(self.hub / 'team-keys/alpha.key','inconsistent')
        s=self.step()
        self.assertIsNone(s['healthy'])
        self.assertIsNone(s['snapshot'])
        self.assertTrue(s['edge'])
        self.assertEqual(self.actions,[])

    def test_unauthorized_request_that_gets_success_is_unhealthy(self):
        self.unauthenticated_status=200
        self.flag('standby-live')
        self.assertFalse(self.step()['healthy'])
        self.assertEqual(self.actions,['stop'])

    def test_management_outage_with_live_standby(self):
        self.management=False
        self.flag('standby-live')
        self.assertTrue(self.step()['parked'])
        self.assertEqual(self.actions,['stop'])

    def test_unready_edge_is_not_parked(self):
        self.ready=False
        self.gateway=False
        self.flag('standby-live')
        s=self.step()
        self.assertFalse(s['parked'] or s['edge'])
        self.assertEqual(self.actions,[])

    def test_rejected_start_is_retried(self):
        self.gateway=False
        self.flag('standby-live')
        self.step()
        self.gateway=True
        self.start_error=True
        self.assertTrue(self.step(7)['parked'])
        self.start_error=False
        self.assertTrue(self.step(7)['edge'])
        self.assertEqual(self.actions,['stop','start','start'])

    def test_without_ha_marker_manually_stopped_tunnel_stays_down(self):
        self.state='inactive'
        self.assertFalse(self.step()['edge'])
        self.assertEqual(self.actions,[])

    def test_pending_stop_not_duplicated(self):
        self.flag('standby-live')
        self.gateway=False
        self.delayed_stop=True
        self.step()
        self.step(7)
        self.assertEqual(self.actions,['stop'])

    def test_rejected_stop_retries_while_confirmation_is_fresh(self):
        self.gateway=False
        self.flag('standby-live')
        self.stop_error=True
        self.step()
        self.stop_error=False
        self.assertFalse(self.step(7)['edge'])
        self.assertEqual(self.actions,['stop','stop'])

    def test_failed_activation_after_accepted_start_retries(self):
        self.gateway=False
        self.flag('standby-live')
        self.step()
        self.gateway=True
        self.delayed_start=True
        self.ready=False
        self.step(7)
        self.assertEqual(self.state,'activating')
        self.state='failed'
        self.ready=True
        self.delayed_start=False
        self.assertTrue(self.step(7)['edge'])
        self.assertEqual(self.actions,['stop','start','start'])

    def test_standby_confirmation_expires_during_readiness_probe(self):
        self.gateway=False
        self.flag('standby-live',34)
        get=self.get
        def delayed(port,path,key=None):
            if path=='/ready':
                self.now+=2
            return get(port,path,key)
        self.ctx['get']=delayed
        self.assertFalse(self.step()['parked'])
        self.assertEqual(self.actions,[])

    def test_active_without_ready_connection_keeps_marker(self):
        self.flag('parked')
        self.state='active'
        self.ready=False
        self.assertTrue(self.step()['parked'])
        self.ready=True
        self.assertFalse(self.step(7)['parked'])
        self.assertEqual(self.actions,[])

    def test_rejected_stop_not_retried_after_standby_expires(self):
        self.gateway=False
        self.flag('standby-live',33)
        self.stop_error=True
        self.step()
        self.stop_error=False
        self.assertTrue(self.step(7)['edge'])
        self.assertEqual(self.actions,['stop'])

    def test_live_confirmation_alone_never_parks_healthy_edge(self):
        self.flag('standby-live')
        self.assertTrue(self.step()['edge'])
        self.assertEqual(self.actions,[])

    def test_recovery_waits_for_stop_completion(self):
        self.flag('parked')
        self.state='deactivating'
        self.step()
        self.assertEqual(self.actions,[])
        self.state='inactive'
        self.assertTrue(self.step(7)['edge'])
        self.assertEqual(self.actions,['start'])

    def test_tunnel_restarting_during_confirmed_failover_is_stopped_again(self):
        self.gateway=False
        self.flag('standby-live')
        self.assertFalse(self.step()['edge'])
        self.assertEqual(self.actions,['stop'])
        self.state='active'
        self.assertFalse(self.step(7)['edge'])
        self.assertEqual(self.actions,['stop','stop'])


if __name__ == '__main__':
    if not __debug__:
        raise SystemExit('Do not use Python optimization flags.')
    sys.addaudithook(disallow_external)
    os.umask(0o077)
    suite=unittest.defaultTestLoader.loadTestsFromTestCase(Primary)
    result=unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if result.wasSuccessful() else 1)
