'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {createProviderConnect}=require('./provider-connect-service.cjs');

test('provider logins are isolated per person and hand the verified staged credential to its owner',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hub-provider-flow-'));
  const children=[];const claims=[];
  const admin={async claimAccount(identity,record,visibility){claims.push({identity,record,visibility});return {email:record.email,assigned:true};}};
  const spawn=(helper,args)=>{
    const process=new EventEmitter();process.pid=1234;process.exitCode=null;process.killed=false;
    process.stdout=new PassThrough();process.stderr=new PassThrough();process.stdin=new PassThrough();
    process.kill=()=>{process.killed=true;};
    const stage=path.dirname(args[args.indexOf('-config')+1]);
    children.push({process,stage,args});
    setImmediate(()=>{
      if(args.includes('-claude-login')) process.stdout.write('https://claude.ai/oauth/authorize?state='+('aZ0_-'.repeat(8)+'abc')+'&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge_method=S256\n');
      else process.stdout.write('Codex device code: ABCD-12345\n');
    });
    return process;
  };
  const connect=createProviderConnect({directory,admin,spawn,helper:'/synthetic/helper'});
  const riley={id:'riley-session',name:'riley',email:'riley@example.org'};
  const jordan={id:'jordan-session',name:'jordan',email:'jordan@example.org'};
  try {
    const [claude,codex]=await Promise.all([connect.start(riley,{provider:'claude',visibility:'personal'}),connect.start(jordan,{provider:'codex',visibility:'team'})]);
    assert.equal(claude.status,'waiting');assert.equal(codex.deviceCode,'ABCD-12345');
    assert.notEqual(children[0].stage,children[1].stage);
    assert.equal((await connect.status({...riley,id:'other-session'})).status,'idle');
    await assert.rejects(connect.submit(riley,{callback:'http://localhost:54545/callback?state=wrong&code=abc'}),e=>e.status===400);
    await connect.submit(riley,{callback:`localhost:54545/callback?state=${'aZ0_-'.repeat(8)+'abc'}&code=abc`});
    const c=children.find(x=>x.args.includes('-claude-login'));
    fs.writeFileSync(path.join(c.stage,'auth','one.json'),JSON.stringify({type:'claude',email:'riley@example.com',access_token:'test',refresh_token:'test'}));
    c.process.exitCode=0;c.process.emit('close',0);
    assert.equal((await connect.status(riley)).status,'complete');
    assert.equal(claims[0].identity.name,'riley');assert.equal(claims[0].visibility,'personal');
    const d=children.find(x=>x.args.includes('-codex-device-login'));
    fs.writeFileSync(path.join(d.stage,'auth','one.json'),JSON.stringify({type:'codex',email:'jordan@example.com',access_token:'test',refresh_token:'test'}));
    d.process.exitCode=0;d.process.emit('close',0);
    assert.equal((await connect.status(jordan)).status,'complete');
    assert.equal(claims[1].identity.name,'jordan');assert.equal(claims[1].visibility,'team');
    assert.equal(fs.existsSync(c.stage),false);assert.equal(fs.existsSync(d.stage),false);
  } finally {connect.close();fs.rmSync(directory,{recursive:true,force:true});}
});

test('Gemini and Grok sign-ins use the Google callback and xAI device flows',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hub-provider-flow-'));
  const children=[];const claims=[];
  const admin={async claimAccount(identity,record,visibility){claims.push({identity,record,visibility});return {email:record.email,assigned:true};}};
  const spawn=(helper,args)=>{
    const process=new EventEmitter();process.pid=1234;process.exitCode=null;process.killed=false;
    process.stdout=new PassThrough();process.stderr=new PassThrough();process.stdin=new PassThrough();
    process.kill=()=>{process.killed=true;};
    const stage=path.dirname(args[args.indexOf('-config')+1]);
    children.push({process,stage,args});
    setImmediate(()=>{
      if(args.includes('-antigravity-login')) {
        const port=args[args.indexOf('-oauth-callback-port')+1];
        process.stdout.write('Visit the following URL to continue authentication:\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&redirect_uri='+
          encodeURIComponent(`http://localhost:${port}/oauth-callback`)+'&state='+('bZ0_-'.repeat(8)+'abc')+'\n');
      } else process.stdout.write('\nTo authenticate, please visit:\nhttps://accounts.x.ai/oauth2/device?user_code=WXYZ-9876\n\nThen enter this code: WXYZ-9876\n\n');
    });
    return process;
  };
  const connect=createProviderConnect({directory,admin,spawn,helper:'/synthetic/helper'});
  const riley={id:'riley-session',name:'riley',email:'riley@example.org'};
  const jordan={id:'jordan-session',name:'jordan',email:'jordan@example.org'};
  try {
    const gemini=await connect.start(riley,{provider:'antigravity',visibility:'personal'});
    assert.equal(gemini.status,'waiting');assert.match(gemini.url,/^https:\/\/accounts\.google\.com\//);assert.equal(gemini.deviceCode,undefined);
    const grok=await connect.start(jordan,{provider:'xai',visibility:'team'});
    assert.equal(grok.deviceCode,'WXYZ-9876');assert.equal(grok.url,'https://accounts.x.ai/oauth2/device?user_code=WXYZ-9876');
    await assert.rejects(connect.submit(jordan,{callback:'http://localhost:1/oauth-callback?state=x&code=y'}),e=>e.status===409);
    const g=children.find(x=>x.args.includes('-antigravity-login'));
    const port=g.args[g.args.indexOf('-oauth-callback-port')+1];
    await assert.rejects(connect.submit(riley,{callback:`http://localhost:54545/callback?state=${'bZ0_-'.repeat(8)+'abc'}&code=abc`}),e=>e.status===400);
    await assert.rejects(connect.submit(riley,{callback:`http://localhost:${port}/oauth-callback?state=wrong&code=abc`}),e=>e.status===400);
    let written='';g.process.stdin.on('data',chunk=>{written+=chunk;});
    await connect.submit(riley,{callback:`localhost:${port}/oauth-callback?state=${'bZ0_-'.repeat(8)+'abc'}&code=abc&scope=email`});
    assert.match(written,new RegExp(`^http://localhost:${port}/oauth-callback\\?`));
    fs.writeFileSync(path.join(g.stage,'auth','one.json'),JSON.stringify({type:'antigravity',email:'riley@example.com',access_token:'test',refresh_token:'test'}));
    g.process.exitCode=0;g.process.emit('close',0);
    assert.equal((await connect.status(riley)).status,'complete');
    const x=children.find(c=>c.args.includes('-xai-login'));
    fs.writeFileSync(path.join(x.stage,'auth','one.json'),JSON.stringify({type:'claude',email:'jordan@example.com',access_token:'test',refresh_token:'test'}));
    x.process.exitCode=0;x.process.emit('close',0);
    assert.equal((await connect.status(jordan)).status,'failed');
    assert.deepEqual(claims.map(c=>c.record.type),['antigravity']);
    await assert.rejects(connect.start(riley,{provider:'gemini',visibility:'personal'}),e=>e.status===400);
  } finally {connect.close();fs.rmSync(directory,{recursive:true,force:true});}
});
