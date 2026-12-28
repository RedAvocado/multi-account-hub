"""Offline model of this host. No systemctl or live cgroup writes."""
import contextlib, io, os, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
import priority as p

class PriorityTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask,os.umask(0o077))
        self.temp=Path(tempfile.mkdtemp(prefix='priority7-test-'))
        self.addCleanup(self.clean)
        self.cg=self.temp/'cg'
        self.marker=self.temp/'marker'
        self.rows={}
        self.calls=[]
        self.offline=False
        self.fail=None
        self.drop=False
        for idx,name in enumerate(list(p.UNITS)+list(p.ALSO)):
            path=p.UNITS[name][1] if name in p.UNITS else p.APP+'/app-hub.slice/'+name
            cg=self.cg/path[1:]
            cg.mkdir(parents=True,exist_ok=True)
            (cg/'cpu.weight').write_text('100')
            (cg/'memory.low').write_text('0')
            row=dict(Id=name,LoadState="loaded",ActiveState="active",Job="",MemoryMin="0",
                     MainPID=str(900+idx),InvocationID='stable',NRestarts="0",ControlGroup=path,
                     DisableControllers="",CPUWeight=p.ORIGINAL.get(name,p.UNSET),MemoryLow="0",
                     MemoryHigh="infinity",MemoryMax="infinity",StartupCPUWeight=p.UNSET,
                     NeedDaemonReload='no')
            self.rows[name]=row
        cm=patch.multiple(p, CG=self.cg, MARK=self.marker, execute=self.fake,
                          healthy=lambda:[6,499672] if not self.offline else [6,123],
                          headroom=lambda:None)
        cm.start()
        self.addCleanup(cm.stop)
        cm=patch.object(p.time,'sleep',lambda n:None)
        cm.start()
        self.addCleanup(cm.stop)

    def clean(self):
        assert self.temp.name.startswith('priority7-test-')
        for path in sorted(self.temp.rglob('*'), key=lambda x:len(x.parts),reverse=True):
            if path.is_dir() and not path.is_symlink(): path.rmdir()
            else:path.unlink()
        self.temp.rmdir()
        assert not self.temp.exists()

    def file(self,name,key):
        return self.temp / ('admin' if p.UNITS[name][0] else 'system') / (name+'.d') / ('50-'+key+'.conf')

    def fake(self,user,args):
        if args[0]=='/usr/bin/python3':
            self.assertEqual(args[4],p.FILES)
            base=self.temp/('admin' if user else 'system')
            code=p.FILES.replace("base = pathlib.Path.home()/'.config/systemd/user.control' if os.getuid() else pathlib.Path('/etc/systemd/system.control')",f"base = pathlib.Path({str(base)!r})")
            code=code.replace("volatile = pathlib.Path('/run/user/1000/systemd/user.control' if os.getuid() else '/run/systemd/system.control')",f"volatile = pathlib.Path({str(self.temp/'runtime')!r})")
            self.assertNotIn('/systemd/',code)
            out=io.StringIO()
            with patch.object(sys,'argv',args[4:]),contextlib.redirect_stdout(out):
                exec(code,{})
            return out.getvalue()
        self.assertEqual(args[0],'/usr/bin/systemctl')
        self.assertEqual(user,'--user' in args)
        if "show" in args:
            names=args[args.index("show")+2:]
            return '\n\n'.join('\n'.join(k+'='+v for k,v in self.rows[n].items()) for n in names)
        self.assertIn("set-property",args)
        ix=args.index("set-property")
        name=args[ix+1]
        self.assertEqual(user,p.UNITS[name][0])
        values=dict(v.split('=',1) for v in args[ix+2:])
        self.assertTrue(set(values)<=set(['CPUWeight','MemoryLow']))
        self.calls.append((name,values.copy()))
        if len(self.calls)==self.fail: raise RuntimeError("write failed")
        for key,value in values.items():
            self.rows[name][key]=value or p.UNSET
            r=self.cg/self.rows[name]['ControlGroup'][1:]/('memory.low' if key=='MemoryLow' else 'cpu.weight')
            if not self.drop or not value or value=='0':r.write_text(value or '100')
            f=self.file(name,key)
            f.parent.mkdir(parents=True,exist_ok=True)
            f.write_text('# This is a drop-in unit file extension, created via "systemctl set-property"\n# or an equivalent operation. Do not edit.\n[Slice]\n'+key+'='+value+'\n')
        self.rows[name]["NeedDaemonReload"]="yes"
        return ""

    def invoke(self,mode):
        with contextlib.redirect_stdout(io.StringIO()),contextlib.redirect_stderr(io.StringIO()):
            p.run(mode)

    def test_plan_readonly_and_budget(self):
        self.invoke('plan')
        self.assertEqual(self.calls,[])
        self.assertFalse(self.marker.exists())
        self.assertTrue(all(p.UNITS[n][2] is None for n in ('user.slice','user-1000.slice','app.slice')))
        self.assertEqual(sum(m for _,path,_,m in p.UNITS.values() if str(Path(path).parent)==p.APP),2048)

    def test_round_trip_and_idempotence(self):
        self.invoke('apply')
        self.invoke('check')
        self.invoke('apply')
        self.assertEqual(len(self.calls),len(p.UNITS))
        self.assertTrue(p.present())
        self.assertNotIn("CPUWeight",dict(self.calls)['user.slice'])
        self.assertNotIn("CPUWeight",dict(self.calls)['user-1000.slice'])
        self.invoke('rollback')
        self.invoke('rollback')
        self.assertFalse(self.marker.exists())
        self.assertFalse(list(self.temp.rglob('*.conf')))
        p.validate(p.show(p.UNITS),False)

    def test_partial_failure_restores_touched_units(self):
        self.fail=5
        with self.assertRaisesRegex(RuntimeError,'write failed'):
            self.invoke('apply')
        self.assertFalse(self.marker.exists())
        self.assertFalse(list(self.temp.rglob('*.conf')))
        p.validate(p.show(p.UNITS),False)

    def test_kernel_failure_reverts(self):
        self.drop=True
        with self.assertRaisesRegex(RuntimeError,"ineffective"):
            self.invoke('apply')
        self.assertFalse(self.marker.exists())
        p.validate(p.show(p.UNITS),False)

    def test_health_change_reverts(self):
        with patch.object(p,'healthy',side_effect=[[6,499672],[6,123]]):
            with self.assertRaisesRegex(RuntimeError,"gateway changed"):
                self.invoke('apply')
        self.assertFalse(self.marker.exists())
        p.validate(p.show(p.UNITS),False)

    def test_preexisting_override_refused(self):
        f=self.file("user.slice","MemoryLow")
        f.parent.mkdir(parents=True)
        f.write_text("[Slice]\nMemoryLow=0\n")
        with self.assertRaises(ValueError):self.invoke('apply')
        self.assertEqual([] ,self.calls)
        self.assertTrue(f.is_file())

    def test_no_overwrite_after_change(self):
        self.invoke('apply')
        f=self.file("hub-proxy.service","CPUWeight")
        f.write_text(f.read_text().replace('CPUWeight=300','CPUWeight=400'))
        with self.assertRaisesRegex(RuntimeError,'persistent state'):self.invoke('rollback')
        self.assertTrue(f.is_file())
        self.assertTrue(self.marker.is_file())
        self.assertEqual(len(self.calls),len(p.UNITS))

    def test_critical_service_is_restarting(self):
        self.rows['hub@portal.service']['Job']='active'
        with self.assertRaisesRegex(RuntimeError,"not settled"): self.invoke('apply')
        self.assertEqual([],self.calls)

    def test_safety_budgets_before_change(self):
        with patch.object(p,'headroom',side_effect=RuntimeError('low memory')):
            with self.assertRaisesRegex(RuntimeError,"low memory"):self.invoke('apply')
        self.assertFalse(self.marker.exists())
        self.assertEqual([],self.calls)

    def test_manual_partial_recovery(self):
        self.marker.write_bytes(p.CONFIG)
        p.set_values("hub-proxy.service", {"CPUWeight":"300"})
        self.invoke('rollback')
        self.assertFalse(self.marker.exists())
        p.validate(p.show(p.UNITS),False)

if __name__=='__main__':unittest.main(verbosity=2)
