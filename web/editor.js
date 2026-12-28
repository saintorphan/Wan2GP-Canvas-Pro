/* Canvas Pro editor.
   A document is a background, a stack of layers (one paint layer, any number of image layers) and
   a mask. Image layers keep their source pixels and a transform, so resizing, flipping and rotating
   never degrade them. Pixel canvases are never changed once they are in the history: every edit
   replaces the canvas it touches (see edited()), which makes undo a matter of keeping references. */
(() => {
'use strict';
const $ = (id) => document.getElementById(id);
const host = (() => { try { return parent !== window ? parent.CanvasProHost : null; } catch { return null; } })();
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const HISTORY_STEPS = 60, HISTORY_BYTES = 768 * 1024 * 1024, COMMIT_DELAY = 700;

function makeCanvas(w, h, source) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
    if (source) c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
    return c;
}
const ctxOf = (c) => { const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; return x; };
/* a changed copy of a canvas; the original stays valid for the history */
function edited(canvas, change) {
    const c = makeCanvas(canvas.width, canvas.height, canvas), x = ctxOf(c);
    change(x, c);
    return c;
}

/* ---------- document ---------- */
let nextId = 1;
let doc = null;            // {w,h,bg,layers,mask,cut,grow,active}
const view = { zoom: 1, x: 0, y: 0 };
const tool = { name: 'move', target: 'paint', color: '#e83e8c', previous: '#ffffff', size: 40, hardness: 80, opacity: 100, strength: 60, gradient: 'linear-clear', tolerance: 32, sample: 1, showMask: true };
let recent = ['#000000', '#ffffff', '#808080', '#d9a07a', '#8a5a3c', '#c0392b', '#e8b23e', '#3f8f4f', '#2f6fb0', '#6b4fa0'];

const paintLayer = (w, h) => ({ id: nextId++, type: 'paint', name: 'Paint', visible: true, opacity: 1, blend: 'source-over', masks: true, canvas: makeCanvas(w, h) });
function newDoc(bg) {
    cloneFrom = cloneShift = null;
    const { width: w, height: h } = bg, paint = paintLayer(w, h);
    return { w, h, bg, layers: [paint], mask: makeCanvas(w, h), cut: makeCanvas(w, h), grow: doc ? doc.grow : 12, active: paint.id };
}
const activeLayer = () => doc && doc.layers.find((l) => l.id === doc.active);
const thePaint = () => doc.layers.find((l) => l.type === 'paint');
const copyDoc = (d) => ({ ...d, layers: d.layers.map((l) => ({ ...l, t: l.t && { ...l.t } })) });

/* ---------- history ---------- */
let past = [], at = -1;
function canvasesOf(d) { return [d.bg, d.mask, d.cut, ...d.layers.flatMap((l) => [l.canvas, l.src, l.erased].filter(Boolean))]; }
function record() {
    past = past.slice(0, at + 1);
    past.push(copyDoc(doc));
    while (past.length > HISTORY_STEPS) past.shift();
    for (;;) {
        const unique = new Set(past.flatMap(canvasesOf));
        let bytes = 0;
        unique.forEach((c) => { bytes += c.width * c.height * 4; });
        if (bytes <= HISTORY_BYTES || past.length <= 4) break;
        past.shift();
    }
    at = past.length - 1;
    changed();
}
function step(by) {
    endGesture();
    if (!doc) {   // cleared: undo brings back the canvas as it was
        if (by < 0 && past[at]) { doc = copyDoc(past[at]); fit(); changed(); }
        return;
    }
    if (at + by < 0 || at + by >= past.length) return;
    at += by;
    const resized = !doc || doc.w !== past[at].w || doc.h !== past[at].h;
    doc = copyDoc(past[at]);
    if (resized) fit();
    changed();
}

/* Something the exported picture or mask depends on has changed. */
let revision = 0, sentRevision = 0;
function changed(send = true) {
    revision++;
    maskCache = null; flatCache = null;
    if (send) scheduleCommit(); else sentRevision = revision;
    panel(); redraw();
}

/* ---------- compositing ---------- */
let stroke = null;         // {canvas, mode:'draw'|'erase', target:'paint'|'mask'|layer id}
let maskCache = null, flatCache = null, flatPixels = null;

function placeLayer(x, l) {
    x.translate(l.t.x, l.t.y); x.rotate(l.t.r); x.scale(l.t.sx, l.t.sy);
    x.drawImage(l.canvas, -l.canvas.width / 2, -l.canvas.height / 2);
}
function drawLayerPixels(x, l) {   // in document space, without opacity or blending
    x.save();
    if (l.type === 'image') placeLayer(x, l); else x.drawImage(l.canvas, 0, 0);
    x.restore();
}
const strokeAlpha = () => tool.name === 'smudge' ? 1 : tool.opacity / 100;
/* the layer with the stroke in progress applied, as a document-sized canvas */
function withStroke(l) {
    const c = makeCanvas(doc.w, doc.h), x = ctxOf(c);
    drawLayerPixels(x, l);
    x.globalAlpha = strokeAlpha();
    if (stroke.mode === 'erase') x.globalCompositeOperation = 'destination-out';
    x.drawImage(stroke.canvas, 0, 0);
    return c;
}
function drawLayers(x) {
    for (const l of doc.layers) {
        if (!l.visible) continue;
        const live = stroke && stroke.target === l.id;
        x.save();
        x.globalAlpha = l.opacity; x.globalCompositeOperation = l.blend;
        if (live) x.drawImage(withStroke(l), 0, 0); else drawLayerPixels(x, l);
        x.restore();
    }
}
function flatten() {
    const still = !stroke || stroke.target === 'mask';
    if (flatCache && still) return flatCache;
    const c = makeCanvas(doc.w, doc.h), x = ctxOf(c);
    x.fillStyle = '#fff'; x.fillRect(0, 0, doc.w, doc.h);
    x.drawImage(doc.bg, 0, 0); drawLayers(x);
    if (still) { flatCache = c; flatPixels = null; }
    return c;
}
function pixels() {
    const c = flatten();
    if (!flatPixels) flatPixels = ctxOf(c).getImageData(0, 0, doc.w, doc.h);
    return flatPixels;
}

/* White, alpha = where the model regenerates: (drawn mask + grown layers) - areas erased from it */
function fullMask() {
    if (maskCache && !stroke) return maskCache;
    const { w, h } = doc, out = makeCanvas(w, h), x = ctxOf(out);
    const sources = doc.layers.filter((l) => l.visible && l.masks && l.opacity > 0);
    if (sources.length) {
        const shape = makeCanvas(w, h), s = ctxOf(shape);
        for (const l of sources) if (stroke && stroke.target === l.id) s.drawImage(withStroke(l), 0, 0); else drawLayerPixels(s, l);
        // soft edges and shadows belong to the object: drawing the shape over itself makes them solid
        const solid = makeCanvas(w, h, shape), so = ctxOf(solid);
        for (let i = 0; i < 4; i++) so.drawImage(makeCanvas(w, h, solid), 0, 0);
        x.drawImage(solid, 0, 0);
        for (let r = doc.grow; r > 0; r = r > 6 ? Math.floor(r * 0.6) : 0) {
            const spokes = clamp(Math.ceil(r * 1.6), 12, 48);
            for (let i = 0; i < spokes; i++) x.drawImage(solid, Math.cos(i / spokes * 2 * Math.PI) * r, Math.sin(i / spokes * 2 * Math.PI) * r);
        }
    }
    x.drawImage(doc.mask, 0, 0);
    if (stroke && stroke.target === 'mask' && stroke.mode === 'draw') x.drawImage(stroke.canvas, 0, 0);
    x.globalCompositeOperation = 'destination-out';
    if (stroke && stroke.target === 'mask' && stroke.mode === 'draw') x.drawImage(edited(doc.cut, (c) => { c.globalCompositeOperation = 'destination-out'; c.drawImage(stroke.canvas, 0, 0); }), 0, 0);
    else x.drawImage(doc.cut, 0, 0);
    if (stroke && stroke.target === 'mask' && stroke.mode === 'erase') x.drawImage(stroke.canvas, 0, 0);
    x.globalCompositeOperation = 'source-in'; x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);
    if (!stroke) maskCache = out;
    return out;
}
function maskPicture() {   // hard black / white, opaque
    const c = makeCanvas(doc.w, doc.h), x = ctxOf(c);
    x.fillStyle = '#000'; x.fillRect(0, 0, doc.w, doc.h); x.drawImage(fullMask(), 0, 0);
    const image = x.getImageData(0, 0, doc.w, doc.h), d = new Uint32Array(image.data.buffer);
    for (let i = 0; i < d.length; i++) d[i] = (d[i] & 255) > 127 ? 0xffffffff : 0xff000000;
    x.putImageData(image, 0, 0);
    return c;
}

