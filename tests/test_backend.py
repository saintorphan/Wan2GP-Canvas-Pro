import io

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from canvas_pro import inpaint
from canvas_pro.store import CLEAR, EMPTY, BlobStore, CanvasBridge, create_web_app, png_bytes


def picture(seed=0, size=(64, 48)):
    return Image.fromarray(np.random.default_rng(seed).integers(0, 256, (size[1], size[0], 3), dtype=np.uint8))


def box_mask(size=(64, 48), box=(10, 10, 30, 30)):
    m = Image.new("L", size, 0)
    m.paste(255, box)
    return m


def upload(bridge, image, mask):
    return bridge.blobs.put(png_bytes(image), png_bytes(mask))


def test_commit_gives_wangp_exact_pixels_and_mask():
    bridge, image, mask = CanvasBridge(), picture(), box_mask()
    value = bridge.commit("s", upload(bridge, image, mask))
    assert np.array_equal(value["background"], image)
    assert np.array_equal(value["layers"][0].getchannel("A"), mask)


def test_own_update_is_not_reloaded_but_other_changes_are():
    bridge, image, mask = CanvasBridge(), picture(), box_mask()
    first = bridge.commit("s", upload(bridge, image, mask))
    bridge.commit("s", upload(bridge, picture(1), mask))        # a second update overtakes the first one's echo
    assert bridge.host_changed("s", first) is None
    assert bridge.host_changed("other", first)["type"] == "image"
    magic = {"background": image, "layers": [Image.merge("RGBA", [box_mask(box=(0, 0, 5, 5))] * 4)]}
    message = bridge.host_changed("s", magic)
    assert message["type"] == "mask" and "image" not in message
    assert bridge.host_changed("s", magic) is None
    sent = bridge.host_changed("s", {"background": picture(2), "layers": []})
    assert sent["type"] == "image" and sent["mask"] is None
    assert np.array_equal(Image.open(io.BytesIO(bridge.blobs.get(sent["image"])[0])), picture(2))
    assert bridge.host_changed("s", None) == {"type": "empty", "switched": False}


def test_expired_upload():
    assert CanvasBridge().commit("s", "missing") is None


def test_blob_store_budget():
    store = BlobStore(max_bytes=100)
    keys = [store.put(b"x" * 40) for _ in range(3)]
    assert store.get(keys[0]) is None and store.get(keys[2])


def test_web_app():
    bridge = CanvasBridge()
    client = TestClient(create_web_app(bridge))
    files = {"image": png_bytes(picture()), "mask": png_bytes(box_mask())}
    assert client.get("/").status_code == 200
    assert client.post("/commit", files=files).status_code == 403
    token = client.post("/commit", files=files, headers={"X-Canvas-Pro": "1"}).json()["token"]
    assert bridge.commit("s", token)
    assert client.post("/commit", files={**files, "mask": b"no"}, headers={"X-Canvas-Pro": "1"}).status_code == 415
    assert client.get(f"/blob/{token}").content == files["image"]
    assert client.get("/blob/none").status_code == 404
    assert client.get("/../plugin.py").status_code == 404


@pytest.mark.parametrize("generated_size", [(64, 48), (128, 96)])
def test_composite_keeps_unmasked_pixels(tmp_path, generated_size):
    path = str(tmp_path / "out.png")
    picture(5, generated_size).save(path)
    source, mask = picture(), box_mask()
    assert inpaint.composite_file(path, source, mask, feather=0)
    out, outside = np.asarray(Image.open(path)), np.asarray(mask) == 0
    assert out.shape == (48, 64, 3)
    if generated_size == (64, 48):
        assert np.array_equal(out[outside], np.asarray(source)[outside])
    assert not np.array_equal(out[~outside], np.asarray(source)[~outside])
    assert not inpaint.composite_file(path, source, Image.new("L", (64, 48)), 4)


def test_feather_fades_outward_only(tmp_path):
    """The whole masked area is the generation; the fade lies in a ring just outside it; far away it is the canvas."""
    size, box, feather = (128, 96), (40, 30, 90, 70), 8
    path = str(tmp_path / "out.png")
    generated, source, mask = picture(1, size), picture(2, size), box_mask(size, box)
    generated.save(path)
    assert inpaint.composite_file(path, source, mask, feather=feather)
    out, gen, src = (np.asarray(x, dtype=np.int16) for x in (Image.open(path), generated, source))
    inside = np.asarray(mask) > 0
    far = np.ones(inside.shape, bool)
    far[box[1] - 2 * feather:box[3] + 2 * feather, box[0] - 2 * feather:box[2] + 2 * feather] = False
    assert np.array_equal(out[inside], gen[inside])
    assert np.array_equal(out[far], src[far])
    w = inpaint.feathered(mask, feather)
    row = w[50]                                   # across the right edge, at x = 89 | 90
    assert row[89] == 1 and 0.5 < row[92] < 1 and row[90 + feather] < 0.1 and np.all(np.diff(row[89:]) <= 0)


