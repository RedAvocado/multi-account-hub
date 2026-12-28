#!/usr/bin/python3
"""Host-specific, reversible systemd QoS. Run as trusted root stdin with -I -B."""
import fcntl, json, os, pwd, signal, socket, stat, subprocess, sys, time
from pathlib import Path

# Set this in a private copy after checking the unit layout on the target.
HOST = ""
CG = Path("/sys/fs/cgroup")
MARK = Path("/var/lib/hub-priority-20261227.json")
MiB = 1 << 20
UNSET = "[not set]"
PARENT = "/user.slice/user-1000.slice/user@1000.service"
APP = PARENT + "/app.slice"
# CPU weights compare siblings only. No change to any UID's slice weight.
# MemoryLow is one shared best-effort budget, propagated through each ancestor.
# Activate the root budget last, after defining the applications' shares.
UNITS = {
    "app-hub.slice":          (True, APP+"/app-hub.slice", 300, 640),
    "hub@gateway.service":    (True, APP+"/app-hub.slice/hub@gateway.service", 400, 576),
    "hub-proxy.service":      (True, APP+"/hub-proxy.service", 300, 1280),
    "hub-tunnel.service":     (True, APP+"/hub-tunnel.service", 200, 96),
    "hub-ha-primary.service": (True, APP+"/hub-ha-primary.service", 150, 32),
    "app.slice":              (True, APP, None, 2048),
    "user@1000.service":      (False, PARENT, 200, 2048),
    "user-1000.slice":        (False, "/user.slice/user-1000.slice", None, 2048),
    "user.slice":             (False, "/user.slice", None, 2048),
}
ALSO = {"hub@portal.service": True, "hub@monitor.service": True}
ORIGINAL = {"app.slice": "100", "user-1000.slice": "100"}
CONFIG = json.dumps(UNITS, sort_keys=True).encode()
SHOW = ("Id,ActiveState,LoadState,Job,MainPID,InvocationID,NRestarts,ControlGroup,"
        "CPUWeight,MemoryLow,MemoryMin,MemoryHigh,MemoryMax,StartupCPUWeight,"
        "DisableControllers,DelegateControllers,NeedDaemonReload")

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

def execute(user, args):
    # No use of an user-controlled executable, PATH, code, or environment as root.
    env = dict(LANG="C", SYSTEMD_COLORS="0", PATH="/usr/sbin:/usr/bin", HOME="/root")
    opts = {}
    if user:
        owner = pwd.getpwuid(1000)
        env.update(HOME=owner.pw_dir, USER=owner.pw_name, LOGNAME=owner.pw_name,
                   XDG_RUNTIME_DIR="/run/user/1000")
        opts = dict(user=1000, group=1000, extra_groups=[])
    r = subprocess.run(args, cwd="/", env=env, stdin=subprocess.DEVNULL,
                       capture_output=True, text=True, timeout=15, **opts)
    require(r.returncode == 0, "operation failed: " + r.stderr.strip()[:240])
    return r.stdout

def systemctl(user, *args):
    return execute(user, ["/usr/bin/systemctl", "--no-ask-password", "--no-pager"]
                   + (["--user"] if user else []) + list(args))

def show(names):
    result = {}
    for user in (False, True):
        picked = [n for n in names if (UNITS[n][0] if n in UNITS else ALSO[n]) == user]
        if not picked:
            continue
        raw = systemctl(user, "show", "--property="+SHOW, *picked)
        for record in raw.strip().split("\n\n"):
            entry = dict(x.split("=",1) for x in record.splitlines() if "=" in x)
            require(entry.get("Id") in picked, "unexpected service")
            result[entry["Id"]] = entry
    require(set(result) == set(names), "missing service")
    return result

def properties(name, active):
    _, _, weight, memory = UNITS[name]
    values = {"MemoryLow": str(memory*MiB if active else 0)}
    if weight:
        values["CPUWeight"] = str(weight) if active else UNSET
    return values

def set_values(name, target):
    require(target and all(k in properties(name, True) for k in target), "unknown property")
    args = [k+"="+("" if v==UNSET else v) for k,v in target.items()]
    systemctl(UNITS[name][0], "set-property", name, *args)