/* ---------- screen ---------- */
const screen = $('screen'), sx = screen.getContext('2d');
let frameAsked = false, pointer = null;   // pointer: last position in document space
function redraw() { if (!frameAsked) { frameAsked = true; requestAnimationFrame(paintScreen); } }
const tint = document.createElement('canvas');
let checker = null;
function paintScreen() {
    frameAsked = false;
    const ratio = devicePixelRatio || 1, w = screen.clientWidth, h = screen.clientHeight;
    if (!w || !h) return;   // hidden: shown() draws it again
    if (screen.width !== Math.round(w * ratio) || screen.height !== Math.round(h * ratio)) { screen.width = Math.round(w * ratio); screen.height = Math.round(h * ratio); }
    sx.setTransform(ratio, 0, 0, ratio, 0, 0);
    sx.clearRect(0, 0, w, h);
    $('empty').hidden = !!doc; $('carry').hidden = !carried;
    if (!doc) return;
    if (!checker) {
        const c = makeCanvas(16, 16), x = ctxOf(c);
        x.fillStyle = '#5a5a60'; x.fillRect(0, 0, 16, 16); x.fillStyle = '#6a6a70'; x.fillRect(0, 0, 8, 8); x.fillRect(8, 8, 8, 8);
        checker = sx.createPattern(c, 'repeat');
    }
    const box = [view.x, view.y, doc.w * view.zoom, doc.h * view.zoom];
    sx.fillStyle = checker; sx.fillRect(...box);
    sx.save();
    sx.beginPath(); sx.rect(...box); sx.clip();
    sx.imageSmoothingEnabled = view.zoom < 3; sx.imageSmoothingQuality = 'high';
    sx.drawImage(flatten(), ...box);
    if (tool.showMask && tool.target === 'mask') {
        tint.width = doc.w; tint.height = doc.h;
        const x = tint.getContext('2d');
        x.drawImage(fullMask(), 0, 0);
        x.globalCompositeOperation = 'source-in'; x.fillStyle = '#ff3b3b'; x.fillRect(0, 0, doc.w, doc.h);
        sx.globalAlpha = 0.45; sx.drawImage(tint, ...box);
    }
    sx.restore();
    if (tool.showMask && tool.target !== 'mask') drawMaskOutline(box, w, h);
    if (tool.name === 'move') { drawGuides(); drawHandles(); }
    if (gesture && gesture.lasso) drawLasso();
    if (gesture && gesture.line) {
        const [a, b] = gesture.line.map(toScreen);
        for (const [color, width] of [['#000', 3], ['#fff', 1.2]]) { sx.strokeStyle = color; sx.lineWidth = width; sx.beginPath(); sx.moveTo(a.x, a.y); sx.lineTo(b.x, b.y); sx.stroke(); }
    }
    if (tool.name === 'clone' && cloneFrom) {   // where the copy comes from
        const q = toScreen(cloneShift && pointer ? { x: pointer.x + cloneShift.x, y: pointer.y + cloneShift.y } : cloneFrom);
        for (const [color, width] of [['#000', 3], ['#fff', 1.2]]) { sx.strokeStyle = color; sx.lineWidth = width; sx.beginPath(); sx.moveTo(q.x - 8, q.y); sx.lineTo(q.x + 8, q.y); sx.moveTo(q.x, q.y - 8); sx.lineTo(q.x, q.y + 8); sx.stroke(); }
    }
    const picking = currentTool() === 'eyedropper';
    if (gesture && gesture.resize && tool.target === 'paint') {   // preview of the brush being shaped
        const c = brushTip(tool.color), q = toScreen(pointer), n = c.width * view.zoom;
        sx.globalAlpha = 0.7; sx.drawImage(c, q.x - n / 2, q.y - n / 2, n, n); sx.globalAlpha = 1;
    }
    if (pointer && picking) drawLoupe();
    else if (pointer && ['brush', 'eraser', 'clone', 'smudge'].includes(currentTool())) {
        const p = toScreen(pointer), r = Math.max(1, tool.size * view.zoom / 2);
        for (const [color, extra] of [['#000a', 1], ['#fff', 0]]) { sx.strokeStyle = color; sx.lineWidth = 1; sx.beginPath(); sx.arc(p.x, p.y, r + extra, 0, 7); sx.stroke(); }
    }
}
/* The picture stays free of tint, so colours on screen are the real ones. */
function drawMaskOutline(box, w, h) {
    const m = fullMask();
    for (const [width, color] of [[2.2, '#000a'], [1.1, '#ff6a6a']]) {
        tint.width = w; tint.height = h;
        const x = tint.getContext('2d');
        for (let i = 0; i < 8; i++) x.drawImage(m, box[0] + Math.cos(i * Math.PI / 4) * width, box[1] + Math.sin(i * Math.PI / 4) * width, box[2], box[3]);
        x.globalCompositeOperation = 'destination-out'; x.drawImage(m, ...box);
        x.globalCompositeOperation = 'source-in'; x.fillStyle = color; x.fillRect(0, 0, w, h);
        sx.drawImage(tint, 0, 0);
    }
}
const toScreen = (p) => ({ x: p.x * view.zoom + view.x, y: p.y * view.zoom + view.y });
const toDoc = (e) => { const r = screen.getBoundingClientRect(); return { x: (e.clientX - r.left - view.x) / view.zoom, y: (e.clientY - r.top - view.y) / view.zoom }; };
function fit() {
    if (!doc || !screen.clientWidth) return;
    const m = 34, w = screen.clientWidth, h = screen.clientHeight;
    view.zoom = Math.min((w - 2 * m) / doc.w, (h - 2 * m) / doc.h, 4);
    if (view.zoom <= 0) view.zoom = 0.1;
    view.x = (w - doc.w * view.zoom) / 2; view.y = (h - doc.h * view.zoom) / 2;
    zoomLabel(); redraw();
}
function zoomAt(factor, cx, cy) {
    const zoom = clamp(view.zoom * factor, 0.02, 40), k = zoom / view.zoom;
    view.x = cx - (cx - view.x) * k; view.y = cy - (cy - view.y) * k; view.zoom = zoom;
    zoomLabel(); redraw();
}
const zoomLabel = () => { $('zoom').textContent = Math.round(view.zoom * 100) + '%'; };

/* ---------- transform ---------- */
const HANDLES = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
const turn = (x, y, r) => ({ x: x * Math.cos(r) - y * Math.sin(r), y: x * Math.sin(r) + y * Math.cos(r) });
function handlePoint(l, hx, hy) {
    const p = turn(hx * l.canvas.width * l.t.sx / 2, hy * l.canvas.height * l.t.sy / 2, l.t.r);
    return { x: l.t.x + p.x, y: l.t.y + p.y };
}
function rotatePoint(l) {   // on screen, a fixed distance above the visually-top edge
    const up = turn(0, -Math.abs(l.canvas.height * l.t.sy) / 2 * view.zoom - 26, l.t.r), c = toScreen(l.t);
    return { x: c.x + up.x, y: c.y + up.y };
}
const editable = () => { const l = activeLayer(); return l && l.type === 'image' && l.visible ? l : null; };
function drawHandles() {
    const l = editable();
    if (!l) return;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => toScreen(handlePoint(l, x, y)));
    const knob = rotatePoint(l), edge = turn(0, -Math.abs(l.canvas.height * l.t.sy) / 2 * view.zoom, l.t.r), c = toScreen(l.t);
    for (const [color, width] of [['#000a', 3], ['#fff', 1.2]]) {
        sx.strokeStyle = color; sx.lineWidth = width;
        sx.beginPath(); corners.forEach((p, i) => i ? sx.lineTo(p.x, p.y) : sx.moveTo(p.x, p.y)); sx.closePath();
        sx.moveTo(c.x + edge.x, c.y + edge.y); sx.lineTo(knob.x, knob.y); sx.stroke();
    }
    sx.fillStyle = '#fff'; sx.strokeStyle = '#e83e8c'; sx.lineWidth = 1.6;
    for (const [hx, hy] of HANDLES) {
        const p = toScreen(handlePoint(l, hx, hy));
        sx.save(); sx.translate(p.x, p.y); sx.rotate(l.t.r); sx.beginPath(); sx.rect(-4.5, -4.5, 9, 9); sx.fill(); sx.stroke(); sx.restore();
    }
    sx.beginPath(); sx.arc(knob.x, knob.y, 5.5, 0, 7); sx.fill(); sx.stroke();
}
function hitHandle(l, p) {
    const s = toScreen(p), near = (q, d) => Math.hypot(q.x - s.x, q.y - s.y) <= d;
    if (near(rotatePoint(l), 11)) return 'rotate';
    // the closest one wins, so small layers remain usable
    const best = HANDLES.map((h) => ({ h, q: toScreen(handlePoint(l, ...h)) })).map((o) => ({ ...o, d: Math.hypot(o.q.x - s.x, o.q.y - s.y) })).sort((a, b) => a.d - b.d)[0];
    if (best.d <= 11) return best.h;
    // just outside a corner turns the layer, as in other editors
    const corner = Math.min(...HANDLES.filter(([x, y]) => x && y).map((h) => { const q = toScreen(handlePoint(l, ...h)); return Math.hypot(q.x - s.x, q.y - s.y); }));
    return corner <= 30 && !inside(l, p) ? 'rotate' : null;
}
function toSource(l, p) {
    const q = turn(p.x - l.t.x, p.y - l.t.y, -l.t.r);
    return { x: q.x / l.t.sx + l.canvas.width / 2, y: q.y / l.t.sy + l.canvas.height / 2 };
}
const inside = (l, p) => { const q = toSource(l, p); return q.x >= 0 && q.y >= 0 && q.x < l.canvas.width && q.y < l.canvas.height; };
const opaqueAt = (l, p) => { if (!inside(l, p)) return false; const q = toSource(l, p); return ctxOf(l.canvas).getImageData(Math.floor(q.x), Math.floor(q.y), 1, 1).data[3] > 12; };

function dragHandle(g, p, e) {
    const l = activeLayer(), t0 = g.start, w = l.canvas.width, h = l.canvas.height;
    if (g.handle === 'rotate') {
        let r = t0.r + Math.atan2(p.y - t0.y, p.x - t0.x) - Math.atan2(g.from.y - t0.y, g.from.x - t0.x);
        if (e.shiftKey) r = Math.round(r / (Math.PI / 12)) * Math.PI / 12;
        l.t.r = Math.atan2(Math.sin(r), Math.cos(r));
        return;
    }
    const [hx, hy] = g.handle, centred = e.altKey, reach = centred ? 1 : 2;
    const fixed = centred ? t0 : g.opposite;
    const q = turn(p.x - g.grab.x - fixed.x, p.y - g.grab.y - fixed.y, -t0.r);
    const v0 = { x: hx * w * t0.sx * reach / 2, y: hy * h * t0.sy * reach / 2 };
    let kx = hx ? q.x / v0.x : 1, ky = hy ? q.y / v0.y : 1;
    if (hx && hy && !e.shiftKey) kx = ky = (q.x * v0.x + q.y * v0.y) / (v0.x * v0.x + v0.y * v0.y);
    const least = (k, size) => Math.abs(k * size) < 2 ? (k < 0 ? -2 : 2) / size : k;   // never collapse to nothing
    kx = least(kx, Math.abs(w * t0.sx)); ky = least(ky, Math.abs(h * t0.sy));
    l.t.sx = t0.sx * kx; l.t.sy = t0.sy * ky;
    if (centred) { l.t.x = t0.x; l.t.y = t0.y; return; }
    // sides without a handle direction keep their centre line
    const c = turn(hx * w * l.t.sx / 2, hy * h * l.t.sy / 2, t0.r);
    l.t.x = fixed.x + c.x; l.t.y = fixed.y + c.y;
}
/* moving sticks to the canvas's edges and centre (hold Ctrl to move freely) */
let guides = [];
function snap(l, off) {
    guides = [];
    if (off) return;
    const c = Math.abs(Math.cos(l.t.r)), s = Math.abs(Math.sin(l.t.r)), w = Math.abs(l.canvas.width * l.t.sx), h = Math.abs(l.canvas.height * l.t.sy);
    for (const [axis, size, half] of [['x', doc.w, (w * c + h * s) / 2], ['y', doc.h, (w * s + h * c) / 2]]) {
        const best = [0, size / 2, size].flatMap((line) => [-half, 0, half].map((o) => ({ line, d: line - (l.t[axis] + o) }))).sort((a, b) => Math.abs(a.d) - Math.abs(b.d))[0];
        if (Math.abs(best.d) * view.zoom <= 6) { l.t[axis] += best.d; guides.push([axis, best.line]); }
    }
}
function drawGuides() {
    sx.strokeStyle = '#38d6ff'; sx.lineWidth = 1;
    for (const [axis, at] of guides) {
        const a = toScreen(axis === 'x' ? { x: at, y: 0 } : { x: 0, y: at }), b = toScreen(axis === 'x' ? { x: at, y: doc.h } : { x: doc.w, y: at });
        sx.beginPath(); sx.moveTo(a.x, a.y); sx.lineTo(b.x, b.y); sx.stroke();
    }
}
function changeLayer(change) { const l = editable(); if (l) { endGesture(); change(l, l.t); record(); } }
const flip = (axis) => changeLayer((l, t) => { t.r = -t.r; if (axis === 'x') t.sx = -t.sx; else t.sy = -t.sy; });
const scaleToFit = (w, h) => Math.min(1, doc.w / w, doc.h / h);
function resetLayer(l) { const s = scaleToFit(l.canvas.width, l.canvas.height); l.t = { x: doc.w / 2, y: doc.h / 2, sx: s, sy: s, r: 0 }; }