def test_masked_denoising_added_once_without_touching_shared_modes():
    shared = {"image_modes": [2], "choices": [("LanPaint", 2)], "default": 2}
    model = {"inpaint_support": True, "model_modes": shared, "inpaint_video_prompt_type": "VA"}
    assert inpaint._add_masked_denoising(model) and not inpaint._add_masked_denoising(model)
    assert model["model_modes"]["choices"][0][1] == 0 and model["model_modes"]["default"] == 0
    assert model["inpaint_video_prompt_type"] == "VAG" and len(shared["choices"]) == 1


@pytest.mark.parametrize("started", [False, True])
def test_older_masked_inpaint_is_replaced_not_duplicated(monkeypatch, tmp_path, started):
    import sys
    import types
    module = types.ModuleType("renamed-folder.plugin")
    module._orig_record_file_metadata = print if started else None
    module._S = {"composite": False, "feather": 9.0}
    MaskedInpaint = type("MaskedInpaint", (), {"__module__": module.__name__})
    old = MaskedInpaint()
    old.name, old._insert_after_requests, old.post_ui_setup = "Masked Inpaint", ["controls"], lambda c: 1 / 0
    monkeypatch.setitem(sys.modules, module.__name__, module)
    monkeypatch.setattr(inpaint, "SETTINGS", {**inpaint._DEFAULTS, "models": {}})
    monkeypatch.setattr(inpaint, "_SETTINGS_FILE", str(tmp_path / "none.json"))
    host = types.SimpleNamespace(app=types.SimpleNamespace(plugin_manager=types.SimpleNamespace(plugins={"x": old})))
    assert inpaint.take_over_older_plugin(host) == ("Masked Inpaint", started)
    if started:
        assert old._insert_after_requests and inpaint.SETTINGS["feather"] == 12.0
    else:
        assert old._insert_after_requests == [] and old.post_ui_setup({}) == {}
        assert inpaint.SETTINGS["feather"] == 9.0 and inpaint.SETTINGS["composite"] is False
    assert inpaint.take_over_older_plugin(types.SimpleNamespace()) == (None, False)


def test_first_visit_selects_masked_denoising_once(monkeypatch, tmp_path):
    import types
    monkeypatch.setattr(inpaint, "SETTINGS", {**inpaint._DEFAULTS, "prepared": []})
    monkeypatch.setattr(inpaint, "_SETTINGS_FILE", str(tmp_path / "s.json"))
    form = {"model_mode": 2, "denoising_strength": 1.0}
    definition = {"model_modes": {"image_modes": [2], "choices": [("Masked", 0), ("LanPaint", 2)]}}
    host = types.SimpleNamespace(get_state_model_type=lambda s: "m", get_model_def=lambda m: definition,
                                 get_model_settings=lambda s, m: form, switch_image_mode=lambda s: "done")
    inpaint.install_inpainting_defaults(host)
    assert host.switch_image_mode({"image_mode_tab": 1}) == "done" and form["model_mode"] == 2
    host.switch_image_mode({"image_mode_tab": 2})
    assert form == {"model_mode": 0, "denoising_strength": 0.35}
    form.update(model_mode=3, denoising_strength=1.0)            # the user's own choice
    host.switch_image_mode({"image_mode_tab": 2})
    assert form["model_mode"] == 3 and inpaint.load_settings()["prepared"] == ["m"]


def project(bridge, image, mask, layers):
    import json
    return bridge.blobs.put(png_bytes(image), png_bytes(mask), (json.dumps({"assets": list(layers)}), layers))


def test_each_model_gets_its_own_layers_back():
    bridge, mask = CanvasBridge(), box_mask()
    a = bridge.commit("s", project(bridge, picture(1), mask, {"a": b"A"}), "model-a")
    assert bridge.host_changed("s", a, model="model-a") is None
    assert bridge.host_changed("s", None, model="model-b") == {"type": "empty", "switched": True}
    for n in range(20):                                               # plenty of work on another model
        b = bridge.commit("s", project(bridge, picture(10 + n), mask, {"b": b"B"}), "model-b")
    back = bridge.host_changed("s", a, model="model-a")
    assert back["type"] == "project" and back["switched"] and bridge.projects.get(back["project"])[2] == {"a": b"A"}
    again = bridge.host_changed("s", b, model="model-b")              # shown before, but not what the canvas shows now
    assert again["type"] == "project" and bridge.projects.get(again["project"])[2] == {"b": b"B"}
    assert bridge.host_changed("reloaded page", a, force=True, model="model-a")["type"] == "project"


def test_only_changed_layers_are_uploaded():
    import json
    bridge = CanvasBridge()
    client = TestClient(create_web_app(bridge))
    png = png_bytes(picture())

    def send(names, uploads):
        files = [("image", png), ("mask", png_bytes(box_mask()))] + [("assets", (n, png)) for n in uploads]
        return client.post("/commit", files=files, data={"project": json.dumps({"assets": names})}, headers={"X-Canvas-Pro": "1"})

    bridge.commit("s", send(["one", "two"], ["one", "two"]).json()["token"], "m")
    assert bridge.commit("s", send(["one", "three"], ["three"]).json()["token"], "m")
    lost = send(["one", "gone"], [])
    assert lost.status_code == 409 and lost.json() == {"missing": ["gone"]}
    key = next(reversed(bridge.projects._items.values()))[0]
    assert client.get(f"/project/{key}").json()["assets"] == ["one", "three"]
    assert client.get(f"/project/{key}/one").content == png and client.get(f"/project/{key}/two").status_code == 404


