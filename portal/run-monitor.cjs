#!/usr/bin/env node
'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createMonitor}=require('./monitor-service.cjs');
const {loadHubConfig}=require('./hub-config.cjs');
const {createAdministration}=require('./admin-service.cjs');
const {createUsage}=require('./usage-service.cjs');
const {createRoutingUsage}=require('./routing-usage-service.cjs');
const {createUsageHistory}=require('./usage-history-service.cjs');
const {createClaudeExtraUsagePolicy}=require('./claude-extra-usage-policy.cjs');
const {createResetCreditWatcher}=require('./reset-credit-watcher.cjs');
const {createClaudeResetWatcher}=require('./claude-reset-watcher.cjs');
const {createCreditUsageWatcher}=require('./credit-usage-watcher.cjs');
const {createPlanChangeWatcher}=require('./plan-change-watcher.cjs');
const {createWeeklyResetWatcher}=require('./weekly-reset-watcher.cjs');
const {createUsageResetWatcher}=require('./usage-reset-watcher.cjs');
const {createStaleCooldownWatcher}=require('./stale-cooldown-watcher.cjs');
process.umask(0o077);
const directory=path.join(process.env.HOME,'.local/share/cliproxy-hub');
const authDir=path.join(process.env.HOME,'.cli-proxy-api');
const hub=loadHubConfig(directory);
// Alerts link to the website when there is one; otherwise to the admin CLI.
const monitor=createMonitor({directory,authDir,hubUrl:hub.portal?hub.hubUrl+'/':''});
const admin=createAdministration({directory,authDir});
const usage=createUsage({
  admin,authDir,details:false,routingCredits:true,
});
const planUsage=createUsage({admin,authDir,details:true,planSizes:hub.planSizes});
// Alert once when an account starts spending credits (hub fallback or direct use).
let creditWatcher;
try {
  creditWatcher=createCreditUsageWatcher({directory,enqueue:monitor.enqueue,accountLabel(file){
    let email;try{email=JSON.parse(fs.readFileSync(path.join(authDir,path.basename(file.id)),'utf8')).email;}catch(_){}
    return monitor.accountLabel({...file,email});
  }});
} catch (_) {console.error('Credit usage watcher could not start; check its private state.');}
// On reset day, tell the team when a weekly limit with more than 20% unused resets.
let weeklyResetWatcher;
try {
  weeklyResetWatcher=createWeeklyResetWatcher({directory,authDir,enqueue:monitor.enqueue});
} catch (_) {console.error('Weekly reset watcher could not start; check weekly-reset-watcher.json.');}
// Tell the team whenever a weekly limit resets, with what was left before it.
let usageResetWatcher;
try {
  usageResetWatcher=createUsageResetWatcher({directory,authDir,enqueue:monitor.enqueue});
} catch (_) {console.error('Usage reset watcher could not start; check usage-reset-watcher.json.');}
// Put a Codex account back into rotation when its plan is refilled early.
const staleCooldownWatcher=createStaleCooldownWatcher({authDir});
const routingUsage=createRoutingUsage({directory,history:createUsageHistory({directory}),usage,
  onSnapshot(snapshot) {
    try {creditWatcher?.observe(snapshot);} catch (_) {}
    try {weeklyResetWatcher?.observe(snapshot);} catch (_) {}
    try {usageResetWatcher?.observe(snapshot);} catch (_) {}
    try {void staleCooldownWatcher.observe(snapshot).catch(()=>{});} catch (_) {}
  }});
const planWatcher=createPlanChangeWatcher({directory,usage:planUsage,enqueue:monitor.enqueue,accountLabel:monitor.accountLabel});
const claudePolicy=createClaudeExtraUsagePolicy({directory,authDir});
// Keep an optional watcher failure isolated from quota feeds and model traffic.
let resetWatcher;
try {
  resetWatcher=createResetCreditWatcher({directory,authDir,enqueue:monitor.enqueue,accountLabel:monitor.accountLabel,
    async afterReset(id) {
      usage.invalidateAccount(id);
      await routingUsage.refresh();
      // A refresh already in progress may have observed the pre-reset generation.
      await routingUsage.refresh();
    }});
} catch (_) {
  console.error('Reset credit watcher could not start; check its private state.');
  try {monitor.enqueue('reset-watcher-start-failed','⚠️ Multi-Account Hub: automatic banked reset redemption could not start. Check the private watcher state on the hub computer. Model requests are still running.');} catch (_) {}
}
// Claude banked resets are redeemed by hand on claude.ai; this only reminds on Discord.
let claudeResetWatcher;
try {
  claudeResetWatcher=createClaudeResetWatcher({directory,authDir,enqueue:monitor.enqueue,accountLabel:monitor.accountLabel});
} catch (_) {
  console.error('Claude reset watcher could not start; check its private state.');
  try {monitor.enqueue('claude-reset-watcher-start-failed','⚠️ Multi-Account Hub: Claude banked reset reminders could not start. Check claude-reset-watcher.json on the hub computer. Model requests are still running.');} catch (_) {}
}
let stopped=false;
let quotaTimer;
let policyTimer;
let planTimer;
function scanAndDeliver() {
  if(stopped)return;
  try {monitor.scanDevices();} catch (_) {}
  void monitor.flush().catch(()=>{});
}
function health() {if(!stopped)void monitor.checkHealth().catch(()=>{});}
function quotas() {
  if(stopped)return;
  void routingUsage.refresh().catch(()=>{}).finally(()=>{
    if(!stopped)quotaTimer=setTimeout(quotas,50000+Math.floor(Math.random()*20000));
  });
}
function billingPolicy() {
  if(stopped)return;
  void claudePolicy.refresh().catch(()=>{}).finally(()=>{
    if(!stopped)policyTimer=setTimeout(billingPolicy,60000);
  });
}
function plans() {
  if(stopped)return;
  void planWatcher.refresh().catch(()=>{}).finally(()=>{
    if(!stopped)planTimer=setTimeout(plans,planWatcher.checkInterval);
  });
}
function resetDiscovery() {
  if(!stopped && resetWatcher)void resetWatcher.refresh().catch(()=>{});
  if(!stopped && claudeResetWatcher)void claudeResetWatcher.refresh().catch(()=>{});
}
function resetDeadlines() {
  if(!stopped && resetWatcher)void resetWatcher.redeemDue().catch(()=>{});
  if(!stopped && claudeResetWatcher)try {claudeResetWatcher.remind();} catch (_) {}
}
scanAndDeliver();health();quotas();billingPolicy();plans();resetDiscovery();resetDeadlines();
const scanTimer=setInterval(scanAndDeliver,5000),healthTimer=setInterval(health,60000);
const resetDiscoveryTimer=setInterval(resetDiscovery,30000),resetDeadlineTimer=setInterval(resetDeadlines,1000);
function shutdown() {stopped=true;resetWatcher?.stop();claudeResetWatcher?.stop();clearInterval(resetDiscoveryTimer);clearInterval(resetDeadlineTimer);clearInterval(scanTimer);clearInterval(healthTimer);clearTimeout(quotaTimer);clearTimeout(policyTimer);clearTimeout(planTimer);setTimeout(()=>process.exit(0),1000).unref();}
process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);