/* ---------- strokes ---------- */
let gesture = null, tip = null;
function brushTip(color) {
    const hard = tool.target === 'mask' ? 1 : tool.hardness / 100, key = `${tool.size}|${hard}|${color}`;
    if (tip && tip.key === key) return tip.canvas;
    const n = Math.max(2, Math.ceil(tool.size) + 2), c = makeCanvas(n, n), x = ctxOf(c), r = tool.size / 2;
    const g = x.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, r);
    const [cr, cg, cb] = rgb(color);
    for (let i = 0; i <= 8; i++) {   // smooth falloff from the hard core to the rim
        const f = i / 8;
        g.addColorStop(Math.min(1, hard + (1 - hard) * f), `rgba(${cr},${cg},${cb},${0.5 + 0.5 * Math.cos(Math.PI * f)})`);
    }
    x.fillStyle = g; x.beginPath(); x.arc(n / 2, n / 2, r, 0, 7); x.fill();
    tip = { key, canvas: c };
    return c;
}
function strokeTo(g, p, pressure) {
    const x = ctxOf(stroke.canvas), color = stroke.color, hard = tool.target === 'mask' || tool.hardness >= 100;
    const size = Math.max(1, tool.size * pressure);
    if (hard) {
        x.strokeStyle = color; x.lineWidth = size; x.lineCap = x.lineJoin = 'round';
        x.beginPath(); x.moveTo(g.last.x, g.last.y); x.lineTo(p.x + (p.x === g.last.x && p.y === g.last.y ? 0.01 : 0), p.y); x.stroke();
        g.last = p;
        return;
    }
    const c = brushTip(color), gap = Math.max(1, size * 0.12);
    const n = size + 2, dx = p.x - g.last.x, dy = p.y - g.last.y, length = Math.hypot(dx, dy);
    if (g.first) { x.drawImage(c, p.x - n / 2, p.y - n / 2, n, n); g.first = false; }
    let d = gap;
    for (; d <= length; d += gap) x.drawImage(c, g.last.x + dx * d / length - n / 2, g.last.y + dy * d / length - n / 2, n, n);
    if (length >= gap) { const done = (d - gap) / length; g.last = { x: g.last.x + dx * done, y: g.last.y + dy * done }; }
}
function beginStroke(mode) {
    let target = 'mask';
    if (tool.target === 'paint') {
        // colour always goes to the paint layer; the eraser works on whichever layer is selected
        const l = mode === 'erase' && activeLayer() ? activeLayer() : thePaint();
        l.visible = true; doc.active = l.id; target = l.id;
    } else tool.showMask = true;
    stroke = { canvas: makeCanvas(doc.w, doc.h), mode, target, color: target === 'mask' || mode === 'erase' ? '#ffffff' : tool.color };
    if (target !== 'mask' && mode === 'draw') remember(tool.color);
}
function endStroke() {
    const s = stroke;
    stroke = null;
    if (!s) return;
    if (s.target === 'mask') {
        const add = (x) => x.drawImage(s.canvas, 0, 0), remove = (x) => { x.globalCompositeOperation = 'destination-out'; x.drawImage(s.canvas, 0, 0); };
        doc.mask = edited(doc.mask, s.mode === 'draw' ? add : remove);
        doc.cut = edited(doc.cut, s.mode === 'draw' ? remove : add);
    } else {
        const l = doc.layers.find((q) => q.id === s.target), alpha = strokeAlpha();
        if (l.type === 'paint') l.canvas = edited(l.canvas, (x) => { x.globalAlpha = alpha; if (s.mode === 'erase') x.globalCompositeOperation = 'destination-out'; x.drawImage(s.canvas, 0, 0); });
        else l.canvas = edited(l.canvas, (x, c) => {   // bring the stroke into the image's own pixels
            x.globalAlpha = alpha; x.globalCompositeOperation = 'destination-out';
            x.translate(c.width / 2, c.height / 2); x.scale(1 / l.t.sx, 1 / l.t.sy); x.rotate(-l.t.r); x.translate(-l.t.x, -l.t.y);
            x.drawImage(s.canvas, 0, 0);
        });
    }
    record();
}
/* Clone and smudge read the visible picture and write to the paint layer, so nothing below is changed. */
let cloneFrom = null, cloneShift = null;
function dab(p, make) {   // the picture made by `make`, cut to the brush's shape, at p
    const c = brushTip('#ffffff'), n = c.width, patch = makeCanvas(n, n), x = ctxOf(patch);
    make(x, n);
    x.globalCompositeOperation = 'destination-in'; x.drawImage(c, 0, 0);
    ctxOf(stroke.canvas).drawImage(patch, p.x - n / 2, p.y - n / 2);
    return patch;
}
function alongStroke(g, p, use) {
    const gap = Math.max(1, tool.size * 0.1), dx = p.x - g.last.x, dy = p.y - g.last.y, length = Math.hypot(dx, dy);
    if (g.first) { use(p); g.first = false; }
    let d = gap;
    for (; d <= length; d += gap) use({ x: g.last.x + dx * d / length, y: g.last.y + dy * d / length });
    if (length >= gap) { const done = (d - gap) / length; g.last = { x: g.last.x + dx * done, y: g.last.y + dy * done }; }
}
function cloneTo(g, p) { alongStroke(g, p, (q) => dab(q, (x, n) => x.drawImage(g.source, n / 2 - q.x - cloneShift.x, n / 2 - q.y - cloneShift.y))); }
function smudgeTo(g, p) {
    alongStroke(g, p, (q) => {
        const n = brushTip('#ffffff').width, under = makeCanvas(n, n), x = ctxOf(under);
        x.drawImage(g.source, n / 2 - q.x, n / 2 - q.y);
        if (g.carried) { x.globalAlpha = 0.55 + 0.44 * tool.strength / 100; x.drawImage(g.carried, 0, 0); }
        g.carried = under;
        const patch = dab(q, (y) => y.drawImage(under, 0, 0));
        ctxOf(g.source).drawImage(patch, q.x - n / 2, q.y - n / 2);   // the next dab sees this one
    });
}
function drawGradient(a, b, e) {
    if (e.shiftKey) { const r = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / (Math.PI / 12)) * Math.PI / 12, n = Math.hypot(b.x - a.x, b.y - a.y); b = { x: a.x + Math.cos(r) * n, y: a.y + Math.sin(r) * n }; }
    const x = ctxOf(stroke.canvas), g = tool.gradient.startsWith('radial') ? x.createRadialGradient(a.x, a.y, 0, a.x, a.y, Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))) : x.createLinearGradient(a.x, a.y, b.x, b.y);
    const [cr, cg, cb] = rgb(tool.color);
    g.addColorStop(0, tool.color); g.addColorStop(1, tool.gradient.endsWith('clear') ? `rgba(${cr},${cg},${cb},0)` : tool.previous);
    x.clearRect(0, 0, doc.w, doc.h); x.fillStyle = g; x.fillRect(0, 0, doc.w, doc.h);
    gesture.line = [a, b];
}
function drawShape(a, b, e) {
    if (tool.name === 'gradient') return drawGradient(a, b, e);
    const x = ctxOf(stroke.canvas);
    x.clearRect(0, 0, doc.w, doc.h);
    x.fillStyle = x.strokeStyle = stroke.color; x.lineWidth = tool.size; x.lineCap = 'round';
    let dx = b.x - a.x, dy = b.y - a.y;
    x.beginPath();
    if (tool.name === 'line') {
        if (e.shiftKey) { const r = Math.round(Math.atan2(dy, dx) / (Math.PI / 12)) * Math.PI / 12, n = Math.hypot(dx, dy); dx = Math.cos(r) * n; dy = Math.sin(r) * n; }
        x.moveTo(a.x, a.y); x.lineTo(a.x + dx, a.y + dy); x.stroke();
        return;
    }
    if (e.shiftKey) { const n = Math.max(Math.abs(dx), Math.abs(dy)); dx = Math.sign(dx || 1) * n; dy = Math.sign(dy || 1) * n; }
    if (tool.name === 'rect') x.rect(a.x, a.y, dx, dy);
    else x.ellipse(a.x + dx / 2, a.y + dy / 2, Math.abs(dx) / 2, Math.abs(dy) / 2, 0, 0, 7);
    x.fill();
}
function drawLasso() {
    const points = gesture.lasso.map(toScreen);
    for (const [color, dash] of [['#000', []], ['#fff', [5, 4]]]) {
        sx.strokeStyle = color; sx.lineWidth = 1.4; sx.setLineDash(dash);
        sx.beginPath(); points.forEach((p, i) => i ? sx.lineTo(p.x, p.y) : sx.moveTo(p.x, p.y)); sx.stroke();
    }
    sx.setLineDash([]);
}
function fillLasso(points) {
    if (points.length < 3) return;
    beginStroke('draw');
    const x = ctxOf(stroke.canvas);
    x.fillStyle = stroke.color; x.beginPath(); points.forEach((p, i) => i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y)); x.fill();
    endStroke();
}
function bucket(p) {
    const px = Math.floor(p.x), py = Math.floor(p.y), { w, h } = doc;
    if (px < 0 || py < 0 || px >= w || py >= h) return;
    const d = pixels().data, o = (py * w + px) * 4, r = d[o], g = d[o + 1], b = d[o + 2], tol = tool.tolerance;
    beginStroke('draw');
    const out = new ImageData(w, h), fill = new Uint32Array(out.data.buffer), [cr, cg, cb] = rgb(stroke.color), value = (0xff000000 | cb << 16 | cg << 8 | cr) >>> 0;
    const match = (i) => !fill[i] && Math.abs(d[i * 4] - r) <= tol && Math.abs(d[i * 4 + 1] - g) <= tol && Math.abs(d[i * 4 + 2] - b) <= tol;
    const stack = [py * w + px];
    while (stack.length) {
        const seed = stack.pop();
        if (!match(seed)) continue;
        const row = Math.floor(seed / w) * w;
        let left = seed, right = seed;
        while (left > row && match(left - 1)) left--;
        while (right < row + w - 1 && match(right + 1)) right++;
        for (let i = left; i <= right; i++) fill[i] = value;
        for (const next of [-w, w]) {
            let open = false;
            for (let i = left + next; i <= right + next; i++) {
                if (i < 0 || i >= w * h) break;
                const m = match(i);
                if (m && !open) stack.push(i);
                open = m;
            }
        }
    }
    ctxOf(stroke.canvas).putImageData(out, 0, 0);
    endStroke();
}

