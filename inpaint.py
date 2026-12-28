"""Masked Denoising for every inpainting image model, and the feathered auto-composite.

1. Some model families only offer LanPaint as their Inpainting Method. Masked Denoising is added
   to their loaded definitions as the first choice, with the Denoising Strength slider. No WanGP
   file is patched.
2. After an inpaint, the result is pasted back over the canvas inside the mask with a feathered
   edge, so everything outside the mask keeps its exact pixels.
"""
import functools
import json
import os
import sys

import numpy as np
from PIL import Image, ImageFilter

_LOG = "[CanvasPro]"
_DIR = os.path.dirname(os.path.abspath(__file__))
_SETTINGS_FILE = os.path.join(_DIR, "settings.json")
_DEFAULTS = {"enabled": True, "composite": True, "feather": 12.0, "masked_denoising_default": True, "prepared": [], "models": {}}
_PER_MODEL = ("composite", "feather")
# Keeps the shapes and colours on the canvas and still blends them in. Krea 2 Turbo recolours them from 0.4 and drops
# them at 0.6; Flux 2 Klein hardly touches them below 0.5 and redesigns them at 0.8.
_START_STRENGTH = 0.35
_START_STRENGTH_BY_ARCHITECTURE = {"flux2_klein": 0.65}

MASKED_DENOISING_CHOICE = ("Masked Denoising : Inpainted area may reuse some content that has been masked", 0)


def load_settings():
    s = {**_DEFAULTS, "prepared": [], "models": {}}
    try:
        with open(_SETTINGS_FILE, "r", encoding="utf-8") as f:
            s.update({k: v for k, v in json.load(f).items() if k in _DEFAULTS})
    except FileNotFoundError:
        pass
    except Exception as e:
        print(f"{_LOG} settings unreadable, using defaults: {e}")
    return s


SETTINGS = load_settings()


