// In-app replacements for alert(), confirm() and prompt().
//
// The browser's own dialogs freeze the page while they're open, so hotkeys,
// the phone remote and the projector link would all stop. These dialogs never
// block, so a show keeps running underneath them.

let dlg = null;

function ensure() {
  if (dlg) return dlg;
  dlg = document.createElement('dialog');
  dlg.className = 'ask';
  document.body.append(dlg);
  return dlg;
}

// opts: { title, message, input (default value; shows a text box), ok, cancel (null hides it), danger }
// Resolves with true / false, or with the text (null when cancelled) when there's an input.
export function ask({ title = '', message = '', input = null, ok = 'OK', cancel = 'Cancel', danger = false } = {}) {
  const d = ensure();
  if (d.open) d.close('replaced');
  d.innerHTML = '';
  const form = document.createElement('form');
  form.method = 'dialog';
  if (title) { const h = document.createElement('h2'); h.textContent = title; form.append(h); }
  if (message) { const p = document.createElement('p'); p.textContent = message; form.append(p); }
  let box = null;
  if (input !== null) {
    box = document.createElement('input');
    box.type = 'text';
    box.className = 'text-input';
    box.value = String(input);
    box.maxLength = 80;
    box.autocomplete = 'off';
    form.append(box);
  }
  const row = document.createElement('div');
  row.className = 'btn-row ask-row';
  if (cancel !== null) {
    const c = document.createElement('button');
    c.type = 'button';
    c.className = 'btn';
    c.textContent = cancel;
    c.addEventListener('click', () => d.close('cancel'));
    row.append(c);
  }
  const o = document.createElement('button');
  o.type = 'submit';
  o.value = 'ok';
  o.className = `btn ${danger ? 'danger' : 'primary'}`;
  o.textContent = ok;
  row.append(o);
  form.append(row);
  d.append(form);
  d.returnValue = '';
  return new Promise((resolve) => {
    d.addEventListener('close', () => {
      const yes = d.returnValue === 'ok';
      if (box) resolve(yes ? box.value.trim() || null : null);
      else resolve(yes);
    }, { once: true });
    d.showModal();
    if (box) { box.focus(); box.select(); }
  });
}

export const tell = (message, title = '') => ask({ title, message, cancel: null });