/* ---------- eyedropper ---------- */
const hexOf = (c) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
function colorAt(p) {
    const px = Math.floor(p.x), py = Math.floor(p.y);
    if (!doc || px < 0 || py < 0 || px >= doc.w || py >= doc.h) return null;
    const d = pixels().data, half = (tool.sample - 1) / 2, sum = [0, 0, 0];
    let n = 0;
    for (let y = Math.max(0, py - half); y <= Math.min(doc.h - 1, py + half); y++) for (let x = Math.max(0, px - half); x <= Math.min(doc.w - 1, px + half); x++) {
        const o = (y * doc.w + x) * 4;
        sum[0] += d[o]; sum[1] += d[o + 1]; sum[2] += d[o + 2]; n++;
    }
    return hexOf(sum.map((v) => v / n));
}
/* A round magnifier centred on the pointer. The framed cell in the middle is exactly what gets picked;
   the ring compares it (upper half) with the current colour (lower half). */
function drawLoupe() {
    const color = colorAt(pointer);
    if (!color) return;
    const cells = 15, cell = 10, size = cells * cell, radius = size / 2 - 4, s = toScreen(pointer);
    const px = Math.floor(pointer.x), py = Math.floor(pointer.y), half = (cells - 1) / 2, x0 = s.x - size / 2, y0 = s.y - size / 2;
    sx.save();
    sx.beginPath(); sx.arc(s.x, s.y, radius, 0, 7); sx.clip();
    sx.fillStyle = '#1c1c1f'; sx.fillRect(x0, y0, size, size);
    sx.imageSmoothingEnabled = false;
    sx.drawImage(flatten(), px - half, py - half, cells, cells, x0, y0, size, size);
    sx.strokeStyle = '#8886'; sx.lineWidth = 0.5; sx.beginPath();
    for (let i = 1; i < cells; i++) { sx.moveTo(x0 + i * cell, y0); sx.lineTo(x0 + i * cell, y0 + size); sx.moveTo(x0, y0 + i * cell); sx.lineTo(x0 + size, y0 + i * cell); }
    sx.stroke();
    sx.restore();
    const old = gesture && gesture.pick ? gesture.before : tool.color;
    for (const [from, to, fill] of [[Math.PI, 2 * Math.PI, color], [0, Math.PI, old]]) { sx.strokeStyle = fill; sx.lineWidth = 12; sx.beginPath(); sx.arc(s.x, s.y, radius + 6, from, to); sx.stroke(); }
    for (const [r, c] of [[radius, '#0008'], [radius + 12, '#0008'], [radius + 13, '#fffc']]) { sx.strokeStyle = c; sx.lineWidth = 1; sx.beginPath(); sx.arc(s.x, s.y, r, 0, 7); sx.stroke(); }
    const box = tool.sample * cell;
    sx.strokeStyle = '#000'; sx.lineWidth = 3; sx.strokeRect(s.x - box / 2, s.y - box / 2, box, box);
    sx.strokeStyle = '#fff'; sx.lineWidth = 1.4; sx.strokeRect(s.x - box / 2, s.y - box / 2, box, box);
    const below = s.y + radius + 44 < screen.clientHeight, ty = below ? s.y + radius + 30 : s.y - radius - 30;
    sx.fillStyle = '#26262aee'; sx.beginPath(); sx.roundRect(s.x - 36, ty - 11, 72, 22, 5); sx.fill();
    sx.fillStyle = '#fff'; sx.font = '12px ui-monospace, monospace'; sx.textAlign = 'center'; sx.textBaseline = 'middle'; sx.fillText(color, s.x, ty + 0.5); sx.textAlign = 'left';
}
function pickAt(p) { const c = colorAt(p); if (c) { tool.color = c; colours(); } }
function endPick(g) {
    if (tool.color !== g.before) { tool.previous = g.before; remember(tool.color); }
    if (tool.target === 'mask') tool.target = 'paint';   // a colour is for painting
    // picking is a step in painting: go back to the tool it interrupted
    if (tool.name === 'eyedropper' && returnTo) { tool.name = returnTo; returnTo = null; }
    options(); panel(); updateCursor();
}
function setColor(hex) {
    if (hex !== tool.color) tool.previous = tool.color;
    tool.color = hex; colours();
}
function remember(hex) { recent = [hex, ...recent.filter((c) => c !== hex)].slice(0, 20); }

/* ---------- pointer ---------- */
let spaceHeld = false, altHeld = false, returnTo = null;
const PAINTING = ['brush', 'clone', 'smudge', 'gradient', 'bucket', 'line', 'rect', 'ellipse', 'lasso'];
/* Alt turns any painting tool into the eyedropper while it is held */
const currentTool = () => spaceHeld ? 'hand' : (gesture && gesture.pick) || (altHeld && !gesture && tool.target === 'paint' && PAINTING.includes(tool.name)) ? 'eyedropper' : tool.name;
const ROTATE_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" fill="none" stroke-linecap="round" stroke-linejoin="round"><g id="a"><path d="M5 15A8 8 0 1 1 19 15M19 15l-4-2M19 15l2-4" stroke="#fff" stroke-width="4"/><path d="M5 15A8 8 0 1 1 19 15M19 15l-4-2M19 15l2-4" stroke="#000" stroke-width="1.8"/></g></svg>')}") 12 12, grab`;
function updateCursor() {
    const t = currentTool();
    let c = { hand: gesture ? 'grabbing' : 'grab', brush: 'none', eraser: 'none', clone: 'none', smudge: 'none', eyedropper: colorAt(pointer || { x: -1, y: -1 }) ? 'none' : 'not-allowed', move: 'default' }[t] || 'crosshair';
    const l = t === 'move' && editable();
    if (l && pointer) {
        const h = gesture ? gesture.handle : hitHandle(l, pointer);
        if (h === 'rotate') c = ROTATE_CURSOR;
        else if (h) { const p = turn(h[0] * Math.sign(l.t.sx), h[1] * Math.sign(l.t.sy), l.t.r), a = (Math.round(Math.atan2(p.y, p.x) / (Math.PI / 4)) + 8) % 4; c = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][a]; }
        else if (inside(l, pointer)) c = altHeld ? 'copy' : 'move';
    }
    screen.style.cursor = c;
}
screen.addEventListener('pointerdown', (e) => {
    if (!doc || gesture || e.button > 2) return;
    window.focus(); closeMenu();
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    altHeld = e.altKey;
    const p = pointer = toDoc(e), t = e.button === 1 ? 'hand' : currentTool();
    e.preventDefault();
    if (e.button === 2) {
        if (['brush', 'eraser', 'clone', 'smudge', 'line'].includes(tool.name)) { screen.setPointerCapture(e.pointerId); gesture = { resize: { x: e.clientX, y: e.clientY, size: tool.size, hardness: tool.hardness, at: p } }; }
        return;
    }
    screen.setPointerCapture(e.pointerId);
    if (t === 'hand') gesture = { pan: { x: e.clientX - view.x, y: e.clientY - view.y } };
    else if (t === 'eyedropper') { gesture = { pick: true, before: tool.color }; pickAt(p); }
    else if (t === 'brush' || t === 'eraser') {
        beginStroke(t === 'eraser' ? 'erase' : 'draw');
        gesture = { draw: true, last: p, first: true };
        strokeTo(gesture, p, pressureOf(e));
    } else if (t === 'clone') {
        if (e.ctrlKey || e.metaKey || !cloneFrom) {
            if (e.ctrlKey || e.metaKey) { cloneFrom = p; cloneShift = null; } else sync('Ctrl-click the place to copy from first.');
        } else {
            if (!cloneShift) cloneShift = { x: cloneFrom.x - p.x, y: cloneFrom.y - p.y };   // kept for the next strokes
            const source = makeCanvas(doc.w, doc.h, flatten());
            beginStroke('draw'); gesture = { draw: true, last: p, first: true, source, use: cloneTo }; cloneTo(gesture, p);
        }
    } else if (t === 'smudge') {
        const source = makeCanvas(doc.w, doc.h, flatten());
        beginStroke('draw'); gesture = { draw: true, last: p, first: true, source, use: smudgeTo }; smudgeTo(gesture, p);
    } else if (t === 'bucket') bucket(p);
    else if (t === 'lasso') gesture = { lasso: [p] };
    else if (t === 'move') {
        let l = editable(), handle = l && hitHandle(l, p);
        if (!handle && !(l && inside(l, p))) {   // pick the topmost picture under the pointer
            const hit = [...doc.layers].reverse().find((q) => q.type === 'image' && q.visible && opaqueAt(q, p));
            if (hit) { doc.active = hit.id; l = hit; panel(); } else l = null;
        }
        if (l && !handle && e.altKey) l = copyOf(l, 0);   // Alt-drag leaves the original in place
        if (l) {
            gesture = { layer: true, fresh: e.altKey && !handle, handle, from: p, start: { ...l.t } };
            if (Array.isArray(handle)) { const q = handlePoint(l, ...handle); gesture.grab = { x: p.x - q.x, y: p.y - q.y }; gesture.opposite = handlePoint(l, -handle[0], -handle[1]); }
        }
    } else { beginStroke('draw'); gesture = { shape: p }; }
    updateCursor(); redraw();
});
const pressureOf = (e) => e.pointerType === 'pen' ? clamp(e.pressure * 1.4, 0.1, 1) : 1;
screen.addEventListener('pointermove', (e) => {
    altHeld = e.altKey; pointer = toDoc(e);
    const g = gesture;
    if (g) {
        if (g.pan) { view.x = e.clientX - g.pan.x; view.y = e.clientY - g.pan.y; }
        else if (g.resize) {
            tool.size = clamp(Math.round(g.resize.size + (e.clientX - g.resize.x) / view.zoom), 1, 400);
            if (tool.target === 'paint') tool.hardness = clamp(Math.round(g.resize.hardness - (e.clientY - g.resize.y) / 2), 0, 100);
            pointer = g.resize.at; options();
        } else if (g.pick) pickAt(pointer);
        else if (g.draw) { const all = e.getCoalescedEvents ? e.getCoalescedEvents() : []; for (const q of all.length ? all : [e]) (g.use || strokeTo)(g, toDoc(q), pressureOf(q)); }
        else if (g.shape) drawShape(g.shape, pointer, e);
        else if (g.lasso) g.lasso.push(pointer);
        else if (g.layer) {
            g.moved = true;
            if (g.handle) dragHandle(g, pointer, e);
            else {
                let dx = pointer.x - g.from.x, dy = pointer.y - g.from.y;
                if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
                const l = activeLayer(); l.t.x = g.start.x + dx; l.t.y = g.start.y + dy;
                snap(l, e.ctrlKey || e.metaKey);
            }
            maskCache = flatCache = null; numbers();
        }
    }
    updateCursor(); info(); redraw();
});
function endGesture() {
    const g = gesture;
    gesture = null;
    if (!g) return;
    if (g.pick) endPick(g);
    else if (stroke) endStroke();
    else if (g.lasso) fillLasso(g.lasso);
    else if (g.layer && (g.moved || g.fresh)) { guides = []; record(); }
}
screen.addEventListener('pointerup', () => { endGesture(); updateCursor(); redraw(); });
screen.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!doc || tool.name !== 'move') return;
    const p = toDoc(e), current = editable();
    const l = current && inside(current, p) ? current : [...doc.layers].reverse().find((q) => q.type === 'image' && q.visible && opaqueAt(q, p));
    if (l) { doc.active = l.id; panel(); redraw(); layerMenu(e, l); }
});
screen.addEventListener('pointercancel', () => { endGesture(); redraw(); });
screen.addEventListener('pointerleave', () => { if (!gesture) { pointer = null; info(); redraw(); } });
screen.addEventListener('wheel', (e) => {
    if (!doc) return;
    e.preventDefault();
    const r = screen.getBoundingClientRect();
    zoomAt(Math.exp(-clamp(e.deltaY, -120, 120) * 0.0015), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });

/* ---------- loading pictures ---------- */
const loadImage = (url) => new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = () => reject(new Error('That file is not a picture this browser can read.')); i.src = url; });
async function bitmapFrom(blob) {
    const url = URL.createObjectURL(blob);
    try {
        const image = await loadImage(url);
        let w = image.naturalWidth, h = image.naturalHeight;
        if (blob.type === 'image/svg+xml') {   // vectors have no pixels of their own: render them at canvas size
            const k = Math.max(doc ? doc.w : 1024, doc ? doc.h : 1024) / Math.max(w || 1, h || 1);
            w = (w || 1) * k; h = (h || 1) * k;
        }
        if (!w || !h) throw new Error('That picture has no size.');
        return makeCanvas(w, h, image);
    } finally { URL.revokeObjectURL(url); }
}
/* Empties the canvas and the form's picture. Whatever is opened or dropped next is the background. */
function clearCanvas() {
    if (!doc) return;
    endGesture(); clearTimeout(timer); timer = 0;
    doc = null; maskCache = flatCache = null;
    changed();
}
async function openBackground(blob) {
    const picture = await bitmapFrom(blob);
    endGesture();
    doc = newDoc(edited(picture, (x, c) => { x.globalCompositeOperation = 'destination-over'; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); }));
    fit(); record();
}
async function addImage(blob, name, where) {
    if (!doc) return openBackground(blob);
    const canvas = await bitmapFrom(blob);
    endGesture();
    const l = { id: nextId++, type: 'image', name: (name || 'Image').replace(/\.[a-z0-9]+$/i, ''), visible: true, opacity: 1, blend: 'source-over', masks: true, canvas, src: canvas };
    resetLayer(l);   // at its own size, or smaller when the canvas is smaller
    if (where) {     // where it was dropped, but wholly on the canvas
        const hw = canvas.width * l.t.sx / 2, hh = canvas.height * l.t.sy / 2;
        l.t.x = clamp(where.x, hw, doc.w - hw); l.t.y = clamp(where.y, hh, doc.h - hh);
    }
    const i = doc.layers.findIndex((q) => q.id === doc.active);
    doc.layers.splice(i < 0 ? doc.layers.length : i + 1, 0, l);
    doc.active = l.id;
    setTool('move'); record();
}
async function addAll(files, where) {
    for (const f of files) {
        try { await addImage(f, f.name, where); } catch (error) { fail(`${f.name || 'Picture'}: ${error.message}`); }
    }
}
const pickedFiles = (input, use) => input.addEventListener('change', () => { const files = [...input.files]; input.value = ''; if (files.length) use(files); });