def save_settings():
    try:
        with open(_SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(SETTINGS, f, indent=2)
    except Exception as e:
        print(f"{_LOG} could not save settings: {e}")


def set_setting(key, value):
    SETTINGS[key] = value
    save_settings()


def model_settings(model_type):
    """The composite and feather last chosen for this model, or the defaults."""
    own = SETTINGS["models"].get(model_type) or {}
    return {key: own.get(key, SETTINGS[key]) for key in _PER_MODEL}


def set_model_setting(model_type, key, value):
    set_setting("models", {**SETTINGS["models"], model_type: {**(SETTINGS["models"].get(model_type) or {}), key: value}})


def get_wgp_module():
    """The running wgp module (it is __main__ when launched as `python wgp.py`)."""
    for name in ("wgp", "__main__"):
        mod = sys.modules.get(name)
        if mod is not None and hasattr(mod, "record_file_metadata") and hasattr(mod, "models_def"):
            return mod
    return None


# ===========================================================================
# 1) Masked Denoising as an Inpainting Method
# ===========================================================================
def _needs_masked_denoising(model_def):
    """True for an inpainting image model whose Inpainting Method list lacks Masked Denoising (value 0)."""
    if not isinstance(model_def, dict) or not model_def.get("inpaint_support"):
        return False
    modes = model_def.get("model_modes")
    if not isinstance(modes, dict) or 2 not in (modes.get("image_modes") or []):
        return False
    choices = modes.get("choices") or []
    return not any(isinstance(c, (list, tuple)) and len(c) > 1 and c[1] == 0 for c in choices)


def _add_masked_denoising(model_def):
    """Adds Masked Denoising to the def in place. Returns True when it changed something."""
    if not _needs_masked_denoising(model_def):
        return False
    modes = dict(model_def["model_modes"])          # a new dict: defs of one family may share theirs
    modes["choices"] = [MASKED_DENOISING_CHOICE] + list(modes.get("choices") or [])
    if SETTINGS.get("masked_denoising_default", True):
        modes["default"] = 0
    model_def["model_modes"] = modes
    # G = masked-denoising guide: exposes Denoising Strength and conditions the fill on the surrounding image
    vpt = model_def.get("inpaint_video_prompt_type")
    if isinstance(vpt, str) and "G" not in vpt:
        model_def["inpaint_video_prompt_type"] = vpt + "G"
    return True


def _wrap_handler(handler):
    """Future defs built by this family handler get Masked Denoising too (e.g. a model refresh)."""
    if getattr(handler, "_canvas_pro_wrapped", False):
        return
    orig = handler.query_model_def

    def query_model_def(base_model_type, model_def):
        result = orig(base_model_type, model_def)
        try:
            _add_masked_denoising(result)
        except Exception as e:
            print(f"{_LOG} could not extend {base_model_type}: {e}")
        return result

    handler.query_model_def = staticmethod(query_model_def)
    handler._canvas_pro_wrapped = True


def install_masked_denoising(mod):
    changed = []
    handlers = getattr(mod, "model_types_handlers", {}) or {}
    for model_type, model_def in list(mod.models_def.items()):
        if not _needs_masked_denoising(model_def):
            continue
        _add_masked_denoising(model_def)
        changed.append(model_type)
        base = model_def.get("architecture") or mod.get_base_model_type(model_type)
        handler = handlers.get(base)
        if handler is not None:
            _wrap_handler(handler)
    return changed


def _prepare_inpainting(mod, state):
    """The first time a model's Inpainting tab is opened: Masked Denoising, at a strength that uses what is
    on the canvas. Models save LanPaint or strength 1 in their settings, and either one discards it.
    Once per model, so that a later choice of the user stays."""
    model_type = mod.get_state_model_type(state)
    if state.get("image_mode_tab") != 2 or model_type in SETTINGS["prepared"]:
        return
    model_def, form = mod.get_model_def(model_type), mod.get_model_settings(state, model_type)
    modes = model_def.get("model_modes") or {}
    has_masked_denoising = 2 in (modes.get("image_modes") or []) and any(c[1] == 0 for c in modes.get("choices") or [])
    if not has_masked_denoising or not SETTINGS["enabled"] or not SETTINGS["masked_denoising_default"]:
        return
    form["model_mode"] = 0
    if form.get("denoising_strength", 1) >= 1:
        architecture = model_def.get("architecture") or model_type
        form["denoising_strength"] = next((v for k, v in _START_STRENGTH_BY_ARCHITECTURE.items() if architecture.startswith(k)), _START_STRENGTH)
    set_setting("prepared", [*SETTINGS["prepared"], model_type])


def install_inpainting_defaults(mod):
    orig = mod.switch_image_mode
    if getattr(orig, "_canvas_pro", False):
        return

    @functools.wraps(orig)
    def switch_image_mode(state):
        try:
            _prepare_inpainting(mod, state)
        except Exception as e:
            print(f"{_LOG} could not prepare the inpainting settings: {e}")
        return orig(state)

    switch_image_mode._canvas_pro = True
    mod.switch_image_mode = switch_image_mode


# ===========================================================================
# 2) Auto-composite over the original
# ===========================================================================
def _to_pil(x):
    if x is None:
        return None
    if isinstance(x, Image.Image):
        return x
    if isinstance(x, dict):  # gradio ImageEditor value {background, layers, composite}
        return _to_pil(x.get("background")) or _to_pil(x.get("composite"))
    if isinstance(x, (list, tuple)):
        return _to_pil(x[0]) if x else None
    if isinstance(x, str) and os.path.isfile(x):
        try:
            return Image.open(x)
        except Exception:
            return None
    if isinstance(x, np.ndarray):
        try:
            return Image.fromarray(x)
        except Exception:
            return None
    return None


def _mask_from(x):
    """L-mode mask, WHITE (255) = inpainted region (WanGP convention)."""
    if isinstance(x, dict):
        acc = None
        for layer in x.get("layers") or []:
            p = _to_pil(layer)
            if p is None:
                continue
            a = p.split()[-1] if p.mode == "RGBA" else p.convert("L")
            acc = a if acc is None else Image.fromarray(np.maximum(np.asarray(acc), np.asarray(a.resize(acc.size))))
        return acc
    return _to_pil(x)


def feathered(mask, feather):
    """Mask weights 0..1 that fade OUTWARD over about `feather` px. The whole mask stays at 1, so none of
    the canvas shows through what the model regenerated (a pasted object's hard edge, say). The fade lies
    where Masked Denoising kept the canvas anyway, and covers the band past the mask that the model's own
    coarse (8-16 px latent) mask lets it touch."""
    m = np.asarray(mask.convert("L"), dtype=np.float32) / 255.0
    if feather and feather > 0:
        # a blur is 0.5 on the edge: doubled, it is 1 there and fades to ~0 at 2 sigma = feather px out
        soft = np.asarray(mask.convert("L").filter(ImageFilter.GaussianBlur(float(feather) / 2)), dtype=np.float32) / 255.0
        m = np.maximum(m, np.minimum(1.0, 2.0 * soft))
    return m


def composite_file(path, source, mask, feather=12.0):
    """Re-saves `path` as source*(1-mask) + generated*mask with a feathered mask. False when there is nothing to do."""
    gen, src, msk = _to_pil(path), _to_pil(source), _mask_from(mask)
    if gen is None or src is None or msk is None:
        return False
    msk = msk.convert("L")
    if msk.getbbox() is None:          # empty mask: nothing was inpainted
        return False
    # Output at the ORIGINAL's size: the unmasked area is then byte-exact even when the
    # generation ran at another resolution; only the masked region gets resampled.
    src = src.convert("RGB")
    w, h = src.size
    gen = gen.convert("RGB")
    if gen.size != (w, h):
        gen = gen.resize((w, h), Image.LANCZOS)
    msk = msk.resize((w, h), Image.BILINEAR)       # LANCZOS rings on a hard edge
    m = feathered(msk, feather)[..., None]
    out = np.asarray(src, np.float32) * (1.0 - m) + np.asarray(gen, np.float32) * m
    Image.fromarray(np.clip(out, 0, 255).round().astype("uint8")).save(path, quality=98, subsampling=0)
    return True


_orig_record_file_metadata = None


def _wrapped_record_file_metadata(video_path, configs, is_image, audio_only, gen, *args, **kwargs):
    try:
        if is_image and isinstance(gen, dict):
            queue = gen.get("queue") or []
            task = queue[0] if queue else {}
            params = task.get("params", {})
            chosen = task.get(_TASK_KEY) or model_settings(params.get("model_type"))
            # only real inpaint jobs: image mode 2 (Inpainting), or a mask in the guide letters
            inpaint = params.get("image_mode") == 2 or "A" in str(params.get("video_prompt_type") or "")
            editor = params.get("image_mask_guide")
            source = params.get("image_guide") if params.get("image_guide") is not None else editor
            mask = params.get("image_mask") if params.get("image_mask") is not None else editor
            if chosen["composite"] and inpaint and mask is not None:
                paths = video_path if isinstance(video_path, (list, tuple)) else [video_path]
                for p in paths:
                    if isinstance(p, str) and os.path.isfile(p):
                        try:
                            if composite_file(p, source, mask, float(chosen["feather"])):
                                print(f"{_LOG} composited {os.path.basename(p)} (feather {chosen['feather']})")
                        except Exception as e:
                            print(f"{_LOG} composite error on {p}: {e}")
    except Exception as e:
        print(f"{_LOG} composite skipped: {e}")
    return _orig_record_file_metadata(video_path, configs, is_image, audio_only, gen, *args, **kwargs)


# Plugins this one replaces, by class: people rename plugin folders.
_REPLACED = ("MaskedInpaint", "ImprovedInpainting")


def take_over_older_plugin(mod):
    """Masked Inpaint is built in. When it is enabled as well, its controls and its compositing are
    switched off for this run and its settings are adopted. Nothing of it is changed on disk.
    Returns its name, and whether it had already started (then it keeps the compositing)."""
    manager = getattr(getattr(mod, "app", None), "plugin_manager", None)
    for plugin in list(getattr(manager, "plugins", {}).values()):
        if type(plugin).__name__ not in _REPLACED:
            continue
        module = sys.modules.get(type(plugin).__module__)
        if getattr(module, "_orig_record_file_metadata", None) is not None:
            return plugin.name, True
        if not os.path.isfile(_SETTINGS_FILE):
            old = getattr(module, "_S", None) or {}
            SETTINGS.update({k: old[k] for k in ("composite", "feather", "masked_denoising_default") if k in old})
        plugin._insert_after_requests.clear()
        plugin.post_ui_setup = lambda components: {}
        return plugin.name, False
    return None, False


_TASK_KEY = "canvas_pro"


def _stamp_tasks(mod):
    """A queued generation keeps the composite settings it was queued with."""
    orig = mod.add_video_task

    @functools.wraps(orig)
    def add_video_task(**inputs):
        result = orig(**inputs)
        try:
            task = mod.get_gen_info(inputs["state"])["queue"][-1]
            task[_TASK_KEY] = model_settings(task["params"].get("model_type"))
        except Exception as e:
            print(f"{_LOG} could not note the composite settings of a task: {e}")
        return result

    mod.add_video_task = add_video_task


def install_auto_composite(mod):
    global _orig_record_file_metadata
    if _orig_record_file_metadata is None:
        _orig_record_file_metadata = mod.record_file_metadata
        mod.record_file_metadata = _wrapped_record_file_metadata
        _stamp_tasks(mod)
