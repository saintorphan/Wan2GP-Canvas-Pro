"""
Wan2GP - Canvas Pro
===================
Replaces the mask editor of WanGP's own image inpainting page with a layered canvas. There is no
extra tab: the canvas appears wherever WanGP would show its mask editor.

WanGP's editor stays in the page, out of sight, as the carrier of the image and mask. The canvas
writes its flattened picture and mask into it, and loads whatever WanGP puts there (an image sent
from the gallery, a Magic Mask, restored settings).

Author: saintorphan
"""
import json
import os
import time

import gradio as gr

from shared.utils.plugins import WAN2GPPlugin

from . import inpaint
from .store import EMPTY, WEB_DIR, WEB_PATH, CanvasBridge, create_web_app

PLUGIN_NAME = "Wan2GP - Canvas Pro"
_LOG = "[CanvasPro]"
_HIST_MAX = 20


def _push_hist(value, hist):
    if inpaint.SETTINGS["enabled"]:  # the canvas keeps its own history
        return hist
    stack = (hist["stack"][: hist["ptr"] + 1] + [value])[-_HIST_MAX:]
    return {"stack": stack, "ptr": len(stack) - 1}


def _step_hist(hist, step):
    ptr = hist["ptr"] + step
    if not 0 <= ptr < len(hist["stack"]):
        return hist, gr.update()
    return {"stack": hist["stack"], "ptr": ptr}, hist["stack"][ptr]