let dragDepth = 0;
addEventListener('dragenter', (e) => { e.preventDefault(); if (!draggedLayer && ++dragDepth) document.body.classList.add('dragging'); });
addEventListener('dragleave', () => { if (!draggedLayer && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', async (e) => {
    e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
    if (draggedLayer) return;
    const where = e.target === screen ? toDoc(e) : null, files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
    if (files.length) return addAll(files, where);
    // a picture dragged out of the WanGP page, such as a gallery result
    const url = (e.dataTransfer.getData('text/uri-list') || '').split('\n').find((u) => u && !u.startsWith('#'));
    if (!url) return;
    try {
        if (!/^data:image\//.test(url) && new URL(url).origin !== location.origin) throw new Error('Pictures from other sites cannot be read directly. Save it, then drop the file.');
        const blob = await (await fetch(url)).blob();
        if (!blob.type.startsWith('image/')) throw new Error('That is not a picture.');
        await addImage(blob, decodeURIComponent(url.split(/[?#]/)[0].split('/').pop()).slice(0, 60), where);
    } catch (error) { fail(error.message); }
});
addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); addAll(files.map((f) => new File([f], 'Pasted', { type: f.type }))); }
});

/* ---------- layers ---------- */
function removeLayer(l) {
    if (!l) return;
    endGesture();
    if (l.type === 'paint') l.canvas = makeCanvas(doc.w, doc.h);
    else { const i = doc.layers.indexOf(l); doc.layers.splice(i, 1); doc.active = (doc.layers[i] || doc.layers[i - 1]).id; }
    record();
}
function copyOf(l, offset) {
    const c = { ...l, id: nextId++, name: l.name.replace(/( copy)?$/, ' copy'), t: { ...l.t, x: l.t.x + offset, y: l.t.y + offset } };
    doc.layers.splice(doc.layers.indexOf(l) + 1, 0, c); doc.active = c.id;
    return c;
}
function duplicate() { const l = activeLayer(); if (l && l.type === 'image') { endGesture(); copyOf(l, 16); record(); } }
function moveLayer(l, to) {
    endGesture();
    const from = doc.layers.indexOf(l);
    if (from < 0 || to < 0 || to >= doc.layers.length || to === from) return;
    doc.layers.splice(from, 1); doc.layers.splice(to, 0, l); record();
}

/* ---------- right-click menus ---------- */
function openMenu(e, items) {
    const m = $('context');
    m.replaceChildren(...items.map((item) => {
        if (!item) return document.createElement('hr');
        const [label, action, shortcut] = item, b = document.createElement('button'), k = document.createElement('kbd');
        k.textContent = shortcut || ''; b.append(label, k); b.disabled = !action; b.setAttribute('role', 'menuitem');
        b.onclick = () => { m.hidden = true; action(); };
        return b;
    }));
    m.hidden = false;
    m.style.left = Math.max(4, Math.min(e.clientX, innerWidth - m.offsetWidth - 6)) + 'px'; m.style.top = Math.max(4, Math.min(e.clientY, innerHeight - m.offsetHeight - 6)) + 'px';
}
function layerMenu(e, l) {
    const i = doc.layers.indexOf(l), top = doc.layers.length - 1, arrange = [
        ['Bring forward', i < top && (() => moveLayer(l, i + 1))], ['Bring to front', i < top && (() => moveLayer(l, top))],
        ['Send backward', i > 0 && (() => moveLayer(l, i - 1))], ['Send to back', i > 0 && (() => moveLayer(l, 0))]];
    if (l.type === 'paint') return openMenu(e, [...arrange, null, ['Clear', () => removeLayer(l), 'Del']]);
    openMenu(e, [['Flip horizontal', () => flip('x')], ['Flip vertical', () => flip('y')],
        ['Rotate 90° right', () => changeLayer((q, t) => { t.r = Math.atan2(Math.sin(t.r + Math.PI / 2), Math.cos(t.r + Math.PI / 2)); })],
        ['Fit to canvas', () => changeLayer((q, t) => { const c = Math.abs(Math.cos(t.r)), s = Math.abs(Math.sin(t.r)), w = Math.abs(q.canvas.width * t.sx), h = Math.abs(q.canvas.height * t.sy), k = Math.min(doc.w / (w * c + h * s), doc.h / (w * s + h * c)); t.sx *= k; t.sy *= k; t.x = doc.w / 2; t.y = doc.h / 2; })],
        ['Reset transform', () => changeLayer(resetLayer)], ['Restore erased parts', l.canvas !== l.src && (() => changeLayer((q) => { q.canvas = q.src; }))], null,
        ...arrange, null, ['Duplicate', duplicate, 'Ctrl+J'], ['Delete', () => removeLayer(l), 'Del']]);
}
function maskMenu(e) {
    openMenu(e, [['Mask everything', maskAll], ['Invert mask', invertMask], ['Clear mask', clearMask], null, ['Magic Mask…', host && host.hasMagicMask() && (() => flush().then(() => host.magicMask(), (error) => fail(error.message)))]]);
}
function invertMask() { endGesture(); const m = fullMask(); doc.mask = edited(makeCanvas(doc.w, doc.h), (x) => { x.fillStyle = '#fff'; x.fillRect(0, 0, doc.w, doc.h); x.globalCompositeOperation = 'destination-out'; x.drawImage(m, 0, 0); }); doc.cut = makeCanvas(doc.w, doc.h, m); record(); }
function maskAll() { endGesture(); doc.mask = edited(makeCanvas(doc.w, doc.h), (x) => { x.fillStyle = '#fff'; x.fillRect(0, 0, doc.w, doc.h); }); doc.cut = makeCanvas(doc.w, doc.h); tool.showMask = true; record(); }
function clearMask() { endGesture(); doc.mask = makeCanvas(doc.w, doc.h); doc.cut = makeCanvas(doc.w, doc.h); record(); }

/* ---------- panels ---------- */
const ICONS = {
    move: '<path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/>',
    brush: '<path d="M20 4 10 14M9 13c-3 0-4 2-4 4 0 1-1 2-2 2 2 2 9 2 9-3 0-2-1-3-3-3z"/>',
    eraser: '<path d="m4 15 9-10 7 6-8 9H8zM9 9l7 7M12 20h8"/>',
    eyedropper: '<path d="m13 7 4 4M15 9l-9 9-3 3 1-5 9-9M12 6l6 6M16 5c1-2 3-2 4-1s1 3-1 4l-2 2-3-3z"/>',
    bucket: '<path d="m5 12 7-8 8 8-7 7zM5 12h14M12 4 9 2M21 16c1 2 1 4 0 4s-1-2 0-4z"/>',
    lasso: '<path d="M8 16C5 15 3 13 3 10c0-4 4-6 9-6s9 2 9 6-4 6-9 6c-2 0-3 0-4-1M8 14c2 1 2 4 0 7"/>',
    line: '<path d="M4 20 20 4"/>', rect: '<rect x="4" y="6" width="16" height="12"/>', ellipse: '<ellipse cx="12" cy="12" rx="9" ry="7"/>',
    hand: '<path d="M8 12V6a1.5 1.5 0 0 1 3 0v5V4a1.5 1.5 0 0 1 3 0v7V6a1.5 1.5 0 0 1 3 0v8c0 5-3 7-6 7s-4-1-6-4l-2-4c0-2 2-2 3 0z"/>',
    undo: '<path d="M8 5 4 9l4 4M4 9h9a6 6 0 0 1 0 12h-3"/>', redo: '<path d="m16 5 4 4-4 4M20 9h-9a6 6 0 0 0 0 12h3"/>',
    full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>', swap: '<path d="M4 8h14l-4-4M20 16H6l4 4"/>',
    eye: '<path d="M2 12c4-7 16-7 20 0-4 7-16 7-20 0z"/><circle cx="12" cy="12" r="3"/>', bin: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    mask: '<circle cx="12" cy="12" r="9"/><path d="M12 3v18M12 8h8M12 12h9M12 16h8"/>',
    maskAll: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9 9 3M3 15 15 3M3 21 21 3M9 21l12-12M15 21l6-6"/>',
    screen: '<rect x="3" y="4" width="18" height="13"/><path d="M8 21h8"/>',
};
Object.assign(ICONS, {
    clone: '<path d="M9 13c1-2-1-4-1-6a4 4 0 0 1 8 0c0 2-2 4-1 6h4v4H5v-4zM5 21h14"/>',
    smudge: '<path d="M9 21c-3-2-4-5-3-8l2-7a1.5 1.5 0 0 1 3 1l-1 5 7 1c2 0 2 2 1 4-1 3-3 4-5 4z"/>',
    gradient: '<rect x="3" y="5" width="18" height="14"/><path d="M7 5v14M10 5v14M14 5v14" stroke-width="1"/><path d="M5 5v14" stroke-width="4"/>',
});
const svg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
const TOOLS = [['move', 'Move and transform: drag corners to resize, outside a corner to rotate, Alt-drag to copy, right-click for flip and more', 'V'], ['brush', 'Brush', 'B'], ['eraser', 'Eraser: erases the selected layer, or the mask', 'E'], ['eyedropper', 'Eyedropper (hold Alt while painting)', 'I'],
    ['clone', 'Clone: Ctrl-click a source, then paint', 'C'], ['smudge', 'Smudge', 'S'], ['gradient', 'Gradient: drag from start to end', 'D'], ['bucket', 'Fill similar colours', 'G'], ['lasso', 'Lasso: fill a freehand area', 'L'], ['line', 'Line', 'N'], ['rect', 'Rectangle', 'R'], ['ellipse', 'Ellipse', 'O'], ['hand', 'Pan (hold Space, or middle-drag)', 'H']];
for (const [name, label, key] of TOOLS) {
    const b = document.createElement('button');
    b.dataset.tool = name; b.innerHTML = svg(name); b.title = `${label} (${key})`; b.setAttribute('aria-label', label);
    b.onclick = () => setTool(name);
    $('tools').append(b);
}
for (const [id, icon, label] of [['undo', 'undo', 'Undo'], ['redo', 'redo', 'Redo'], ['full', 'full', 'Full window'], ['clear', 'bin', 'Clear the canvas']]) { $(id).innerHTML = svg(icon); $(id).setAttribute('aria-label', label); }
const COLOUR_TOOLS = ['clone', 'smudge', 'gradient', 'eyedropper'];   // these make no sense on a mask
function setTool(name) { endGesture(); if (name === 'eyedropper') { if (PAINTING.includes(tool.name)) returnTo = tool.name; } else returnTo = null; tool.name = name; if (COLOUR_TOOLS.includes(name)) tool.target = 'paint'; options(); panel(); updateCursor(); redraw(); }
function setTarget(target) { endGesture(); tool.target = target; if (target === 'mask') tool.showMask = true; if (['move', 'hand'].includes(tool.name) || (target === 'mask' && COLOUR_TOOLS.includes(tool.name))) tool.name = 'brush'; tip = null; options(); panel(); redraw(); }

function options() {   // the settings of the current tool
    const box = $('options'), t = tool.name;
    box.replaceChildren();
    const slider = (label, key, min, max, unit = '') => {
        const l = document.createElement('label'), r = document.createElement('input'), o = document.createElement('output');
        l.className = 'opt'; l.append(label, r, o); r.type = 'range'; r.min = min; r.max = max; r.value = tool[key]; r.dataset.key = key; o.textContent = tool[key] + unit;
        r.oninput = () => { tool[key] = +r.value; o.textContent = r.value + unit; redraw(); };
        box.append(l);
    };
    if (['brush', 'eraser', 'clone', 'smudge', 'line'].includes(t)) slider('Size', 'size', 1, 400);
    if (tool.target === 'paint') {
        if (['brush', 'eraser', 'clone', 'smudge'].includes(t)) slider('Hardness', 'hardness', 0, 100, '%');
        if (t === 'smudge') slider('Strength', 'strength', 0, 100, '%');
        else if (!['move', 'hand', 'eyedropper'].includes(t)) slider('Opacity', 'opacity', 1, 100, '%');
    }
    if (t === 'gradient') {
        const l = document.createElement('label'), s = document.createElement('select');
        l.className = 'opt'; l.append('Shape', s);
        for (const [v, n] of [['linear-clear', 'Linear, fading out'], ['linear-two', 'Linear, two colours'], ['radial-clear', 'Radial, fading out'], ['radial-two', 'Radial, two colours']]) s.add(new Option(n, v, false, v === tool.gradient));
        s.onchange = () => { tool.gradient = s.value; };
        box.append(l);
    }
    if (t === 'bucket') slider('Tolerance', 'tolerance', 0, 160);
    if (t === 'eyedropper') {
        const l = document.createElement('label'), s = document.createElement('select');
        l.className = 'opt'; l.append('Sample', s);
        for (const n of [1, 3, 5, 11]) s.add(new Option(n === 1 ? '1 pixel' : `${n}×${n} average`, n, false, n === tool.sample));
        s.onchange = () => { tool.sample = +s.value; redraw(); };
        box.append(l);
        if (window.EyeDropper) {   // needs https or localhost
            const b = document.createElement('button');
            b.textContent = 'Pick from screen'; b.title = 'Pick a colour anywhere on the screen';
            b.onclick = async () => { try { setColor((await new window.EyeDropper().open()).sRGBHex.toLowerCase()); } catch { /* cancelled */ } };
            box.append(b);
        }
    }
    if (tool.target === 'mask' && doc) {
        const b = document.createElement('button');
        b.className = 'icon'; b.innerHTML = svg('maskAll'); b.title = 'Mask everything'; b.setAttribute('aria-label', 'Mask everything');
        b.onclick = maskAll;
        box.append(b);
    }
}
const BLENDS = [['source-over', 'Normal'], ['multiply', 'Multiply'], ['screen', 'Screen'], ['overlay', 'Overlay'], ['soft-light', 'Soft light'], ['color', 'Colour'], ['luminosity', 'Luminosity']];
function properties() {
    const box = $('props'), l = activeLayer();
    if (!l) { box.replaceChildren(); box.dataset.for = ''; return; }
    if (box.dataset.for !== String(l.id)) {
        box.dataset.for = l.id;
        box.innerHTML = (l.type === 'image' ? `
          <div class="nums"><label>X<input type="number" data-n="x"></label><label>Y<input type="number" data-n="y"></label>
          <label>W<input type="number" data-n="w" min="1"></label><label>H<input type="number" data-n="h" min="1"></label>
          <label title="Rotation in degrees">∠<input type="number" data-n="r" step="1"></label><label><input type="checkbox" id="lock" checked style="width:auto">Keep ratio</label></div>
` : '')
          + `<label class="field"><span>Opacity</span><input type="range" min="0" max="100" data-n="opacity"><output></output></label>
          <label class="field" style="grid-template-columns:auto 1fr"><span>Blend</span><select data-n="blend">${BLENDS.map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}</select></label>`;
        box.querySelectorAll('.nums [data-n]').forEach((i) => { scrub(i); i.onchange = () => {
            const v = parseFloat(i.value);
            if (!Number.isFinite(v)) return numbers();
            changeLayer((q, t) => applyNumber(q, i.dataset.n, v, Math.abs(q.canvas.width * t.sx), Math.abs(q.canvas.height * t.sy)));
        }; });
        const o = box.querySelector('[data-n=opacity]');
        o.oninput = () => { activeLayer().opacity = o.value / 100; o.nextElementSibling.textContent = o.value + '%'; maskCache = flatCache = null; redraw(); };
        o.onchange = record;
        box.querySelector('[data-n=blend]').onchange = (e) => { activeLayer().blend = e.target.value; record(); };
    }
    numbers();
}
/* drag a number's label sideways to change it */
function scrub(input) {
    const label = input.parentElement;
    label.classList.add('scrub');
    label.onpointerdown = (e) => {
        if (e.target === input) return;
        e.preventDefault(); label.setPointerCapture(e.pointerId);
        const x = e.clientX, value = +input.value, l = editable();
        if (!l) return;
        const start = { ...l.t }, w = Math.abs(l.canvas.width * start.sx), h = Math.abs(l.canvas.height * start.sy);
        label.onpointermove = (m) => { Object.assign(l.t, start); applyNumber(l, input.dataset.n, value + (m.clientX - x) * (m.shiftKey ? 10 : 1), w, h); maskCache = flatCache = null; numbers(); redraw(); };
        label.onpointerup = label.onpointercancel = () => { const moved = label.onpointermove && (l.t.x !== start.x || l.t.y !== start.y || l.t.r !== start.r || l.t.sx !== start.sx || l.t.sy !== start.sy); label.onpointermove = label.onpointerup = label.onpointercancel = null; if (moved) record(); };
    };
    label.onclick = (e) => { if (e.target !== input) e.preventDefault(); };
}
function applyNumber(l, n, v, w, h) {
    const t = l.t;
    if (n === 'r') t.r = Math.atan2(Math.sin(v * Math.PI / 180), Math.cos(v * Math.PI / 180));
    else if (n === 'x') t.x = v + w / 2; else if (n === 'y') t.y = v + h / 2;
    else {
        const k = Math.max(1, v) / (n === 'w' ? w : h), both = $('lock').checked, left = t.x - w / 2, top = t.y - h / 2;
        if (both || n === 'w') t.sx *= k;
        if (both || n === 'h') t.sy *= k;
        t.x = left + Math.abs(l.canvas.width * t.sx) / 2; t.y = top + Math.abs(l.canvas.height * t.sy) / 2;
    }
}
function numbers() {   // x and y are the unrotated box's top left corner
    const l = activeLayer(), box = $('props');
    if (!l) return;
    const set = (n, v) => { const i = box.querySelector(`[data-n=${n}]`); if (i && i !== document.activeElement) i.value = v; };
    if (l.type === 'image') {
        const w = Math.abs(l.canvas.width * l.t.sx), h = Math.abs(l.canvas.height * l.t.sy);
        set('x', Math.round(l.t.x - w / 2)); set('y', Math.round(l.t.y - h / 2)); set('w', Math.round(w)); set('h', Math.round(h)); set('r', Math.round(l.t.r * 1800 / Math.PI) / 10);
    }
    const o = box.querySelector('[data-n=opacity]');
    o.value = Math.round(l.opacity * 100); o.nextElementSibling.textContent = o.value + '%'; set('blend', l.blend);
}

let draggedLayer = null;
const thumbs = new WeakMap();
function thumb(source) {
    let c = thumbs.get(source);
    if (!c) {
        const k = 68 / Math.max(source.width, source.height);
        c = makeCanvas(68, 68);
        const x = ctxOf(c), w = source.width * k, h = source.height * k;
        x.drawImage(source, (68 - w) / 2, (68 - h) / 2, w, h);
        thumbs.set(source, c);
    }
    return makeCanvas(68, 68, c);
}
function iconButton(icon, label, on, action, extra = '') {
    const b = document.createElement('button');
    b.innerHTML = svg(icon); b.title = label; b.setAttribute('aria-label', label); b.className = (on ? '' : 'off ') + extra;
    b.onclick = (e) => { e.stopPropagation(); action(); };
    return b;
}
function layerRows() {
    const box = $('layers');
    if (draggedLayer) return;
    box.replaceChildren();
    if (!doc) return;
    const row = (cls, eye, picture, name) => {
        const d = document.createElement('div'), n = document.createElement('span');
        d.className = 'layer ' + cls; n.className = 'name'; n.textContent = name;
        d.append(eye || document.createElement('span'), thumb(picture), n);
        box.append(d);
        return d;
    };
    const m = row('fixed' + (tool.target === 'mask' ? ' active' : ''), iconButton('eye', 'Show the mask', tool.showMask, () => { tool.showMask = !tool.showMask; panel(); redraw(); }), fullMask(), 'Mask');
    m.onclick = () => setTarget('mask'); m.oncontextmenu = (e) => { e.preventDefault(); maskMenu(e); }; m.title = 'Click to paint the mask, right-click for more';
    for (const l of [...doc.layers].reverse()) {
        const d = row(l.id === doc.active && tool.target !== 'mask' ? 'active' : '', iconButton('eye', 'Show this layer', l.visible, () => { l.visible = !l.visible; record(); }), l.canvas, l.name);
        d.dataset.id = l.id; d.draggable = true; d.title = 'Drag to reorder, right-click for more';
        d.oncontextmenu = (e) => { e.preventDefault(); doc.active = l.id; panel(); redraw(); layerMenu(e, l); };
        d.append(iconButton('mask', l.masks ? 'Regenerated: this layer is part of the mask' : 'Kept as it is: this layer is not masked', l.masks, () => { l.masks = !l.masks; record(); }, l.masks ? 'masking' : ''),
            iconButton('bin', l.type === 'paint' ? 'Clear the paint layer' : 'Delete layer', true, () => removeLayer(l)));
        d.onclick = () => { endGesture(); doc.active = l.id; if (tool.target === 'mask') setTarget('paint'); setTool(l.type === 'image' ? (tool.name === 'eraser' ? 'eraser' : 'move') : (tool.name === 'move' ? 'brush' : tool.name)); };
        d.querySelector('.name').ondblclick = (e) => {
            const i = document.createElement('input');
            i.type = 'text'; i.className = 'name'; i.value = l.name; e.target.replaceWith(i); i.select(); d.draggable = false;
            i.onclick = (q) => q.stopPropagation();
            i.onblur = () => { const v = i.value.trim(); if (v && v !== l.name) { l.name = v; past[at] = copyDoc(doc); } layerRows(); };
            i.onkeydown = (q) => { q.stopPropagation(); if (q.key === 'Enter') i.blur(); if (q.key === 'Escape') { i.value = ''; i.blur(); } };
        };
        d.ondragstart = (e) => { draggedLayer = l; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', l.name); };
        const above = (e) => { const r = d.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; };
        d.ondragover = (e) => { if (draggedLayer) { e.preventDefault(); d.classList.toggle('over', above(e)); d.classList.toggle('under', !above(e)); } };
        d.ondragleave = () => d.classList.remove('over', 'under');
        d.ondrop = (e) => {
            if (!draggedLayer) return;
            e.preventDefault(); e.stopPropagation();
            const moved = draggedLayer, from = doc.layers.indexOf(moved);
            draggedLayer = null;
            let to = doc.layers.indexOf(l) + (above(e) ? 1 : 0);
            if (from < to) to--;
            moveLayer(moved, to); layerRows();
        };
        d.ondragend = () => { draggedLayer = null; layerRows(); };
    }
    row('fixed', null, doc.bg, 'Background');
}
/* saturation / brightness field and hue strip */
let hsv = [330, 0.73, 0.91];
function toHsv(hex) {
    const [r, g, b] = rgb(hex).map((v) => v / 255), max = Math.max(r, g, b), d = max - Math.min(r, g, b);
    const h = !d ? hsv[0] : max === r ? ((g - b) / d + 6) % 6 * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
    return [h, max ? d / max : hsv[1], max];   // greys keep the hue, black also the saturation
}
const fromHsv = ([h, s, v]) => hexOf([5, 3, 1].map((n) => { const k = (n + h / 60) % 6; return 255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))); }));
function colours() {
    if (fromHsv(hsv) !== tool.color) hsv = toHsv(tool.color);
    $('field').style.backgroundColor = `hsl(${hsv[0]} 100% 50%)`;
    $('fieldDot').style.left = hsv[1] * 100 + '%'; $('fieldDot').style.top = (1 - hsv[2]) * 100 + '%'; $('fieldDot').style.background = tool.color;
    $('hueDot').style.left = hsv[0] / 3.6 + '%';
    $('now').style.background = tool.color; $('prev').style.background = tool.previous;
    if (document.activeElement !== $('hex')) $('hex').value = tool.color;
    if ($('recent').dataset.shown !== recent.join()) {
        $('recent').dataset.shown = recent.join();
        $('recent').replaceChildren(...recent.map((c) => { const b = document.createElement('button'); b.style.background = c; b.title = c; b.setAttribute('aria-label', c); b.onclick = () => setColor(c); return b; }));
    }
}
function dragColour(el, use) {
    el.onpointerdown = (e) => {
        e.preventDefault(); el.setPointerCapture(e.pointerId);
        const before = tool.color, r = el.getBoundingClientRect();
        const move = (m) => { use(clamp((m.clientX - r.left) / r.width, 0, 1), clamp((m.clientY - r.top) / r.height, 0, 1)); tool.color = fromHsv(hsv); colours(); redraw(); };
        move(e); el.onpointermove = move;
        el.onpointerup = el.onpointercancel = () => { el.onpointermove = el.onpointerup = el.onpointercancel = null; if (tool.color !== before) tool.previous = before; colours(); };
    };
}
function panel() {
    document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool.name));
    document.querySelectorAll('[data-target]').forEach((b) => { b.classList.toggle('on', b.dataset.target === tool.target); b.setAttribute('aria-checked', b.dataset.target === tool.target); });
    $('undo').disabled = doc ? at <= 0 : at < 0; $('redo').disabled = !doc || at >= past.length - 1;
    for (const id of ['fit', 'grow', 'saveProject', 'savePng', 'clear']) $(id).disabled = !doc;
    colours();
    if (doc) { $('grow').value = doc.grow; $('growOut').textContent = doc.grow; }
    properties(); layerRows(); info();
}
function info() { $('info').textContent = doc ? `${doc.w} × ${doc.h}` + (pointer ? `   ${Math.floor(pointer.x)}, ${Math.floor(pointer.y)}` : '') : ''; }
function sync(text, error = false) { $('sync').textContent = text; $('sync').classList.toggle('error', error); }
const fail = (text) => sync(text, true);

