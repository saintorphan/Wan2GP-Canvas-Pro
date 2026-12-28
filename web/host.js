/* Canvas Pro, WanGP page side: puts the canvas where WanGP shows its image mask editor and
   carries pictures between the two. The canvas itself is editor.js, in an iframe. */
(() => {
if (window.CanvasProHost) return;
const COMMIT_TIMEOUT = 30000;
const HEIGHT_KEY = 'canvas-pro-height', MIN_HEIGHT = 420, MAX_HEIGHT = 4000;
const css = document.createElement('style');
css.textContent = `
#canvas-pro-wires { position: fixed !important; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
#canvas-pro:not(.cp-shown) { display: none !important; }
#canvas-pro iframe { display: block; width: 100%; height: 820px; max-height: 92vh; border: 1px solid var(--border-color-primary); border-radius: 8px; background: #1c1c1f; }
#canvas-pro iframe.cp-full { position: fixed; inset: 0; width: 100vw; height: 100vh; max-height: none; z-index: 100000; border: 0; border-radius: 0; }
/* WanGP's editor keeps its size and stays rendered: it still holds the form's value */
.cp-active > #img_editor, .cp-active > .block:has(#img_editor) { position: fixed !important; left: -20000px !important; top: 0; width: 800px !important; pointer-events: none; }
`;
document.head.appendChild(css);

const host = window.CanvasProHost = { token: null, enabled: null };
const pendingInbox = [];
let frame = null, editor = null, shown = false, waiting = null;

const section = () => document.getElementById('canvas-pro');
const anchor = () => section()?.parentElement?.closest('.wangp-magic-mask-anchor') || section()?.parentElement;
const stockEditor = () => anchor()?.querySelector('#img_editor');
const isHidden = (el) => !el || !!el.closest('.hidden, .hide, [hidden]');

function press(id) {
    const el = document.getElementById(id);
    (el?.matches('button') ? el : el?.querySelector('button'))?.click();
}

function update() {
    const box = section();
    if (!box) return;
    if (host.enabled === null) host.enabled = document.getElementById('canvas-pro-mount')?.dataset.enabled === '1';
    const inpainting = !isHidden(stockEditor());
    if (box.classList.contains('cp-shown') !== inpainting) box.classList.toggle('cp-shown', inpainting);
    const active = inpainting && host.enabled;
    const area = anchor();
    if (area && area.classList.contains('cp-active') !== active) area.classList.toggle('cp-active', active);
    if (active && !frame) {
        frame = document.createElement('iframe');
        frame.title = 'Canvas Pro';
        frame.allow = 'clipboard-read; clipboard-write; fullscreen';
        frame.src = (window.gradio_config?.root || location.origin).replace(/\/$/, '') + '/canvas_pro/';
        const saved = +localStorage.getItem(HEIGHT_KEY);
        if (saved) host.setHeight(saved, false);
        document.getElementById('canvas-pro-mount').appendChild(frame);
    }
    if (frame) {
        const display = active ? '' : 'none';
        if (frame.style.display !== display) frame.style.display = display;
        if (active && !shown && editor) { editor.shown(); press('canvas-pro-check'); }   // the model may have changed meanwhile
    }
    shown = active;
}

/* canvas -> form. Resolves once the form holds the upload `token` names. */
host.commit = (token) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting = null; reject(new Error('WanGP did not answer. Is the server still running?')); }, COMMIT_TIMEOUT);
    waiting = { token, resolve, reject, timer };
    host.token = token;
    press('canvas-pro-commit');
});
host.ack = (value) => {
    if (!waiting || !String(value).endsWith(waiting.token)) return;
    clearTimeout(waiting.timer);
    const done = waiting;
    waiting = null;
    if (String(value).startsWith('!')) done.reject(new Error('The upload expired on the server. Try again.'));
    else done.resolve();
};

/* form -> canvas */
let lastMessage = '';
host.receive = (value) => {
    if (!value || value === lastMessage) return;   // no news: the box still holds the message before
    lastMessage = value;
    const message = JSON.parse(value);
    if (editor) editor.receive(message); else pendingInbox.push(message);
};
host.ready = (api) => {
    editor = api;
    pendingInbox.length = 0;   // the pull below returns the current value
    press('canvas-pro-pull');
};

host.setEnabled = async (value) => {
    if (!value && editor && shown) await editor.flush().catch(() => {});
    host.enabled = !!value;
    update();
    if (value) press('canvas-pro-pull');
};
host.toggleFull = () => {
    const full = frame.classList.toggle('cp-full');
    document.documentElement.style.overflow = full ? 'hidden' : '';
    editor?.full(full);
    return full;
};
/* The canvas's height on the page, as the grip at its bottom sets it; remembered in this browser. null: the standard height. */
host.height = () => frame.getBoundingClientRect().height;
host.setHeight = (px, save = true) => {
    if (px == null) { frame.style.height = frame.style.maxHeight = ''; localStorage.removeItem(HEIGHT_KEY); return; }
    px = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, px)));
    frame.style.height = px + 'px'; frame.style.maxHeight = 'none';
    if (save) localStorage.setItem(HEIGHT_KEY, px);
};
const magicTrigger = () => {
    const el = anchor()?.querySelector('.wangp-magic-mask-trigger');
    return isHidden(el) ? null : el;
};
host.hasMagicMask = () => !!magicTrigger();
host.magicMask = () => {
    if (frame.classList.contains('cp-full')) host.toggleFull();
    const el = magicTrigger();
    (el?.matches('button') ? el : el?.querySelector('button'))?.click();
};

/* Leaving the canvas for anything else on the page (another model, another tab) saves the last strokes first. */
document.addEventListener('pointerdown', () => { if (shown && editor && editor.isDirty()) editor.flush().catch((error) => editor.fail(error.message)); }, true);

/* Generate / Add to Queue: send the last strokes first, then let the click through. */
let passing = false;
document.addEventListener('click', (event) => {
    if (passing || !shown || !editor || !editor.isDirty()) return;
    const button = event.target.closest?.('.canvas-pro-flush');
    if (!button) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    editor.flush().then(() => {
        passing = true;
        try { button.click(); } finally { passing = false; }
    }, (error) => editor.fail('Not generated: ' + error.message));
}, true);

new MutationObserver(update).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden'] });
update();
})();