class CanvasPro(WAN2GPPlugin):
    def __init__(self):
        super().__init__()
        self.name = PLUGIN_NAME
        self.version = "1.0.3"
        self.description = "A layered paint / PNG / mask canvas inside WanGP's image inpainting page."
        self.type = ["extension"]
        self.bridge = CanvasBridge()
        self._engine_ready = False
        self.replaced, self.stands_down = None, False   # an older plugin this one includes

    def setup_ui(self):
        mod = inpaint.get_wgp_module()
        if mod is None:
            print(f"{_LOG} could not locate the running wgp module: Masked Denoising NOT added")
        else:
            try:
                changed = inpaint.install_masked_denoising(mod)
                inpaint.install_inpainting_defaults(mod)
                if changed:
                    print(f"{_LOG} Masked Denoising added to: {', '.join(changed)}")
            except Exception as e:
                print(f"{_LOG} FAILED to add Masked Denoising: {e}")
        for name in ("image_mask_guide", "generate_btn", "add_to_queue_btn", "state", "model_choice_target"):
            self.request_component(name)
        self.register_web_app(WEB_PATH, lambda: create_web_app(self.bridge))
        with open(os.path.join(WEB_DIR, "host.js"), encoding="utf-8") as f:
            self.add_custom_js(f.read())
        self.insert_after("image_mask_guide", self._build_section)

    # ---- form <-> canvas -------------------------------------------------------------------
    @staticmethod
    def _model(state):
        return inpaint.get_wgp_module().get_state_model_type(state)

    @staticmethod
    def _controls(model):
        chosen = inpaint.model_settings(model)
        return gr.update(value=bool(chosen["composite"])), gr.update(value=float(chosen["feather"]))

    def _commit(self, token, state, current, request: gr.Request):
        value = self.bridge.commit(request.session_hash, token, self._model(state), current)
        if value is None:
            return gr.update(), "!" + str(token)
        return (None if value is EMPTY else value), token   # None empties the form

    def _message(self, value, state, force, request):
        message = self.bridge.host_changed(request.session_hash, value, force=force, model=self._model(state))
        return gr.update() if message is None else json.dumps({**message, "n": time.time_ns()})

    def _host_changed(self, value, state, request: gr.Request):
        return self._message(value, state, False, request)

    def _pull(self, value, state, request: gr.Request):
        return self._message(value, state, True, request), *self._controls(self._model(state))

    def _build_section(self):
        settings, editor, state = inpaint.SETTINGS, self.image_mask_guide, self.state
        enabled = bool(settings["enabled"])
        with gr.Column(elem_id="canvas-pro") as section:
            gr.HTML(f'<div id="canvas-pro-mount" data-enabled="{int(enabled)}"></div>', padding=False)
            if self.replaced:
                gr.Markdown(f"**{self.replaced}** is now part of Canvas Pro, which has taken over from it. You can disable it in the Plugins tab.")
            with gr.Row():
                use_canvas = gr.Checkbox(label="Canvas Pro", value=enabled, scale=1, min_width=120, info="Off: WanGP's own mask editor.")
                composite = gr.Checkbox(label="Keep the unmasked area (Auto-Composite)", value=bool(settings["composite"]), scale=3, visible=not self.stands_down,
                                        info="Only the masked region of the result is used; the rest of your picture is kept.")
                feather = gr.Slider(0, 32, value=float(settings["feather"]), step=0.5, label="Feather (px)", scale=2, visible=not self.stands_down,
                                    info="Fades the result into your picture just outside the mask. 0 = hard edge.")
            history = gr.State({"stack": [], "ptr": -1})
            with gr.Row(visible=not enabled and not self.stands_down) as classic_row:
                undo_btn = gr.Button("↶ Undo mask", size="sm", min_width=1)
                redo_btn = gr.Button("↷ Redo mask", size="sm", min_width=1)
            with gr.Row(elem_id="canvas-pro-wires"):
                token = gr.Textbox(visible=False)
                ack = gr.Textbox(visible=False)
                inbox = gr.Textbox(visible=False)
                commit_btn = gr.Button("commit", elem_id="canvas-pro-commit")
                pull_btn = gr.Button("pull", elem_id="canvas-pro-pull")
                check_btn = gr.Button("check", elem_id="canvas-pro-check")

            quiet = {"show_progress": "hidden", "show_api": False}
            commit_btn.click(self._commit, [token, state, editor], [editor, ack], js="(token, ...rest) => [window.CanvasProHost.token, ...rest]",
                             trigger_mode="multiple", concurrency_limit=None, **quiet
                             ).then(None, [ack], None, js="(v) => { window.CanvasProHost.ack(v); }", **quiet)
            receive = {"fn": None, "inputs": [inbox], "outputs": None, "js": "(v) => { window.CanvasProHost.receive(v); }", **quiet}
            pull_btn.click(self._pull, [editor, state], [inbox, composite, feather], concurrency_limit=None, **quiet).then(**receive)
            check_btn.click(self._host_changed, [editor, state], [inbox], concurrency_limit=None, **quiet).then(**receive)
            self.model_choice_target.change(lambda target: self._controls(str(target or "").split("|", 1)[0]), [self.model_choice_target], [composite, feather], **quiet)
            editor.change(self._host_changed, [editor, state], [inbox], trigger_mode="always_last", concurrency_limit=None, **quiet).then(**receive)

            def set_enabled(value):
                inpaint.set_setting("enabled", bool(value))
                return gr.update(visible=not value and not self.stands_down)

            use_canvas.change(set_enabled, [use_canvas], [classic_row], **quiet
                              ).then(None, [use_canvas], None, js="(v) => { window.CanvasProHost.setEnabled(v); }", **quiet)
            composite.input(lambda v, s: inpaint.set_model_setting(self._model(s), "composite", bool(v)), [composite, state], None, **quiet)
            feather.input(lambda v, s: inpaint.set_model_setting(self._model(s), "feather", float(v)), [feather, state], None, trigger_mode="always_last", **quiet)
            editor.change(_push_hist, [editor, history], [history], **quiet)
            undo_btn.click(lambda h: _step_hist(h, -1), [history], [history, editor], **quiet)
            redo_btn.click(lambda h: _step_hist(h, 1), [history], [history, editor], **quiet)
        return section

    def post_ui_setup(self, components):
        # Generate and Add to Queue wait for the canvas's latest strokes (see host.js)
        for name in ("generate_btn", "add_to_queue_btn"):
            button = components.get(name)
            if button is not None and "canvas-pro-flush" not in (button.elem_classes or []):
                button.elem_classes = list(button.elem_classes or []) + ["canvas-pro-flush"]
        mod = inpaint.get_wgp_module()
        if mod is None:
            print(f"{_LOG} could not locate the running wgp module: auto-composite NOT installed")
        elif not self._engine_ready:   # WanGP sets up its form more than once
            self._engine_ready = True
            self.replaced, self.stands_down = inpaint.take_over_older_plugin(mod)
            if self.replaced:
                print(f"{_LOG} {self.replaced} is built in: " + ("it started first and keeps the auto-composite for this run." if self.stands_down else "took over from it.")
                      + " You can disable it in the Plugins tab.")
            if not self.stands_down:
                inpaint.install_auto_composite(mod)
                print(f"{_LOG} auto-composite installed")
        return {}
