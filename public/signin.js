import { api, h, showError } from './common.js';

const choices = document.querySelector('#choices');
const error = document.querySelector('#error');
const { mode } = await api('GET', '/auth/mode');
if (mode === 'local') {
  document.querySelector('#intro').textContent = 'Sign in to your local dashboard.';
  const email = h('input', { name: 'email', type: 'email', autocomplete: 'username', required: true });
  const password = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const submit = h('button', { type: 'submit', class: 'primary' }, 'Sign in');
  const form = h('form', { class: 'stack', method: 'post' },
    h('label', { class: 'field' }, 'Email', email),
    h('label', { class: 'field' }, 'Password', password), submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    showError(error, null);
    try {
      await api('POST', '/api/local-signin', { email: email.value, password: password.value });
      location.replace('/');
    } catch (problem) {
      showError(error, problem.message);
      password.value = '';
      password.focus();
      submit.disabled = false;
    }
  });
  choices.append(form);
  email.focus();
} else {
  if (location.search.includes('failed')) showError(error, 'Sign-in did not finish. Try again.');
  choices.append(h('a', { class: 'button primary', href: '/auth/signin' }, 'Sign in with your team account'));
}