/* ---------- to and from WanGP ---------- */
const toPng = (c) => new Promise((resolve, reject) => c.toBlob((b) => b ? resolve(b) : reject(new Error('The canvas is too large to export.')), 'image/png'));
let timer = 0, sending = null, sentAssets = new Set();
const CLEAR = 'clear';   // the commit token that empties the form
const isDirty = () => sentRevision !== revision || !!gesture || !!sending;
function scheduleCommit() {
    if (!host) return;
    clearTimeout(timer);
    sync('Updating…');
    timer = setTimeout(() => flush().catch((error) => fail(error.message)), COMMIT_DELAY);
}
async function send() {
    endGesture(); clearTimeout(timer); timer = 0;
    while (sentRevision !== revision) {
        if (!doc) { const now = revision; await host.commit(CLEAR); sentRevision = now; continue; }   // cleared: so is the form
        const now = revision, d = copyDoc(doc), used = new Map();
        const [image, mask] = await Promise.all([toPng(flatten()), toPng(maskPicture())]);
        const project = describe(d, (c) => { const a = assetOf(c); used.set(a.id, a); return a.id; });
        project.assets = [...used.keys()];
        const post = async (wanted) => {
            const form = new FormData();
            form.append('image', image, 'image.png'); form.append('mask', mask, 'mask.png'); form.append('project', JSON.stringify(project));
            for (const id of wanted) form.append('assets', await used.get(id).png, id);
            return fetch('commit', { method: 'POST', body: form, headers: { 'X-Canvas-Pro': '1' } });
        };
        let reply = await post(project.assets.filter((id) => !sentAssets.has(id)));   // only layers that changed
        if (reply.status === 409) reply = await post((await reply.json()).missing);
        if (reply.ok) sentAssets = new Set(project.assets);
        if (!reply.ok) throw new Error(`The canvas could not be sent (error ${reply.status}).`);
        await host.commit((await reply.json()).token);
        sentRevision = now;
    }
    sync(doc ? 'Ready to generate' : '');
}
/* one transfer at a time; a caller during one waits for it and for whatever changed meanwhile */
function flush() {
    if (!sending) sending = send().finally(() => { sending = null; });
    return sending;
}
/* Layer pixels never change once drawn (edits make a new canvas), so each is encoded and uploaded once. */
const assets = new WeakMap();
function assetOf(c) {
    if (!assets.has(c)) assets.set(c, { id: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''), png: toPng(c) });
    return assets.get(c);
}
let receiving = Promise.resolve();
let carried = null;        // the canvas of the model used before, offered when this one has none
const editing = () => !!(timer || sending || gesture);
async function apply(message) {
    if (message.type === 'empty') {   // the form lost its picture: give it ours again before the next generation
        if (doc && message.switched) { endGesture(); clearTimeout(timer); timer = 0; carried = copyDoc(doc); doc = null; past = []; at = -1; sentRevision = revision; sync(''); panel(); redraw(); }
        else if (doc) { revision++; maskCache = flatCache = null; }
        return;
    }
    // what is being drawn or opened right now is newer than a picture the form held before it
    const outdated = () => message.type !== 'mask' && !message.switched && editing();
    if (outdated()) return;
    const get = async (id) => { const r = await fetch('blob/' + id); if (!r.ok) throw new Error('A picture from WanGP expired before it was loaded.'); return bitmapFrom(await r.blob()); };
    const mask = message.mask ? await get(message.mask) : null, image = message.image ? await get(message.image) : null;
    const project = message.project ? await loadProject(message.project) : null;
    if (outdated()) return;
    endGesture();
    if (message.switched) { if (doc) carried = copyDoc(doc); past = []; at = -1; }
    if (project) { doc = project; fit(); record(); if (!message.resend) settled(); return; }
    if (image) { doc = newDoc(image); fit(); }
    if (!doc) return;
    doc.mask = makeCanvas(doc.w, doc.h); doc.cut = makeCanvas(doc.w, doc.h);
    if (mask) {
        const x = ctxOf(doc.mask);
        const received = ctxOf(makeCanvas(doc.w, doc.h));
        received.imageSmoothingEnabled = false; received.drawImage(mask, 0, 0, doc.w, doc.h);
        const d = received.getImageData(0, 0, doc.w, doc.h), p = new Uint32Array(d.data.buffer);
        // what the layers mask by themselves stays theirs, so that it still follows them when they move
        maskCache = null;
        const own = new Uint32Array(ctxOf(fullMask()).getImageData(0, 0, doc.w, doc.h).data.buffer);
        for (let i = 0; i < p.length; i++) p[i] = (p[i] & 255) > 127 && (own[i] >>> 24) <= 127 ? 0xffffffff : 0;
        x.putImageData(d, 0, 0);
    }
    record();
    if (image && !message.resend) settled();
}
function settled() { clearTimeout(timer); timer = 0; sentRevision = revision; sync('Ready to generate'); }   // the form already has exactly this
async function loadProject(key) {
    const read = async (path) => { const r = await fetch('project/' + key + path); if (!r.ok) throw new Error('The layers of this picture are no longer on the server.'); return r; };
    return restore(await (await read('')).json(), async (id) => bitmapFrom(await (await read('/' + id)).blob()));
}
const api = {
    receive: (message) => { receiving = receiving.then(() => apply(message)).catch((error) => fail(error.message)); return receiving; },
    flush, isDirty, fail, shown: () => { requestAnimationFrame(() => { fit(); panel(); }); },
    full: (on) => { $('grip').hidden = on; },
};