# Inspect or clean systemd's generated files only, with the manager's own UID.
# All targeted .control drop-ins must be absent before the first application.
FILES = r"""
import os, pathlib, json, re, sys
base = pathlib.Path.home()/'.config/systemd/user.control' if os.getuid() else pathlib.Path('/etc/systemd/system.control')
volatile = pathlib.Path('/run/user/1000/systemd/user.control' if os.getuid() else '/run/systemd/system.control')
units = json.loads(sys.argv[1])
erase = bool(int(sys.argv[2]))
out = {}
for unit, keys in units.items():
    out[unit] = {}
    for root in (base,volatile):
        d = root / (unit+'.d')
        if root.is_symlink() or d.is_symlink():
            raise ValueError('unexpected control directory')
        if not d.exists(): continue
        if d.stat().st_uid != os.getuid() or not d.is_dir():
            raise ValueError('unsafe control directory')
        for path in d.glob('*.conf'):
            if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid() or path.stat().st_size>16384:
                raise ValueError('unsafe override')
            body=path.read_text()
            for key in keys:
                owned = path.name=='50-'+key+'.conf'
                if not owned and not re.search(r'(?m)^\\s*'+key+r'\\s*=',body): continue
                lines=[line.strip() for line in body.splitlines() if line.strip() and not line.lstrip().startswith(('#',';','['))]
                if (root != base or key in out[unit] or len(lines)!=1 or path.name!='50-'+key+'.conf'
                    or 'systemctl set-property' not in body or not lines[0].startswith(key+'=')):
                    raise ValueError('foreign or ambiguous override for '+unit+' '+key)
                v=lines[0].split('=',1)[1].strip()
                out[unit][key]=v
                if erase:
                    if v not in ('','0','[not set]'):
                        raise ValueError('override differs from reset state')
                    path.unlink()
        if erase and root==base and not any(d.iterdir()):
            d.rmdir()
print(json.dumps(out))
"""

def control_files(names, erase=False):
    result = {}
    for user in (False,True):
        units = {n:list(properties(n,True)) for n in names if UNITS[n][0]==user}
        if units:
            out = execute(user, ["/usr/bin/python3", "-I", "-B", "-c", FILES,
                                 json.dumps(units), str(int(erase))])
            result.update(json.loads(out))
    return result

def host_check():
    require(HOST, "Set HOST in a private copy of this deployment profile")
    require(pwd.getpwuid(1000).pw_gid == 1000, "expected dedicated UID and GID 1000")
    require(socket.gethostname() == HOST and os.getuid()==0 and os.geteuid()==0,
            "run via root stdin on "+HOST)
    require((CG/"cgroup.controllers").exists(),"cgroup v2 required")
    require("memory_recursiveprot" in Path("/proc/mounts").read_text(), "recursive protection unavailable")
    require("cpu" in (CG/PARENT[1:]/"cgroup.subtree_control").read_text().split(),"CPU delegation missing")
    require("cpu" in (CG/APP[1:]/"cgroup.controllers").read_text().split(),"CPU controller unavailable")
    require(Path("/var/lib").resolve()==Path("/var/lib") and Path("/var/lib").stat().st_uid==0,
            "unsafe state directory")

def healthy():
    # Read only aggregate health flags and service identity, as the hub owner.
    code = """
import json,time
from pathlib import Path
base=Path.home()/'.local/share'
hub=base/'cliproxy-hub'
s=json.loads((hub/'run/gateway.json').read_text())
p=base/'hub-ha/current.json'
h=json.loads(p.read_text())
if ((hub/'run/deploy.lock').exists() or s.get('state')!='serving' or
    not (h.get('edge') and h.get('healthy')) or h.get('parked') or h.get('manual')
    or not 0 <= time.time()-p.stat().st_mtime < 35):
    raise RuntimeError('deployment in progress or primary not healthy')
print(json.dumps([int(s['generation']),int(s['worker'])]))
"""
    return json.loads(execute(True, ["/usr/bin/python3","-I","-B","-c",code]))

def validate(rows, active):
    for name, row in rows.items():
        require(row["ActiveState"]=="active" and row["LoadState"]=="loaded" and not row["Job"],
                name+" not settled")
        if name.endswith(".service"):
            require(int(row["MainPID"])>0, name+" not running")
        if name not in UNITS:
            continue
        _, path, weight, memory = UNITS[name]
        require(row["ControlGroup"]==path and not row["DisableControllers"],name+" cgroup changed")
        require(row["StartupCPUWeight"]==UNSET and row["MemoryMin"]=="0" and
                row["MemoryHigh"]==row["MemoryMax"]=="infinity", name+" resource limits changed")
        target = properties(name,active)
        require(row["CPUWeight"]==target.get("CPUWeight",ORIGINAL.get(name,UNSET)), name+" CPU drift")
        require(row["MemoryLow"]==target["MemoryLow"], name+" MemoryLow drift")
        cg = CG/path[1:]
        require((cg/"memory.low").read_text().strip()==target["MemoryLow"],name+" ineffective memory.low")
        cpu = cg/"cpu.weight"
        if active and weight:
            require(cpu.exists(),name+" ineffective CPU controller")
        if cpu.exists():
            require(cpu.read_text().strip()==str(weight if active and weight else 100),
                    name+" ineffective cpu.weight")
    return {name:(row["InvocationID"],row.get("MainPID"),row.get("NRestarts")) for name,row in rows.items()}

