'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createPortal} = require('../portal/portal-service.cjs');
const {createMetrics} = require('../portal/metrics-service.cjs');
const {createModelPicker} = require('../portal/model-picker-service.cjs');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-account-hub-preview-'));
const port = Number(process.env.HUB_PREVIEW_PORT || 18765);
const identity = process.env.HUB_PREVIEW_MEMBER === '1' ? 'jordan' : 'riley';
const origin = `http://127.0.0.1:${port}`;
fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
  {name: 'riley', email: 'riley@example.org', enabled: true, role: 'admin', owner: true, keyHash: 'a'.repeat(64)},
  {name: 'jordan', email: 'jordan@example.org', enabled: true, keyHash: 'b'.repeat(64)},
]}));
const data = {version: 'a'.repeat(64), accounts: [
  {id: 'codex-work.json', provider: 'codex', email: 'work@example.com', personal: false, disabled: false, owner:'riley', visibility:'team'},
  {id: 'codex-personal.json', provider: 'codex', email: 'owner-private@example.net', personal: true, disabled: false, owner:'riley', visibility:'personal'},
  {id: 'claude-work.json', provider: 'claude', email: 'work@example.com', displayName: 'Team Claude', organization: "work@example.com's Organization", personal: true, disabled: false, owner:'riley', visibility:'personal'},
  {id: 'claude-old.json', provider: 'claude', email: 'work@example.com', organization: "work@example.com's Organization", personal: false, disabled: true},
], users: [
  {name: 'riley', email: 'riley@example.org', enabled: true, editable: true, role:'admin', owner: true, accounts: ['codex-work.json','codex-personal.json']},
  {name: 'jordan', email: 'jordan@example.org', enabled: true, editable: true, role:'member', accounts: ['codex-work.json']},
]};
let nonce;
const oauth = {authorizationUrl(args) {nonce = args.nonce; return `${origin}/oauth/callback?state=${args.state}&code=synthetic`;},
  async exchange() {return {email: `${identity}@example.org`, email_verified: true, hd: 'example.org', sub: `synthetic-${identity}`, nonce};}};
const admin = {async snapshot() {return data;}, async setPermissions(input) {data.users.find(u=>u.name===input.user).accounts=input.accounts;return {ok:true};},
  async setEnabled(input) {data.users.find(u=>u.name===input.user).enabled=input.enabled;return {ok:true};},
  async mine(current) {return {version:data.version,accounts:data.accounts.filter(a=>a.owner===current.name && !a.disabled)};},
  async setVisibility(current,input) {data.accounts.find(a=>a.id===input.id).visibility=input.visibility;return {ok:true};}};
const members = [['riley', 24, 380, 2120], ['jordan', 65, 190, 1780], ['casey', 7, 490, 1780], ['avery', 1, 138, 920], ['quinn', 3, 63, 652], ['sam', 0, 0, 0]];
const activity = {getForUsers() {return members.map(([name, recent, day, week]) => ({name, email:`${name}@example.org`,
  windows:Object.fromEntries([['tenMinutes',recent],['day',day],['week',week]].map(([key,requests]) => [key, {requests,requestBytes:requests*8281,responseBytes:requests*14772}]))}));}};
const at = hours => new Date(Date.now() + hours * 3600000).toISOString();
const usage = {async getForUser() {return {accounts:['codex','claude','antigravity'].flatMap(provider =>
  ['Studio','Engineering','Research','Research'].map((displayName,index) => ({provider, displayName, email:`${provider}-${index+1}@example.org`,
    plan:provider==='claude'?'Max':'Pro', planSize:index===3?null:index+1, organization:'',
    windows:[{label:'5h',remaining:95-index*11,resetsAt:at(2)},{label:'1w',remaining:82-index*19,resetsAt:at(43)}],
    bankedResets:provider==='codex'?2:null, resetExpirations:provider==='codex'?[at(94)]:[], renewsAt:index===3?null:at(24*(index+6)),
    checkedAt:at(index===3?-2:0), stale:index===3,
    credits:provider==='claude'?{balance:0,extraUsage:false}: {balance:400-index*40,usable:provider==='codex',minimumForUse:100,grants:[{type:'promotional_credit',remaining:400-index*40,granted:1000,expiresAt:at(240)}]},
    burnRates:{basis:'1w',stale:index===3,tenMinutes:{percent:1+index,observedSeconds:1800,windowSeconds:1800},hour:{percent:4+index,observedSeconds:index?3600:1800,windowSeconds:3600},day:{percent:18+index,observedSeconds:86400,windowSeconds:86400}},
  })))};}};