/* ---------- projects ---------- */
function download(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000); }
function describe(d, data) {
    return { format: 'canvas-pro', version: 1, w: d.w, h: d.h, grow: d.grow, bg: data(d.bg), mask: data(d.mask), cut: data(d.cut),
        layers: d.layers.map((l) => ({ type: l.type, name: l.name, visible: l.visible, opacity: l.opacity, blend: l.blend, masks: l.masks, t: l.t, canvas: data(l.canvas), src: l.src && l.src !== l.canvas ? data(l.src) : undefined })) };
}
function saveProject() {
    download(new Blob([JSON.stringify(describe(doc, (c) => c.toDataURL('image/png')))], { type: 'application/json' }), 'canvas.canvaspro');
}
async function openProject(file) {
    let p;
    try { p = JSON.parse(await file.text()); } catch { throw new Error('That is not a Canvas Pro project.'); }
    const get = async (url) => { if (!/^data:image\/png;base64,/.test(url)) throw new Error('The project file is damaged.'); const i = await loadImage(url); return makeCanvas(i.naturalWidth, i.naturalHeight, i); };
    const d = await restore(p, get);
    endGesture(); doc = d; fit(); record();
}
async function restore(p, get) {
    if (p.format !== 'canvas-pro' || !Array.isArray(p.layers)) throw new Error('That is not a Canvas Pro project.');
    const d = newDoc(await get(p.bg));
    const layers = await Promise.all(p.layers.map(async (l) => {
        const canvas = await get(l.canvas), image = l.type === 'image', t = image && Object.fromEntries(['x', 'y', 'sx', 'sy', 'r'].map((k) => [k, Number(l.t[k])]));
        if (image && !Object.values(t).every(Number.isFinite)) throw new Error('The project file is damaged.');
        return { id: nextId++, type: image ? 'image' : 'paint', name: String(l.name), visible: !!l.visible, opacity: clamp(+l.opacity || 0, 0, 1), blend: BLENDS.some(([b]) => b === l.blend) ? l.blend : 'source-over', masks: !!l.masks, canvas, ...(image && { t, src: l.src ? await get(l.src) : canvas }) };
    }));
    if (layers.filter((l) => l.type === 'paint').length !== 1) throw new Error('The project file is damaged.');
    d.mask = await get(p.mask); d.cut = await get(p.cut); d.grow = clamp(+p.grow || 0, 0, 128); d.layers = layers; d.active = layers[layers.length - 1].id;
    return d;
}

