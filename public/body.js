import { fill, h, showError } from './common.js';

const FIELD_TYPES = [['text', 'Text'], ['number', 'Number'], ['boolean', 'True/false'], ['json', 'JSON']];
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

export function typeSelect(selected = 'text') {
  const select = h('select', { class: 'type', 'aria-label': 'Field type' },
    FIELD_TYPES.map(([value, label]) => h('option', { value }, label)));
  select.value = selected;
  return select;
}

function valueControl(type, value) {
  const props = { class: 'mono value', 'aria-label': 'Field value' };
  if (type === 'boolean') {
    const select = h('select', props, ['', 'true', 'false'].map((v) => h('option', { value: v }, v || 'Not sent')));
    select.value = ['true', 'false'].includes(value) ? value : '';
    return select;
  }
  return h('input', { ...props, value, placeholder: { text: 'Value', number: '123', json: '["a", "b"]' }[type] });
}

const randomDigits = (length) => Array.from({ length }, () => Math.floor(Math.random() * 10)).join('');

/**
 * A test value for one field. Phone numbers and emails come from ranges reserved for examples,
 * so a random value never sends a message to a real person.
 */
export function randomValue(name, type) {
  if (type === 'boolean') return String(Math.random() < 0.5);
  if (/phone|mobile|msisdn/i.test(name)) return `${type === 'number' ? '' : '+'}120255501${randomDigits(2)}`;
  if (type === 'number') return String(100000 + Math.floor(Math.random() * 900000));
  const id = Math.random().toString(36).slice(2, 10);
  return /e-?mail/i.test(name) ? `test-${id}@example.com` : `test-${id}`;
}

const isJson = (text) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** One field as JSON text. Numbers and JSON keep exactly what was typed, so long numbers stay exact. */
function encodeField({ name, type, value }) {
  const text = value.trim();
  if (type === 'number' && !NUMBER.test(text)) throw new Error(`${name} must be a number.`);
  if (type === 'json' && !isJson(text)) throw new Error(`${name} is not valid JSON.`);
  return `${JSON.stringify(name)}: ${type === 'text' ? JSON.stringify(value) : text}`;
}

function toField([name, value]) {
  if (typeof value === 'string') return { name, type: 'text', value };
  if (typeof value === 'number') return { name, type: 'number', value: String(value) };
  if (typeof value === 'boolean') return { name, type: 'boolean', value: String(value) };
  return { name, type: 'json', value: JSON.stringify(value) };
}

/** Lets a tester fill in the JSON body as fields, or switch to writing the JSON directly. */
export function createBodyEditor({ rows, text, help, error, addButton, modeButton, onChange }) {
  let asJson = false;
  let route = null;

  const read = () => [...rows.children].map((row) => ({
    name: row.querySelector('.name').value.trim(),
    type: row.querySelector('.type').value,
    value: row.querySelector('.value').value,
  }));

  function addRow({ name = '', type = 'text', value = '' } = {}) {
    const select = typeSelect(type);
    const nameInput = h('input', { class: 'mono name', 'aria-label': 'Field name', placeholder: 'Name', value: name });
    const random = h('button', {
      type: 'button',
      class: 'small',
      'aria-label': 'Fill in a random value',
      disabled: type === 'json',
      onclick: () => {
        row.querySelector('.value').value = randomValue(nameInput.value, select.value);
        onChange();
      },
    }, 'Random');
    const remove = h('button', {
      type: 'button',
      class: 'small',
      'aria-label': 'Remove field',
      onclick: () => {
        row.remove();
        onChange();
      },
    }, 'Remove');
    const row = h('div', { class: 'pair body-row' }, nameInput, select, valueControl(type, value),
      h('div', { class: 'inline' }, random, remove));
    select.addEventListener('change', () => {
      const current = row.querySelector('.value');
      current.replaceWith(valueControl(select.value, current.value));
      random.disabled = select.value === 'json';
    });
    rows.append(row);
    return nameInput;
  }

  function showMode(json) {
    asJson = json;
    text.hidden = !json;
    rows.hidden = json;
    help.hidden = json;
    addButton.hidden = json;
    modeButton.textContent = json ? 'Use fields' : 'Edit as JSON';
    showError(error, null);
  }

  function fieldsToJson() {
    const filled = read().filter(({ name, value }) => name || value);
    if (filled.some(({ name }) => !name)) throw new Error('Enter a name for each body field.');
    const sent = filled.filter(({ value }) => value !== '');
    if (new Set(sent.map(({ name }) => name)).size !== sent.length) throw new Error('Each body field needs a different name.');
    return sent.length ? `{\n${sent.map((field) => `  ${encodeField(field)}`).join(',\n')}\n}` : null;
  }

  function jsonToFields() {
    if (!text.value.trim()) return [];
    const value = isJson(text.value) ? JSON.parse(text.value) : null;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('Only a valid JSON object, such as {"phone": "123"}, can be shown as fields.');
    }
    return Object.entries(value).map(toField);
  }

  addButton.addEventListener('click', () => {
    addRow().focus();
    onChange();
  });
  modeButton.addEventListener('click', () => {
    try {
      if (asJson) {
        const fields = jsonToFields();
        fill(rows);
        (fields.length ? fields : [{}]).forEach(addRow);
      } else {
        text.value = fieldsToJson() ?? '';
      }
      showMode(!asJson);
      onChange();
    } catch (problem) {
      showError(error, problem.message);
    }
  });

  return {
    loadJson(body) {
      text.value = body;
      showMode(true);
      onChange();
      text.focus();
    },
    setRoute({ bodyFields }, key) {
      const kept = key === route ? read().filter(({ name, value }) => name || value) : [];
      if (key !== route) {
        text.value = '';
        showMode(false);
      }
      route = key;
      const names = new Set(kept.map(({ name }) => name));
      const fields = [...kept, ...bodyFields.filter(({ name }) => !names.has(name))];
      fill(rows);
      (fields.length ? fields : [{}]).forEach(addRow);
    },
    /** The body as JSON text, or null when nothing was entered. */
    toJson: () => (asJson ? text.value.trim() || null : fieldsToJson()),
  };
}
