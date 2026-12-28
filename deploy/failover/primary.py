"""Linux (systemd) companion for the primary hub. Run with /usr/bin/python3 -I. No caller-supplied path or command."""
import hashlib, http.client, json, os, pathlib, re, subprocess, sys, time
os.umask(0o077)
HOME=pathlib.Path.home()
BASE=pathlib.Path(__file__).resolve().parent
HUB=HOME/'.local/share/cliproxy-hub'
UNIT='hub-tunnel.service'
os.environ.setdefault('XDG_RUNTIME_DIR','/run/user/'+str(os.getuid()))
HEX=re.compile('[a-f0-9]{64}')
def read(p):
    return json.loads(p.read_bytes())
def put(p,d):
    t=p.with_suffix('.tmp.'+str(os.getpid()))
    t.write_text(json.dumps(d,separators=(',',':')))
    t.replace(p)
def run(*args):
    return subprocess.run(args,capture_output=True,text=True,timeout=4).stdout
def systemctl(*args):
    return run('/usr/bin/systemctl','--user',*args)
def activity():
    return systemctl('show',UNIT,'-p','ActiveState','--value').strip()
def tunnel():
    pid=systemctl('show',UNIT,'-p','MainPID','--value').strip()
    if not pid.isdigit() or pid=='0':return False
    listing=run('/usr/bin/lsof','-nP','-a','-p',pid,'-iTCP','-sTCP:LISTEN','-Fn')
    for port in re.findall(r'^n127\.0\.0\.1:(\d+)$',listing,re.M):
        try:
            status,body=get(int(port),'/ready')
            if status==200 and json.loads(body)['readyConnections']>0:return True
        except Exception:pass
    return False
def get(port,path,key=None):
    c=http.client.HTTPConnection('127.0.0.1',port,timeout=2.5)
    try:
        c.request('GET',path,headers={'Authorization':'Bearer '+key} if key else {})
        r=c.getresponse()
        return r.status,r.read(2097152)
    finally:c.close()
def snapshot():
    users=read(HUB/'gateway-users.json')['users']
    accounts=read(HUB/'account-ownership.json')['accounts']
    sync=read(HUB/'access-sync.json')['enabled']
    code,raw=get(8317,'/v0/management/plugins/key-router/config',(HOME/'.cli-proxy-api/management-key').read_text().strip())
    config=json.loads(raw)
    if code!=200 or config.get('enabled') is not True:raise ValueError()
    routes={r['name']:r for r in config['users']}
    shared={k for k,v in accounts.items() if v.get('visibility')=='team'}
    names={u['name'] for u in users if u['enabled'] is True}
    routed={i[3:] for n,r in routes.items() if n in names for i in (r.get('primary') or [])+(r.get('access') or []) if i.startswith('id=')}
    shared &= routed
    enabled={}
    grants={}
    check=None
    def add(h,scope):
        if not HEX.fullmatch(h) or h in grants:raise ValueError()
        grants[h]=scope
    for u in users:
        if u['enabled'] is not True:continue
        n=u['name']
        if n in enabled or not re.fullmatch('[a-z][a-z0-9_-]{0,40}',n):raise ValueError()
        key=(HUB/'team-keys'/(n+'.key')).read_text().strip()
        if hashlib.sha256(key.encode()).hexdigest()!=u['keyHash']:raise ValueError()
        rule=routes.get(n,{})
        ids={i[3:] for i in (rule.get('primary') or [])+(rule.get('access') or []) if i.startswith('id=')}
        if not ids:continue
        check=key
        # No access to the standby pool for personal-only or individually limited members.
        if sync is not True or not shared or not shared.issubset(ids):continue
        enabled[n]=u['email'].lower()
        add(u['keyHash'],'full')
    for f in (HUB/'devices').iterdir():
        if f.suffix!='.json' or not HEX.fullmatch(f.stem):continue
        d=read(f)
        if d.get('enabled') is not True or enabled.get(d['name'])!=d['email'].lower():continue
        if 'scope' not in d:add(f.stem,'full')
        elif d['scope']=='usage':add(f.stem,'usage')
    return {'members':len(enabled),'grants':grants},check
def gateway(check):
    if not check:return False
    if get(18317,'/v1/models')[0]!=401:return False
    code,raw=get(18317,'/v1/models',check)
    return code==200 and bool(json.loads(raw)['data'])
def restore():
    marker=BASE/'parked'
    if not marker.exists():return tunnel()
    if activity() in ('inactive','failed'):
        systemctl('start','--no-block',UNIT)
    # An accepted start request may still fail. Retain ownership until the
    # tunnel has an actual ready connection and activation has completed.
    edge=tunnel()
    if edge and activity()=='active':marker.unlink(missing_ok=True)
    return edge
def step():
    state={'version':1,'time':int(time.time()),'healthy':None,'edge':None,'snapshot':None}
    try:
        snap,key=snapshot()
        state['snapshot']=snap
        state['healthy']=gateway(key)
    except Exception:
        # If an auth export fails while the API still answers, do not take it offline.
        try:state['healthy']=False if get(18317,'/v1/models')[0]!=401 else None
        except Exception:state['healthy']=False
        try:
            if get(8317,'/v0/management/plugins/key-router/config',(HOME/'.cli-proxy-api/management-key').read_text().strip())[0]!=200:state['healthy']=False
        except Exception:state['healthy']=False
    def recent(file,ttl):
        try:return 0<=time.time()-(BASE/file).stat().st_mtime<ttl
        except OSError:return False
    def should_park():
        state['manual']=recent('manual',900)
        return recent('standby-live',35) and (state['healthy'] is False or state['manual'])
    if should_park():
        # A marker records our intent. It does not prove the stop succeeded.
        # Never retry a pending stop or act on an expired standby confirmation.
        edge=tunnel()
        if edge and activity() in ('active','reloading') and should_park():
            (BASE/'parked').touch()
            systemctl('stop','--no-block',UNIT)
            edge=tunnel()
        state['edge']=edge
    else:state['edge']=restore()
    state['parked']=(BASE/'parked').exists()
    state['freeGB']=int(os.statvfs(HOME).f_bavail*os.statvfs(HOME).f_frsize/10**9)
    put(BASE/'current.json',state)
if __name__=='__main__':
    if sys.argv[1:]==['export']:
        cmd=os.environ.get('SSH_ORIGINAL_COMMAND','')
        if cmd not in ('pull','standby-live'):sys.exit(1)
        if cmd=='standby-live':(BASE/'standby-live').touch()
        sys.stdout.buffer.write((BASE/'current.json').read_bytes())
    elif sys.argv[1:]==['watch']:
        while True:
            try:step()
            except Exception as e:print(type(e).__name__,flush=True)
            time.sleep(7)
    elif sys.argv[1:]==['restore']:restore()
    elif sys.argv[1:]==['check']:
        step()
        d=read(BASE/'current.json')
        s=d.pop('snapshot') or {}
        print(d,s.get('members'),len(s.get('grants',{})))
