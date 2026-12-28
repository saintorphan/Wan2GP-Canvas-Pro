# Wan2GP - Canvas Pro

A layered canvas inside [WanGP](https://github.com/deepbeepmeep/Wan2GP)'s own **Image Inpainting** page. Paint, drop in transparent PNGs, move and scale them, then press Generate: whatever you added is denoised into place, and the rest of your picture is kept.

![The canvas](docs/canvas.png)

There is no extra tab. The canvas appears wherever WanGP would show its mask editor, for every image model that has an Image Inpainting page.

![Left: the canvas, with a flat balloon PNG and a few brush strokes. Right: the result.](docs/before-after.png)

*Krea 2 Turbo, 8 steps, the plugin's default denoising strength. Left: a flat PNG and a few brush strokes. Right: the result.*

## Install

In WanGP's **Plugins** tab, paste this repository's URL, install, tick **Canvas Pro**, and restart. It needs WanGP 22 or later.

If you already use **Masked Inpaint**, it is built in here. Canvas Pro notices it, takes over its settings and shows one set of controls. You can then disable the old plugin.

## Use

1. Pick an image model and open **Image Inpainting**.
2. Drop a picture on the canvas, or send one there from the gallery.
3. Add PNGs (drop, paste or **Add image**) and paint. The red outline shows what will be regenerated; it follows your layers by itself.
4. Describe the result in the prompt and press **Generate**.

**Denoising Strength** decides how far the model may move away from what you drew. Lower keeps your shapes and colours; higher reinvents them. The first time you open a model's inpainting page the plugin selects *Masked Denoising* at 0.35 (0.65 for Flux 2 Klein); after that, your own choice stays. Models differ: Krea 2 Turbo already changes colours at 0.4, while Flux 2 Klein barely blends below 0.5. If your art comes back looking pasted on, raise it.

### Layers

- One paint layer, plus as many image layers as you like. A picture never loads larger than the canvas.
- Moving, scaling, flipping and rotating always start from the original pixels, so nothing degrades.
- The red half-circle on a layer decides whether it is regenerated. Switch it off to keep a layer exactly as placed.
- Opacity, blend modes, reordering by dragging, undo and redo.
- **File** saves the canvas with its layers as a project, or exports a PNG.
- The bin at the top right clears the canvas. Whatever you open, drop or add next becomes the new background. `Ctrl+Z` brings the old canvas back.
- With **Mask** selected, the button beside the brush size masks the whole picture. Right-click the Mask row to invert or clear it.

![Right-click menu of a layer](docs/layer-menu.png)

### Mouse

| | |
|---|---|
| Drag a corner / edge | Scale / stretch. Drag through the other side to flip |
| Drag outside a corner | Rotate |
| Alt-drag a layer | Drag a copy |
| Hold Ctrl while dragging | No snapping |
| Right-click a layer | Flip, rotate, fit, order, duplicate, delete |
| Right-drag with a brush | Size (sideways) and hardness (up and down) |
| Hold Alt with a brush | Eyedropper |
| Ctrl-click with the clone stamp | Set the source |
| Wheel / hold Space and drag | Zoom / pan |
| Drag the bar at the very bottom | Make the canvas taller or shorter (double-click: standard height) |

Keys: `M` paint or mask, `X` swap colours, `[` `]` brush size, `0` fit, `F` full window, `Ctrl+Z` / `Ctrl+Shift+Z`, `Ctrl+J` duplicate, `Del`, arrows to nudge. Each tool's letter is in its tooltip.

![Eyedropper](docs/eyedropper.png)

The eyedropper reads the exact picture pixel in the centre box. The ring compares the new colour (top) with the current one (bottom).

### Keep the unmasked area

With this ticked, only the masked region of the result is used and everything else comes from your canvas, PNG layers included. **Feather** fades the result into your picture over that many pixels just outside the mask; inside the mask the result is used as it is. If a hand or other part crossing the mask edge still looks cut, raise **Grow** so the model redraws all of it. Save as PNG in WanGP's settings if you need the kept area to be identical pixel for pixel; JPG compression changes it slightly.

### Each model keeps its own canvas

Like the rest of WanGP's form, the canvas belongs to the selected model: switch models and the picture, layers, mask, tickbox and feather of that model come back. A model without a picture offers to continue with the previous model's canvas. As with WanGP's own form, pictures last until the server stops, so save a project to keep one. The tickbox and feather are remembered for good, and a queued job keeps the values it was queued with.

## Models

Works on the models WanGP can inpaint with: Flux, Flux 2, Kontext, Krea 2, Qwen Image, Qwen Image Edit, Fibo 2, Z-Image Control 2 and finetunes of them. Those that only offered LanPaint also get **Masked Denoising**.

Image models without inpainting in WanGP (such as Chroma, plain Z-Image, HiDream and Ideogram) have no inpainting page, so there is no canvas for them.

## Tests

```
pip install pytest playwright httpx
python -m pytest --rootdir=tests tests
```

## License

See [LICENSE](LICENSE).