/* ---------- wiring ---------- */
$('carry').onclick = () => { doc = copyDoc(carried); fit(); record(); };
$('openBg').onclick = () => $('bgFile').click();
$('addPng').onclick = () => $('pngFile').click();
pickedFiles($('bgFile'), ([f]) => openBackground(f).catch((error) => fail(error.message)));
pickedFiles($('pngFile'), (files) => addAll(files));
pickedFiles($('projectFile'), ([f]) => openProject(f).catch((error) => fail(error.message)));
$('undo').onclick = () => step(-1); $('redo').onclick = () => step(1); $('fit').onclick = fit;
$('full').onclick = () => { if (host) host.toggleFull(); };
$('clear').onclick = clearCanvas;
let resizing = false;
/* The grip under the status bar makes the canvas taller on WanGP's page. Screen coordinates: the frame moves under the pointer. */
if (host) {
    const grip = $('grip');
    grip.hidden = false;
    grip.onpointerdown = (e) => {
        e.preventDefault(); grip.setPointerCapture(e.pointerId); grip.classList.add('on');
        const y = e.screenY, start = host.height();
        resizing = true;   // the picture grows with the canvas
        grip.onpointermove = (m) => host.setHeight(start + m.screenY - y);
        grip.onpointerup = grip.onpointercancel = () => { grip.onpointermove = grip.onpointerup = grip.onpointercancel = null; grip.classList.remove('on'); resizing = false; };
    };
    grip.ondblclick = () => { resizing = true; host.setHeight(null); setTimeout(() => { resizing = false; }, 200); };
}
document.querySelectorAll('[data-target]').forEach((b) => { b.onclick = () => setTarget(b.dataset.target); });
dragColour($('field'), (x, y) => { hsv = [hsv[0], x, 1 - y]; });
dragColour($('hue'), (x) => { hsv = [Math.min(359.9, x * 360), hsv[1], hsv[2]]; });
$('hex').onchange = (e) => { let v = e.target.value.trim().toLowerCase().replace(/^#?/, '#'); if (/^#[0-9a-f]{3}$/.test(v)) v = '#' + [...v.slice(1)].map((c) => c + c).join(''); e.target.blur(); if (/^#[0-9a-f]{6}$/.test(v)) setColor(v); else panel(); };
const swap = () => { [tool.color, tool.previous] = [tool.previous, tool.color]; panel(); };
$('prev').onclick = swap;
$('grow').oninput = (e) => { doc.grow = +e.target.value; $('growOut').textContent = doc.grow; maskCache = null; redraw(); };
$('grow').onchange = () => record();
const closeMenu = () => { $('menu').hidden = $('context').hidden = true; };
$('more').onclick = (e) => { e.stopPropagation(); const r = $('more').getBoundingClientRect(), m = $('menu'); m.style.left = r.left + 'px'; m.style.top = r.bottom + 4 + 'px'; m.hidden = !m.hidden; };
addEventListener('click', (e) => { if (!e.target.closest('#menu, #context')) closeMenu(); });
$('blank').onclick = () => { closeMenu(); const size = (id) => clamp(Math.round(+$(id).value) || 1024, 64, 8192); endGesture(); doc = newDoc(edited(makeCanvas(size('newW'), size('newH')), (x, c) => { x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); })); fit(); record(); };
$('saveProject').onclick = () => { closeMenu(); saveProject(); };
$('openProject').onclick = () => { closeMenu(); $('projectFile').click(); };
$('savePng').onclick = () => { closeMenu(); toPng(flatten()).then((b) => download(b, 'canvas.png'), (error) => fail(error.message)); };

addEventListener('keydown', (e) => {
    if (e.key === 'Alt') { altHeld = true; e.preventDefault(); updateCursor(); redraw(); return; }
    if (e.target.matches('input:not([type=range]):not([type=checkbox]),select')) return;
    const key = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
    const run = (f) => { e.preventDefault(); f(); };
    if (ctrl) {
        if (key === 'z') run(() => step(e.shiftKey ? 1 : -1)); else if (key === 'y') run(() => step(1)); else if (key === 'j' && doc) run(duplicate);
        return;
    }
    if (key === ' ' && e.target === document.body) return run(() => { spaceHeld = true; updateCursor(); redraw(); });
    if (key === 'escape') {
        if (gesture && gesture.pick) { tool.color = gesture.before; endGesture(); redraw(); return; }
        closeMenu(); if (frameElement?.classList.contains('cp-full')) host.toggleFull(); return; }
    if (key === 'f') return run(() => $('full').click());
    if (key === 'x') return run(swap);
    if (key === '0') return run(fit);
    if (key === 'm') return run(() => setTarget(tool.target === 'mask' ? 'paint' : 'mask'));
    if (key === '[' || key === ']') return run(() => { tool.size = clamp(Math.round(tool.size * (key === ']' ? 1.15 : 1 / 1.15)) + (key === ']' ? 1 : -1), 1, 400); options(); redraw(); });
    if ((key === 'delete' || key === 'backspace') && doc) return run(() => removeLayer(activeLayer()));
    if (key.startsWith('arrow') && tool.name === 'move' && editable() && !e.target.matches('input')) return run(() => { const d = e.shiftKey ? 10 : 1; changeLayer((l, t) => { t.x += { arrowleft: -d, arrowright: d }[key] || 0; t.y += { arrowup: -d, arrowdown: d }[key] || 0; }); });
    const found = TOOLS.find(([, , k]) => k.toLowerCase() === key);
    if (found) run(() => setTool(found[0]));
});
addEventListener('keyup', (e) => { if (e.key === 'Alt') altHeld = false; if (e.key === ' ') spaceHeld = false; updateCursor(); redraw(); });
addEventListener('blur', () => { altHeld = spaceHeld = false; });
let lastWidth = 0;
new ResizeObserver(() => { const w = screen.clientWidth; if (w && (resizing || !lastWidth || Math.abs(w - lastWidth) > 40)) fit(); lastWidth = w; redraw(); }).observe($('view'));

options(); panel(); redraw();
window.CanvasProEditor = { ...api, get doc() { return doc; }, get view() { return view; }, get tool() { return tool; }, flatten, maskPicture, addImage, openBackground };
if (host) host.ready(api);
})();