def test_settings_are_kept_per_model_and_per_queued_task(monkeypatch, tmp_path):
    import types
    monkeypatch.setattr(inpaint, "SETTINGS", {**inpaint._DEFAULTS, "models": {}})
    monkeypatch.setattr(inpaint, "_SETTINGS_FILE", str(tmp_path / "s.json"))
    monkeypatch.setattr(inpaint, "_orig_record_file_metadata", None)
    gen = {"queue": []}
    host = types.SimpleNamespace(record_file_metadata=lambda *a, **k: None, get_gen_info=lambda s: gen,
                                 add_video_task=lambda **k: gen["queue"].append({"params": k}))
    inpaint.install_auto_composite(host)
    inpaint.set_model_setting("a", "composite", False)
    inpaint.set_model_setting("a", "feather", 9.0)
    assert inpaint.model_settings("b") == {"composite": True, "feather": 12.0}
    assert inpaint.load_settings()["models"] == {"a": {"composite": False, "feather": 9.0}}
    job = dict(state={}, image_mode=2, image_guide=picture(), image_mask=box_mask())
    host.add_video_task(model_type="a", **job)
    host.add_video_task(model_type="b", **job)
    inpaint.set_model_setting("a", "composite", True)                 # after queueing: must not affect the queued job
    for kept in (False, True):
        path = str(tmp_path / f"{kept}.png")
        picture(5).save(path)
        host.record_file_metadata(path, {}, True, False, gen)
        assert np.array_equal(np.asarray(Image.open(path))[0, 63], np.asarray(picture() if kept else picture(5))[0, 63])
        gen["queue"].pop(0)


def test_late_strokes_do_not_land_in_another_models_form():
    bridge, mask = CanvasBridge(), box_mask()
    a = bridge.commit("s", upload(bridge, picture(1), mask), "a")
    other = {"background": picture(2), "layers": []}
    assert bridge.commit("s", upload(bridge, picture(3), mask), "b", other) is None
    assert bridge.commit("s", upload(bridge, picture(3), mask), "b", None) is None
    assert bridge.host_changed("s", other, model="b")["switched"]
    assert bridge.commit("s", upload(bridge, picture(3), mask), "b", other)
    assert bridge.commit("s", upload(bridge, picture(4), mask), "c", bridge.commit("s", upload(bridge, picture(3), mask), "b"))   # both forms held the same


def test_start_strength_suits_the_model(monkeypatch, tmp_path):
    import types
    monkeypatch.setattr(inpaint, "SETTINGS", {**inpaint._DEFAULTS, "prepared": []})
    monkeypatch.setattr(inpaint, "_SETTINGS_FILE", str(tmp_path / "s.json"))
    for name, architecture, strength in (("flux2_klein_4b", None, 0.65), ("my_finetune", "flux2_klein_9b", 0.65), ("krea2_turbo", None, 0.35)):
        form = {}
        definition = {"architecture": architecture, "model_modes": {"image_modes": [2], "choices": [("Masked", 0)]}}
        host = types.SimpleNamespace(get_state_model_type=lambda s: name, get_model_def=lambda m: definition, get_model_settings=lambda s, m: form)
        inpaint._prepare_inpainting(host, {"image_mode_tab": 2})
        assert form == {"model_mode": 0, "denoising_strength": strength}


def test_gallery_picture_arrives_as_a_path_and_is_sent_back_as_a_picture(tmp_path):
    path = str(tmp_path / "gallery.png")
    picture(7).save(path)
    bridge = CanvasBridge()
    bridge.commit("s", upload(bridge, picture(1), box_mask()), "m")
    message = bridge.host_changed("s", {"background": path, "layers": [], "composite": None}, model="m")
    assert message["type"] == "image" and message["resend"]
    assert np.array_equal(Image.open(io.BytesIO(bridge.blobs.get(message["image"])[0])), picture(7))
    value = bridge.commit("s", upload(bridge, picture(7), Image.new("L", (64, 48))), "m", {"background": path})
    assert isinstance(value["background"], Image.Image)
    assert bridge.host_changed("s", value, model="m") is None


def test_clearing_the_canvas_empties_the_form_unless_the_model_changed():
    bridge, image, mask = CanvasBridge(), picture(), box_mask()
    held = bridge.commit("s", upload(bridge, image, mask), model="a")
    assert bridge.commit("s", CLEAR, model="a") is EMPTY
    assert bridge.host_changed("s", None, model="a") == {"type": "empty", "switched": False}
    assert bridge.commit("s", upload(bridge, image, mask), model="a")["background"] is not None   # the same picture again
    bridge.host_changed("s", held, model="b")                                                     # another model is shown
    assert bridge.commit("s", CLEAR, model="a") is None