def summary(rows):
    return {name:dict(CPUWeight=s["CPUWeight"],MemoryLowMiB=int(s["MemoryLow"])//MiB,
                      **({"pid":int(s["MainPID"]),"restarts":int(s["NRestarts"])} if s.get("MainPID") else {}))
            for name,s in rows.items()}

def validate_files(active):
    actual = control_files(UNITS)
    for name in UNITS:
        require(actual[name] == (properties(name,True) if active else {}),
                "unexpected persistent overrides on "+name)

def rollback(touched):
    # Recover a partial rollout too. Refuse drift, including operator changes.
    rows=show(touched)
    files=control_files(touched)
    resets={}
    for name in touched:
        resets[name]={}
        for key,original in properties(name,False).items():
            current=rows[name][key]
            wanted=properties(name,True)[key]
            require(current in (original,wanted),name+" changed by another operator")
            disk=files[name].get(key)
            require(disk is None or disk in (wanted,"","0"),name+" unexpected persistent state")
            if current!=original or disk==wanted:
                resets[name][key]=original
    failed=[]
    for name in reversed(touched):
        try:
            if resets[name]:
                set_values(name,resets[name])
            require(all(show([name])[name][k]==v for k,v in properties(name,False).items()),
                    name+" reset ineffective")
            control_files([name],erase=True)
        except Exception as e:
            failed.append((name,str(e)))
    require(not failed,"partial rollback: "+str(failed))
    validate_files(False)
    MARK.unlink()

def present():
    if not MARK.exists() and not MARK.is_symlink():
        return False
    s=MARK.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and s.st_nlink==1 and
            s.st_mode&0o077==0 and MARK.read_bytes()==CONFIG, "unexpected priority record")
    return True

def inspect_profile(active):
    before = show(list(UNITS)+list(ALSO))
    same = validate(before,active)
    validate_files(active)
    return before,same,healthy()

def headroom():
    physical=dict(line.split(":",1) for line in Path("/proc/meminfo").read_text().splitlines())
    require(int(physical["MemTotal"].split()[0])>=14*1024*1024 and
            int(physical["MemAvailable"].split()[0])>=4*1024*1024,"insufficient memory headroom")

def run(mode):
    installed = present()
    if mode=="rollback":
        if installed:
            rollback(list(UNITS))
        print("Profile absent")
        return
    if mode=="check":
        require(installed,"profile not installed")
    before, identities, serving = inspect_profile(installed)
    print("Current",json.dumps(summary(before),sort_keys=True),flush=True)
    if not installed:
        require(all(r["NeedDaemonReload"]=="no" for r in before.values()), "pending systemd edits")
        headroom()
    if installed or mode=="plan":
        print("Verified active profile" if installed else "Proposed "+json.dumps(
            {name:properties(name,True) for name in UNITS},sort_keys=True))
        return
    require(mode=="apply", "unknown mode")
    # set-property can itself change cached drop-in ordering. Check pending
    # edits before writing, then verify both kernel state and generated files.
    with MARK.open("xb") as file:
        file.write(CONFIG)
        file.flush()
        os.fsync(file.fileno())
    touched=[]
    try:
        for name in UNITS:
            current=show([name])
            require(validate(current,False)[name]==identities[name], name+" changed")
            require(not control_files([name])[name],name+" property override appeared")
            touched.append(name)
            set_values(name,properties(name,True))
            for retry in range(11):
                try:
                    validate(show([name]),True)
                    break
                except (RuntimeError, FileNotFoundError):
                    if retry==10: raise
                    time.sleep(0.1)
        after, unchanged, still_serving = inspect_profile(True)
        require(identities==unchanged and still_serving==serving, "service or gateway changed")
        print("Applied and verified",json.dumps(summary(after),sort_keys=True))
    except BaseException:
        print("Reverting priority changes",file=sys.stderr,flush=True)
        rollback(touched)
        raise

def main():
    require(len(sys.argv)==2 and sys.argv[1] in ("plan","apply","check","rollback"),
            "expected plan, apply, check, or rollback")
    host_check()
    if sys.argv[1] in ("apply", "rollback"):
        # Complete the short transactional update if a remote terminal goes away.
        signal.signal(signal.SIGHUP,signal.SIG_IGN)
    os.umask(0o077)
    # A lock on this host-local directory needs no scratch file.
    fd=os.open("/var/lib",os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX|fcntl.LOCK_NB)
        run(sys.argv[1])
    finally:
        os.close(fd)

if __name__=="__main__":
    main()