let providerState = {status:'idle'};
const providerConnect = {
  async start(current,input) {providerState={status:'waiting',provider:input.provider,visibility:input.visibility,url:input.provider==='codex'?'https://auth.openai.com/codex/device':'https://claude.ai/oauth/authorize?synthetic=1',deviceCode:'TEST-1234'};return providerState;},
  async submit() {providerState={status:'complete',account:'demo@example.com',assigned:true,visibility:'personal'};return providerState;},
  async status() {return providerState;},async cancel() {providerState={status:'idle'};},
};
const devices={list(){return [{id:'a'.repeat(64),kind:'device',name:'Example laptop',email:'jordan@example.org',platform:'Darwin',lastIp:'203.0.113.42',lastSeenAt:new Date().toISOString()}];},revoke(){},note(){}};
let previewNow = Date.now();
const metrics = createMetrics({directory, now: () => previewNow, flushMs: 60000});
const sampleModels = [
  ['codex', 'gpt-5.4', 520, 4200],
  ['claude', 'claude-fable-5.2', 980, 7400],
  ['claude', 'claude-sonnet-4-6', 640, 3900],
  ['antigravity', 'gemini-4-neon', 780, 5100],
];
const baseNow = Date.now();
for (let h = 23; h >= 0; h--) {
  previewNow = baseNow - h * 3600000;
  const busy = h % 8 >= 2 && h % 8 <= 5;
  const count = busy ? 18 : 6;
  for (let i = 0; i < count; i++) {
    const [provider, model, baseTtft, baseDur] = sampleModels[(h + i) % sampleModels.length];
    const conc = busy ? (i % 4) + 1 : (i % 2) + 1;
    const mult = 1 + (conc - 1) * 0.22;
    metrics.record({
      provider, model, statusCode: busy && i === 0 && conc >= 4 ? 429 : 200,
      ttftMs: Math.round(baseTtft * mult), durationMs: Math.round(baseDur * mult),
      requestBytes: 12000 + i * 500, responseBytes: 18000 + i * 900,
      concurrency: conc, activeUsers: Math.min(3, conc),
      actorKey: `m:${['riley', 'jordan', 'casey'][i % 3]}`, source: i % 5 === 0 ? 'worker' : 'member',
    });
  }
}
previewNow = baseNow;
metrics.flush();
const sampleLists = {
  claude: {data: [['claude-opus-5-6','Claude Opus 5.6'],['claude-sonnet-5-6','Claude Sonnet 5.6'],['claude-haiku-5-5','Claude Haiku 5.5'],['claude-opus-5-5','Claude Opus 5.5'],['claude-sonnet-5','Claude Sonnet 5']].map(([id,display_name])=>({id,display_name}))},
  codex: {models: [['gpt-6.3-astra','GPT 6.3 Astra'],['gpt-6.2-sol','GPT 6.2 Sol'],['gpt-6.2-astra','GPT 6.2 Astra']].map(([slug,display_name])=>({slug,display_name,visibility:'list'}))},
  gemini: {models: [['gemini-4-neon-high','Gemini 4 Neon (High)'],['gemini-4-neon-low','Gemini 4 Neon (Low)'],['gemini-3.8-flash','Gemini 3.8 Flash'],['gemini-3-flash','Gemini 3 Flash']].map(([id,displayName])=>({name:'models/'+id,displayName}))},
};
const modelPicker=createModelPicker({directory,fetchList:async app=>sampleLists[app]});
const server=createPortal({directory, origin, workspaceDomain: 'example.org', oauth, admin, usage, activity, metrics, providerConnect, devices, modelPicker});
server.listen(port,'127.0.0.1');
process.on('SIGINT',()=>server.close(()=>{fs.rmSync(directory,{recursive:true,force:true});process.exit(0);}));
