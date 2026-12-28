'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {EventEmitter} = require('node:events');
const {createAdministration, authStateResetter} = require('./admin-service.cjs');

test('personal ownership, sharing, duplicate claims, and reauthentication stay inside exact routing rules', async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hub-ownership-'));
  const authDir=path.join(directory,'auth'); fs.mkdirSync(authDir);
  const personal={type:'codex',email:'personal@example.com',account_id:'personal-account',access_token:'test',refresh_token:'test'};
  fs.writeFileSync(path.join(authDir,'riley.json'),JSON.stringify(personal),{mode:0o600});
  fs.writeFileSync(path.join(directory,'account-ownership.json'),JSON.stringify({version:1,accounts:{'riley.json':{owner:'riley',visibility:'personal'}}}));
  const gateway={users:['riley','jordan','alex'].map(name=>({name,email:`${name}@example.org`,enabled:true,role:name==='alex'?'member':'admin'}))};
  fs.writeFileSync(path.join(directory,'gateway-users.json'),JSON.stringify(gateway));
  fs.writeFileSync(path.join(directory,'access-sync.json'),JSON.stringify({version:1,enabled:false})); // This test edits members one at a time.
  let config={enabled:true,users:gateway.users.map(u=>({name:u.name,primary:u.name==='riley'?['id=riley.json']:[],access:[], 'api-keys':['synthetic']}))};
  const management=async (method,body)=>{if(method==='PATCH')config={...config,...structuredClone(body)};return structuredClone(config)};
  const admin=createAdministration({directory,authDir,management});
  const riley={name:'riley',email:'riley@example.org'}, jordan={name:'jordan',email:'jordan@example.org'};
  try {
    let s=await admin.snapshot();
    await assert.rejects(admin.setPermissions({user:'jordan',accounts:['riley.json'],version:s.version}),e=>e.status===403);
    await assert.rejects(admin.setVisibility(jordan,{id:'riley.json',visibility:'team',version:s.version}),e=>e.status===403);
    await assert.rejects(admin.claimAccount(jordan,personal,'personal'),e=>e.status===409);
    const work={type:'claude',email:'jordan@example.com',account_uuid:'jordan-user',organization_uuid:'jordan-org',access_token:'test',refresh_token:'test'};
    const created=await admin.claimAccount(jordan,work,'personal');
    assert.equal(created.assigned,true);
    assert.deepEqual(config.users.find(u=>u.name==='jordan').primary,[`id=${created.id}`]);
    assert.ok(!config.users.find(u=>u.name==='riley').primary.includes(`id=${created.id}`));
    assert.equal((await admin.mine(jordan)).accounts[0].email,'jordan@example.com');
    fs.writeFileSync(path.join(directory,'monitor-state.json'),JSON.stringify({version:1,accounts:{
      [crypto.createHash('sha256').update(created.id).digest('hex')]:{incident:true}}}));
    assert.equal((await admin.mine(jordan)).accounts[0].needsAttention,true);
    // A warning about the previous sign-in is not shown for its replacement.
    const mtime=fs.statSync(path.join(authDir,created.id)).mtimeMs;
    for (const [fileMtime,needsAttention] of [[mtime,true],[mtime-1000,false]]) {
      fs.writeFileSync(path.join(directory,'monitor-state.json'),JSON.stringify({version:1,accounts:{
        [crypto.createHash('sha256').update(created.id).digest('hex')]:{incident:true,fileMtime}}}));
      const [account]=(await admin.mine(jordan)).accounts;
      assert.deepEqual([account.needsAttention,account.checking],[needsAttention,!needsAttention]);
    }
    assert.deepEqual((await admin.mine(riley)).accounts.map(account=>account.id),['riley.json']);
    assert.equal((await admin.mine(riley)).accounts[0].needsAttention,false);
    s=await admin.snapshot();
    await assert.rejects(admin.setPermissions({user:'riley',accounts:['riley.json',created.id],version:s.version}),e=>e.status===403);
    await assert.rejects(admin.setVisibility(riley,{id:created.id,visibility:'team',version:s.version}),e=>e.status===403);
    await assert.rejects(admin.setPermissions({user:'jordan',accounts:[],version:s.version}),e=>e.status===403);
    // Legacy fallback rules must not be able to silently restore access when
    // an owner changes their account from shared to personal.
    config.users.find(u=>u.name==='alex').auths=[`id=${created.id}`];
    s=await admin.snapshot();
    assert.equal(s.users.find(u=>u.name==='alex').editable,false);
    await assert.rejects(admin.setVisibility(jordan,{id:created.id,visibility:'team',version:s.version}),e=>e.status===409);
    await assert.rejects(admin.setPermissions({user:'alex',accounts:[],version:s.version}),e=>e.status===409);
    delete config.users.find(u=>u.name==='alex').auths;
    s=await admin.snapshot();
    await admin.setVisibility(jordan,{id:created.id,visibility:'team',version:s.version});
    assert.ok(config.users.every(u=>u.primary.includes(`id=${created.id}`)));
    config.users.find(u=>u.name==='alex').auths=[`id=${created.id}`];
    s=await admin.snapshot();
    await assert.rejects(admin.setVisibility(jordan,{id:created.id,visibility:'personal',version:s.version}),e=>e.status===409);
    assert.equal((await admin.mine(jordan)).accounts[0].visibility,'team');
    delete config.users.find(u=>u.name==='alex').auths;
    s=await admin.snapshot();
    await admin.setVisibility(jordan,{id:created.id,visibility:'personal',version:s.version});
    assert.ok(config.users.filter(u=>u.name!=='jordan').every(u=>!u.primary.includes(`id=${created.id}`)));
    assert.ok(config.users.find(u=>u.name==='jordan').primary.includes(`id=${created.id}`));
    const reauth=await admin.claimAccount(jordan,{...work,access_token:'new-token'},'personal');
    assert.equal(reauth.id,created.id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(authDir,created.id))).access_token,'new-token');
    assert.equal(fs.statSync(path.join(authDir,created.id)).mode & 0o777,0o600);
    assert.deepEqual((await admin.mine(riley)).accounts.map(a=>a.id),['riley.json']);
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('an established owner can choose sharing for the originally protected account', async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hub-owner-choice-'));
  const authDir=path.join(directory,'auth');fs.mkdirSync(authDir);
  fs.writeFileSync(path.join(authDir,'original.json'),JSON.stringify({type:'codex',email:'owner-private@example.net'}));
  fs.writeFileSync(path.join(directory,'account-ownership.json'),JSON.stringify({version:1,accounts:{'original.json':{owner:'riley',visibility:'personal'}}}));
  const users=['riley','jordan'].map(name=>({name,email:`${name}@example.org`,enabled:true,role:'admin'}));
  fs.writeFileSync(path.join(directory,'gateway-users.json'),JSON.stringify({users}));
  let config={enabled:true,users:users.map(u=>({name:u.name,primary:u.name==='riley'?['id=original.json']:[],access:[]}))};
  const management=async(method,body)=>{if(method==='PATCH')config={...config,...structuredClone(body)};return structuredClone(config);};
  const admin=createAdministration({directory,authDir,management});
  const riley=users[0],jordan=users[1];
  try {
    let s=await admin.snapshot();
    await assert.rejects(admin.setVisibility(jordan,{id:'original.json',visibility:'team',version:s.version}),e=>e.status===403);
    assert.equal(s.accounts[0].visibility,'personal');
    await admin.setVisibility(riley,{id:'original.json',visibility:'team',version:s.version});
    s=await admin.snapshot();
    assert.equal(s.accounts[0].visibility,'team');
    assert.ok(config.users.every(u=>u.primary.includes('id=original.json')));
    await admin.setVisibility(riley,{id:'original.json',visibility:'personal',version:s.version});
    s=await admin.snapshot();
    assert.equal(s.accounts[0].visibility,'personal');
    assert.ok(!config.users.find(u=>u.name==='jordan').primary.includes('id=original.json'));
    assert.ok(config.users.find(u=>u.name==='riley').primary.includes('id=original.json'));
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('a lost routing response cannot make a shared account appear personal', async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hub-sharing-outage-'));
  const authDir=path.join(directory,'auth');fs.mkdirSync(authDir);
  fs.writeFileSync(path.join(authDir,'personal.json'),JSON.stringify({type:'claude',email:'private@example.com'}));
  fs.writeFileSync(path.join(directory,'account-ownership.json'),JSON.stringify({version:1,accounts:{'personal.json':{owner:'jordan',visibility:'personal'}}}));
  const users=['riley','jordan'].map(name=>({name,email:`${name}@example.org`,enabled:true,role:'admin'}));
  fs.writeFileSync(path.join(directory,'gateway-users.json'),JSON.stringify({users}));
  let config={enabled:true,users:users.map(u=>({name:u.name,primary:u.name==='jordan'?['id=personal.json']:[],access:[]}))};
  let failure='before', getDown=false;
  const management=async(method,body)=>{
    if(method==='GET' && getDown) throw new Error('synthetic management outage');
    if(method==='PATCH') {
      if(failure!=='before') config={...config,...structuredClone(body)};
      if(failure==='uncertain') getDown=true;
      if(failure) throw new Error('synthetic lost response');
    }
    return structuredClone(config);
  };
  const admin=createAdministration({directory,authDir,management});
  const owner=users[1];
  try {
    let snapshot=await admin.snapshot();
    await assert.rejects(admin.setVisibility(owner,{id:'personal.json',visibility:'team',version:snapshot.version}),e=>e.status===503);
    assert.equal((await admin.mine(owner)).accounts[0].visibility,'personal');
    assert.ok(!config.users.find(u=>u.name==='riley').primary.includes('id=personal.json'));
    failure='after';snapshot=await admin.snapshot();
    assert.deepEqual(await admin.setVisibility(owner,{id:'personal.json',visibility:'team',version:snapshot.version}),{ok:true});
    assert.equal((await admin.mine(owner)).accounts[0].visibility,'team');
    assert.ok(config.users.every(u=>u.primary.includes('id=personal.json')));
    failure=null;snapshot=await admin.snapshot();
    await admin.setVisibility(owner,{id:'personal.json',visibility:'personal',version:snapshot.version});
    assert.ok(!config.users.find(u=>u.name==='riley').primary.includes('id=personal.json'));
    failure='uncertain';snapshot=await admin.snapshot();
    await assert.rejects(admin.setVisibility(owner,{id:'personal.json',visibility:'team',version:snapshot.version}),e=>e.status===503 && /could not be confirmed/.test(e.message));
    getDown=false;
    assert.equal((await admin.mine(owner)).accounts[0].visibility,'team');
    assert.ok(config.users.every(u=>u.primary.includes('id=personal.json')));
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('reconnecting an existing account waits for file reload and clears stale invalid grant state', async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hub-reset-state-'));
  const authDir=path.join(directory,'auth');fs.mkdirSync(authDir);
  fs.writeFileSync(path.join(authDir,'management-key'),'synthetic-mgmt-key\n',{mode:0o600});
  const calls=[];let getCount=0;
  const writtenAt=Date.now();
  const request=(options,callback)=>{
    const req=new EventEmitter();req.setTimeout=()=>{};
    const chunks=[];
    req.write=chunk=>chunks.push(Buffer.from(chunk));
    req.end=chunk=>{
      if(chunk)chunks.push(Buffer.from(chunk));
      const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):undefined;
      calls.push({method:options.method,path:options.path,body});
      const res=new EventEmitter();res.statusCode=200;
      callback(res);
      process.nextTick(()=>{
        if(options.method==='GET') {
          getCount++;
          // The proxy stats the file for modtime, so only updated_at shows what it has loaded.
          const modtime=new Date(writtenAt).toISOString();
          const updated_at=new Date(getCount===1?writtenAt-500:writtenAt+50).toISOString();
          res.emit('data',Buffer.from(JSON.stringify({files:[{
            id:'claude-team.json',disabled:false,unavailable:true,status_message:'invalid grant (retrying)',modtime,updated_at,
          }]})));
        } else {
          res.emit('data',Buffer.from(JSON.stringify({status:'ok',disabled:body.disabled})));
        }
        res.emit('end');
      });
    };
    return req;
  };
  try {
    const reset=authStateResetter(authDir,{request,pause:async()=>{}});
    assert.equal(await reset('claude-team.json',writtenAt),true);
    assert.equal(getCount,2);
    assert.deepEqual(calls.filter(c=>c.method==='PATCH'),[
      {method:'PATCH',path:'/v0/management/auth-files/status',body:{name:'claude-team.json',disabled:true}},
      {method:'PATCH',path:'/v0/management/auth-files/status',body:{name:'claude-team.json',disabled:false}},
    ]);
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('a reconnect restores the new sign-in when the proxy saves its old copy over it', async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hub-reconnect-clobber-'));
  const authDir=path.join(directory,'auth');fs.mkdirSync(authDir);
  const old={type:'claude',email:'riley@example.com',account_uuid:'riley-user',organization_uuid:'riley-org',access_token:'old',refresh_token:'old-refresh'};
  const target=path.join(authDir,'riley.json');
  fs.writeFileSync(target,JSON.stringify(old),{mode:0o600});
  fs.writeFileSync(path.join(directory,'account-ownership.json'),JSON.stringify({version:1,accounts:{'riley.json':{owner:'riley',visibility:'personal'}}}));
  fs.writeFileSync(path.join(directory,'gateway-users.json'),JSON.stringify({users:[{name:'riley',email:'riley@example.org',enabled:true,role:'admin'}]}));
  let config={enabled:true,users:[{name:'riley',primary:['id=riley.json'],access:[],'api-keys':['synthetic']}]};
  const management=async (method,body)=>{if(method==='PATCH')config={...config,...structuredClone(body)};return structuredClone(config);};
  let onReset;
  const admin=createAdministration({directory,authDir,management,resetAuthState:async()=>onReset()});
  const riley={name:'riley',email:'riley@example.org'};
  const read=()=>JSON.parse(fs.readFileSync(target,'utf8'));
  try {
    onReset=()=>fs.writeFileSync(target,JSON.stringify(old));
    await admin.claimAccount(riley,{...old,access_token:'new',refresh_token:'new-refresh'},'personal');
    assert.equal(read().refresh_token,'new-refresh');
    // A token the proxy has already renewed again is newer than ours and must stay.
    onReset=()=>fs.writeFileSync(target,JSON.stringify({...old,access_token:'renewed',refresh_token:'renewed-refresh'}));
    await admin.claimAccount(riley,{...old,access_token:'newer',refresh_token:'newer-refresh'},'personal');
    assert.equal(read().refresh_token,'renewed-refresh');
    assert.deepEqual(fs.readdirSync(authDir),['riley.json']);
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('mine includes shared team accounts with proper permissions, hides others personal accounts, and sorts by provider and name', async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hub-mine-shared-'));
  const authDir=path.join(directory,'auth');fs.mkdirSync(authDir);
  const files={
    'claude-a.json':{type:'claude',email:'account8@example.test'},
    'hub-claude-b.json':{type:'claude',email:'account1@example.test'},
    'codex-team-1.json':{type:'codex',email:'account9@example.test'},
    'hub-codex-2.json':{type:'codex',email:'account2@example.test'},
    'hub-antigravity-1.json':{type:'antigravity',email:'account7@example.test'},
    'hub-antigravity-2.json':{type:'antigravity',email:'account6@example.test'},
    'hub-antigravity-old.json':{type:'antigravity',email:'account5@example.test',disabled:true},
  };
  for (const [name,data] of Object.entries(files)) fs.writeFileSync(path.join(authDir,name),JSON.stringify(data),{mode:0o600});
  fs.writeFileSync(path.join(directory,'account-ownership.json'),JSON.stringify({version:1,accounts:{
    'claude-a.json':{owner:'sam',visibility:'team'},
    'hub-claude-b.json':{owner:'sam',visibility:'team'},
    'codex-team-1.json':{owner:'sam',visibility:'team'},
    'hub-codex-2.json':{owner:'sam',visibility:'team'},
    'hub-antigravity-1.json':{owner:'robin',visibility:'team'},
    'hub-antigravity-2.json':{owner:'robin',visibility:'personal'},
    'hub-antigravity-old.json':{owner:'robin',visibility:'team'},
  }}));
  const users=[
    {name:'sam',email:'account4@example.test',enabled:true,role:'admin'},
    {name:'robin',email:'account3@example.test',enabled:true,role:'admin'},
    {name:'alex',email:'account0@example.test',enabled:true,role:'member'},
  ];
  fs.writeFileSync(path.join(directory,'gateway-users.json'),JSON.stringify({users}));
  const shared=['id=claude-a.json','id=hub-claude-b.json','id=codex-team-1.json','id=hub-codex-2.json','id=hub-antigravity-1.json'];
  const config={enabled:true,users:[
    {name:'sam',primary:shared,access:[]},
    {name:'robin',primary:[...shared,'id=hub-antigravity-2.json'],access:[]},
    {name:'alex',primary:['id=hub-antigravity-1.json'],access:[]},
  ]};
  const admin=createAdministration({directory,authDir,management:async()=>structuredClone(config)});
  try {
    // Active accounts sort by provider (codex, claude, antigravity) then email, with disabled last.
    const snap=await admin.snapshot();
    assert.deepEqual(snap.accounts.map(a=>a.id),[
      'hub-codex-2.json','codex-team-1.json','hub-claude-b.json','claude-a.json',
      'hub-antigravity-2.json','hub-antigravity-1.json','hub-antigravity-old.json',
    ]);
    // Admin sees owned accounts + active shared accounts owned by others (never others' personal or disabled accounts).
    const samMine=await admin.mine({name:'sam',email:'account4@example.test'});
    assert.deepEqual(samMine.accounts.map(a=>a.id),['hub-codex-2.json','codex-team-1.json','hub-claude-b.json','claude-a.json']);
    assert.ok(samMine.accounts.every(a=>a.owned===true && a.canPause===true && /^[a-f0-9]{64}$/.test(a.usageId)));
    assert.deepEqual(samMine.sharedAccounts.map(a=>a.id),['hub-antigravity-1.json']);
    assert.equal(samMine.sharedAccounts[0].owned,false);
    assert.equal(samMine.sharedAccounts[0].canPause,true);
    assert.equal(samMine.sharedAccounts[0].owner,'robin');
    assert.equal(samMine.sharedAccounts[0].usageId,crypto.createHash('sha256').update(JSON.stringify(['hub-antigravity-1.json','antigravity','account7@example.test'])).digest('hex'));
    // Member sees only assigned shared accounts without raw filenames or pause permission.
    const alexMine=await admin.mine({name:'alex',email:'account0@example.test'});
    assert.deepEqual(alexMine.accounts,[]);
    assert.equal(alexMine.sharedAccounts.length,1);
    assert.equal(alexMine.sharedAccounts[0].email,'account7@example.test');
    assert.equal(alexMine.sharedAccounts[0].canPause,false);
    assert.equal(alexMine.sharedAccounts[0].id,alexMine.sharedAccounts[0].usageId);
    assert.notEqual(alexMine.sharedAccounts[0].id,'hub-antigravity-1.json');
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});
