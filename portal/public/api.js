'use strict';

// API reference page: copy buttons and the signed-in member's account ids.
(() => {
  const origin = location.origin;
  const status = document.getElementById('api-status');
  const say = text => { status.textContent = text; };

  async function copy(text, label) {
    try { await navigator.clipboard.writeText(text); say(`${label} copied.`); }
    catch (_) { say('Copying is blocked in this browser. Select the text instead.'); }
  }
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', () => {
      const source = document.getElementById(button.dataset.copy);
      if (source) copy(source.textContent, button.dataset.label || 'Command');
    });
  }

  const providers = {codex: 'Codex', claude: 'Claude', antigravity: 'Gemini', xai: 'Grok'};
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const when = value => new Date(value).toLocaleString([], {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
  const until = time => {
    const minutes = Math.max(1, Math.round((time - Date.now()) / 60000)), hours = Math.floor(minutes / 60);
    const [major, minor] = hours < 1 ? [`${minutes}m`] : hours < 24 ? [`${hours}h`, minutes % 60 && `${minutes % 60}m`] : [`${Math.floor(hours / 24)}d`, hours % 24 && `${hours % 24}h`];
    return minor ? `${major} ${minor}` : major;
  };
  const pauseCommand = id => `curl -s ${origin}/v1/accounts/pause \\\n  -H "Authorization: Bearer $(cat ~/.dittodub-provider-hub/device-key)" \\\n` +
    `  -H 'Content-Type: application/json' -d '{"id": "${id}", "minutes": 60}'`;

  async function loadAccounts() {
    const list = document.getElementById('api-accounts');
    try {
      const reply = await fetch('/portal/usage', {credentials: 'same-origin', cache: 'no-store'});
      if (reply.status === 403) { list.replaceChildren(element('p', 'Sign in again to see your accounts.', 'muted')); return; }
      if (!reply.ok) throw new Error('unavailable');
      const {accounts} = await reply.json();
      if (!Array.isArray(accounts) || !accounts.length) {
        list.replaceChildren(element('p', 'You have no accounts yet.', 'muted'));
        return;
      }
      list.replaceChildren(...accounts.map(account => {
        const card = element('article', undefined, 'api-account');
        const head = element('div', undefined, 'api-account-head');
        head.append(element('strong', account.displayName || account.email),
          element('span', `${providers[account.provider] || account.provider}${account.displayName ? ` · ${account.email}` : ''}`));
        card.append(head);
        const weekly = (account.windows || []).find(item => item.label === '1w'), resets = Date.parse(weekly?.resetsAt);
        if (weekly) {
          const left = `${weekly.remaining}% of 1w left`;
          card.append(element('span', resets > Date.now() ? `Resets in ${until(resets)} · ${when(resets)} · ${left}` : left,
            `api-reset${!account.pausedUntil && resets > Date.now() && resets - Date.now() <= 86400000 && weekly.remaining > 20 ? ' urgent' : ''}`));
        } else card.append(element('span', 'No 1w limit reported', 'api-reset'));
        if (account.pausedUntil && Date.parse(account.pausedUntil) > Date.now()) {
          card.append(element('span', `Paused until ${when(account.pausedUntil)}`, 'api-paused'));
        }
        card.append(element('code', account.id));
        const actions = element('div', undefined, 'actions');
        const copyId = element('button', 'Copy id', 'secondary small');
        copyId.type = 'button';
        copyId.addEventListener('click', () => copy(account.id, 'Account id'));
        const copyPause = element('button', 'Copy 1-hour pause command', 'secondary small');
        copyPause.type = 'button';
        copyPause.addEventListener('click', () => copy(pauseCommand(account.id), 'Pause command'));
        actions.append(copyId, copyPause);
        card.append(actions);
        return card;
      }));
    } catch (_) {
      list.replaceChildren(element('p', 'Your accounts could not be loaded. Refresh to try again.', 'muted'));
    }
  }
  loadAccounts();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadAccounts(); });
})();
