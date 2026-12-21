import { api, h, showError } from './common.js';

const choices = document.querySelector('#choices');

if (location.search.includes('failed')) {
  showError(document.querySelector('#error'), 'Sign-in did not finish. Try again, or ask an administrator to check the identity provider settings.');
}

const localUser = (user, title, detail) => h('button', {
  class: 'choice',
  onclick: async () => {
    await api('POST', '/api/local-signin', { user });
    location.href = '/';
  },
}, h('strong', {}, title), h('span', {}, detail));

const { mode } = await api('GET', '/auth/mode');
if (mode === 'local') {
  document.querySelector('#intro').textContent = 'This copy runs on your computer only. Choose who to sign in as.';
  choices.append(
    localUser('owner', 'Administrator', 'Adds APIs, sends any request, reads the audit log'),
    localUser('tester', 'Tester', 'Sends read-only requests to approved routes'),
  );
} else {
  choices.append(h('a', { class: 'button primary', href: '/auth/signin' }, 'Sign in with your team account'));
}
