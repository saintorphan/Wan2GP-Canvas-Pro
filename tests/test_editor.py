"""The canvas in a real browser, without WanGP: real mouse input, checked against exact pixels.
Needs `pip install playwright` and Chrome or `playwright install chromium`."""
import math
import socket
import threading
import time

import pytest
from PIL import Image, ImageDraw

sync_api = pytest.importorskip("playwright.sync_api")
uvicorn = pytest.importorskip("uvicorn")
from canvas_pro.store import CanvasBridge, create_web_app


@pytest.fixture(scope="module")
def files(tmp_path_factory):
    d = tmp_path_factory.mktemp("pictures")
    bg = Image.new("RGB", (400, 300), (120, 160, 200))
    draw = ImageDraw.Draw(bg)
    for x in range(40):   # one-pixel stripes: being off by a single pixel picks another colour
        draw.line((x, 0, x, 39), fill=(x * 6, 255 - x * 5, x * 3 + 7))
    bg.save(d / "bg.png")
    half = Image.new("RGBA", (100, 50), (0, 0, 255, 255))
    half.paste((0, 255, 0, 255), (50, 0, 100, 50))
    half.save(d / "half.png")
    Image.new("RGBA", (3000, 1500), (200, 40, 40, 255)).save(d / "huge.png")
    return d


@pytest.fixture(scope="module")
def browser():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(create_web_app(CanvasBridge()), port=port, log_level="error"))
    threading.Thread(target=server.run, daemon=True).start()
    while not server.started:
        time.sleep(0.02)
    with sync_api.sync_playwright() as p:
        try:
            b = p.chromium.launch(channel="chrome")
        except sync_api.Error:
            b = p.chromium.launch()
        b.url = f"http://127.0.0.1:{port}/"
        yield b
        b.close()
    server.should_exit = True


class Canvas:
    def __init__(self, page, files):
        self.page, self.files, self.errors = page, files, []
        page.on("pageerror", lambda e: self.errors.append(str(e)))

    def js(self, code):
        return self.page.evaluate(code)

    def at(self, x, y):
        """The mouse position over the CENTRE of picture pixel x, y."""
        v = self.js("(() => { const r = document.getElementById('screen').getBoundingClientRect(), v = CanvasProEditor.view; return [r.left + v.x, r.top + v.y, v.zoom]; })()")
        return v[0] + (x + 0.5) * v[2], v[1] + (y + 0.5) * v[2]

    def drag(self, start, end, button="left", steps=8):
        self.page.mouse.move(*self.at(*start))
        self.page.mouse.down(button=button)
        self.page.mouse.move(*self.at(*end), steps=steps)
        self.page.mouse.up(button=button)

    def click(self, x, y, **kw):
        self.page.mouse.click(*self.at(x, y), **kw)

    def pixel(self, x, y, what="flatten"):
        return tuple(self.js(f"[...CanvasProEditor.{what}().getContext('2d').getImageData({x}, {y}, 1, 1).data]")[:3])

    def layer(self):
        return self.js("(() => { const d = CanvasProEditor.doc, l = d.layers.find((q) => q.id === d.active); return { type: l.type, w: l.canvas.width, h: l.canvas.height, ...l.t }; })()")

    def add(self, name, wait=1):
        n = self.js("CanvasProEditor.doc.layers.length")
        self.page.set_input_files("#pngFile", str(self.files / name))
        self.page.wait_for_function(f"CanvasProEditor.doc.layers.length === {n + wait}")

    def tool(self, name):
        self.page.click(f"[data-tool={name}]")

    def color(self):
        return self.js("CanvasProEditor.tool.color")


@pytest.fixture(params=[1, 1.5], ids=["100%", "150% display"])
def canvas(browser, files, request):
    context = browser.new_context(viewport={"width": 1200, "height": 800}, device_scale_factor=request.param)
    page = context.new_page()
    c = Canvas(page, files)
    page.goto(browser.url)
    page.set_input_files("#bgFile", str(files / "bg.png"))
    page.wait_for_function("CanvasProEditor.doc")
    yield c
    assert not c.errors
    context.close()


def test_eyedropper_picks_the_exact_pixel_at_any_zoom(canvas):
    for zoom in (0, -900, 700):
        if zoom:
            canvas.page.mouse.move(*canvas.at(20, 20))
            canvas.page.mouse.wheel(0, zoom)
        for x in (3, 17, 31):
            canvas.tool("eyedropper")
            canvas.click(x, 10)
            assert canvas.color() == "#%02x%02x%02x" % (x * 6, 255 - x * 5, x * 3 + 7)


def test_eyedropper_drag_cancel_previous_colour_and_return(canvas):
    first = canvas.color()
    canvas.tool("brush")
    canvas.page.keyboard.press("i")
    canvas.drag((5, 10), (200, 200))
    assert canvas.color() == "#78a0c8"
    assert canvas.js("CanvasProEditor.tool.previous") == first    # not one of the colours passed on the way
    assert canvas.js("CanvasProEditor.tool.name") == "brush"
    canvas.page.keyboard.down("Alt")
    canvas.page.mouse.move(*canvas.at(9, 9))
    canvas.page.mouse.down()
    assert canvas.color() == "#36d222"
    canvas.page.keyboard.press("Escape")
    canvas.page.mouse.up()
    canvas.page.keyboard.up("Alt")
    assert canvas.color() == "#78a0c8"


def test_eyedropper_sees_layers_and_paint_gives_the_same_colour(canvas):
    canvas.add("half.png")
    canvas.tool("brush")
    canvas.page.keyboard.press("i")
    canvas.click(180, 150)
    assert canvas.color() == "#0000ff"
    canvas.drag((60, 200), (120, 200))
    assert canvas.pixel(90, 200) == (0, 0, 255)


def test_pictures_never_load_larger_than_the_canvas(canvas):
    canvas.add("huge.png")
    l = canvas.layer()
    assert (l["w"], l["h"]) == (3000, 1500) and l["w"] * l["sx"] == pytest.approx(400) and l["h"] * l["sy"] == pytest.approx(200)
    canvas.add("half.png")
    assert canvas.layer()["sx"] == 1


def test_resize_keeps_the_opposite_corner_and_the_source_pixels(canvas):
    canvas.add("half.png")                                   # covers 150..250, 125..175
    canvas.drag((249.5, 174.5), (349.5, 224.5))
    l = canvas.layer()
    assert (l["sx"], l["sy"]) == (pytest.approx(2, abs=0.02), pytest.approx(2, abs=0.02))
    assert (l["x"] - l["w"] * l["sx"] / 2, l["y"] - l["h"] * l["sy"] / 2) == (pytest.approx(150, abs=0.5), pytest.approx(125, abs=0.5))
    for _ in range(4):                                       # shrinking to almost nothing and back loses nothing
        l = canvas.layer()
        x1, y1 = l["x"] + l["w"] * l["sx"] / 2 - 0.5, l["y"] + l["h"] * l["sy"] / 2 - 0.5
        canvas.drag((x1, y1), (170, 135) if l["sx"] > 1 else (349.5, 224.5))
    assert (l["w"], l["h"]) == (100, 50)
    assert canvas.js("(() => { const l = CanvasProEditor.doc.layers.find((q) => q.type === 'image'); return l.canvas === l.src; })()")


def test_dragging_a_side_through_flips_and_menu_flips(canvas):
    canvas.add("half.png")
    assert canvas.pixel(160, 150) == (0, 0, 255)
    canvas.click(200, 150, button="right")
    canvas.page.click("text=Flip horizontal")
    assert canvas.pixel(160, 150) == (0, 255, 0) and canvas.pixel(240, 150) == (0, 0, 255)
    canvas.page.keyboard.press("Control+z")
    canvas.drag((249.5, 149.5), (49.5, 149.5))               # right side pulled past the left one
    l = canvas.layer()
    assert l["sx"] == pytest.approx(-1, abs=0.02) and l["sy"] == 1 and l["x"] == pytest.approx(100, abs=0.5)
    assert canvas.pixel(60, 150) == (0, 255, 0) and canvas.pixel(140, 150) == (0, 0, 255)


def test_rotate_outside_a_corner_snap_and_alt_copy(canvas):
    canvas.add("half.png")
    canvas.page.keyboard.down("Shift")
    z = canvas.js("CanvasProEditor.view.zoom")
    canvas.drag((250 + 14 / z, 175 + 14 / z), (180, 230))
    canvas.page.keyboard.up("Shift")
    turned = math.degrees(canvas.layer()["r"])
    assert turned > 20 and round(turned / 15) == pytest.approx(turned / 15)
    canvas.page.keyboard.press("Control+z")
    canvas.drag((170, 150), (71, 101))
    canvas.page.keyboard.down("Alt")
    before = canvas.layer()
    canvas.drag((90, 100), (190, 140))
    canvas.page.keyboard.up("Alt")
    assert canvas.js("CanvasProEditor.doc.layers.length") == 3
    assert canvas.layer()["x"] > before["x"] + 50
    canvas.drag((canvas.layer()["x"], canvas.layer()["y"]), (201, 151))
    assert (canvas.layer()["x"], canvas.layer()["y"]) == (200, 150)


def test_mask_follows_layers_and_can_be_painted_and_erased(canvas):
    white, black = (255, 255, 255), (0, 0, 0)
    assert canvas.pixel(200, 150, "maskPicture") == black
    canvas.add("half.png")
    assert canvas.pixel(200, 150, "maskPicture") == white
    assert canvas.pixel(258, 150, "maskPicture") == white and canvas.pixel(266, 150, "maskPicture") == black   # 12 px margin
    canvas.page.click("[data-target=mask]")
    canvas.drag((60, 250), (100, 250))
    assert canvas.pixel(80, 250, "maskPicture") == white
    canvas.tool("eraser")
    canvas.drag((200, 150), (210, 150))
    assert canvas.pixel(205, 150, "maskPicture") == black
    assert canvas.pixel(205, 150) == (0, 255, 0)             # the picture itself is untouched


def test_erasing_a_moved_and_flipped_layer_hits_the_right_place(canvas):
    canvas.add("half.png")
    canvas.drag((249.5, 149.5), (49.5, 149.5))
    canvas.tool("eraser")
    canvas.js("CanvasProEditor.tool.size = 10")
    canvas.click(60, 150)
    assert canvas.pixel(60, 150) == (120, 160, 200) and canvas.pixel(80, 150) == (0, 255, 0)
    canvas.page.keyboard.press("Control+z")
    assert canvas.pixel(60, 150) == (0, 255, 0)


def test_clone_smudge_gradient_fill_write_to_the_paint_layer(canvas):
    canvas.add("half.png")
    canvas.tool("clone")
    canvas.js("CanvasProEditor.tool.size = 10")
    canvas.js("CanvasProEditor.tool.hardness = 100")
    canvas.page.keyboard.down("Control")
    canvas.click(170, 150)
    canvas.page.keyboard.up("Control")
    canvas.drag((80, 230), (90, 230))
    # the paint layer lies below the picture: the copy shows beside it
    assert canvas.pixel(85, 230) == (0, 0, 255) and canvas.pixel(85, 245) == (120, 160, 200)
    canvas.tool("smudge")
    canvas.drag((85, 230), (110, 230))
    assert canvas.pixel(97, 230)[2] > 200 and canvas.pixel(97, 230)[0] < 120
    canvas.tool("gradient")
    canvas.drag((0, 280), (399, 280))
    assert canvas.pixel(5, 290) != canvas.pixel(200, 290) != canvas.pixel(395, 290)
    canvas.page.keyboard.press("Control+z")
    canvas.tool("bucket")
    canvas.click(300, 280)
    want = tuple(int(canvas.color()[i:i + 2], 16) for i in (1, 3, 5))
    assert canvas.pixel(390, 60) == want and canvas.pixel(170, 150) == (0, 0, 255)


def test_right_drag_shapes_the_brush_without_painting(canvas):
    canvas.tool("brush")
    before = canvas.js("CanvasProEditor.tool.size")
    canvas.drag((100, 200), (150, 200), button="right")
    assert canvas.js("CanvasProEditor.tool.size") == pytest.approx(before + 50, abs=2)
    assert canvas.pixel(120, 200) == (120, 160, 200)


def test_undo_redo_walks_every_step(canvas):
    canvas.add("half.png")
    canvas.tool("brush")
    canvas.drag((50, 250), (100, 250))
    painted = canvas.pixel(75, 250)
    for _ in range(5):
        canvas.page.keyboard.press("Control+z")
    assert canvas.js("CanvasProEditor.doc.layers.length") == 1 and canvas.pixel(75, 250) == (120, 160, 200)
    for _ in range(5):
        canvas.page.keyboard.press("Control+Shift+z")
    assert canvas.pixel(75, 250) == painted and canvas.pixel(170, 150) == (0, 0, 255)


def test_project_round_trip(canvas, tmp_path):
    canvas.add("half.png")
    canvas.drag((200, 150), (230, 170))
    want = canvas.layer()
    canvas.page.click("#more")
    with canvas.page.expect_download() as d:
        canvas.page.click("#saveProject")
    path = tmp_path / "p.canvaspro"
    d.value.save_as(path)
    canvas.page.keyboard.press("Delete")
    assert canvas.js("CanvasProEditor.doc.layers.length") == 1
    canvas.page.set_input_files("#projectFile", str(path))
    canvas.page.wait_for_function("CanvasProEditor.doc.layers.length === 2")
    assert canvas.layer() == want and canvas.pixel(int(want["x"]) - 20, int(want["y"])) == (0, 0, 255)


@pytest.mark.parametrize("size", [(630, 820), (390, 700), (701, 820)])
def test_picture_keeps_its_room_in_a_narrow_column(browser, files, size):
    page = browser.new_page(viewport={"width": size[0], "height": size[1]})
    page.goto(browser.url)
    page.set_input_files("#bgFile", str(files / "bg.png"))
    page.wait_for_function("CanvasProEditor.doc")
    boxes = {name: page.locator(name).bounding_box() for name in ("#view", "#side", "#tools")}
    assert boxes["#view"]["height"] >= 250 and boxes["#view"]["width"] >= 250
    assert boxes["#side"]["y"] + boxes["#side"]["height"] <= size[1]
    assert page.evaluate("(() => { const t = document.getElementById('tools'); return t.scrollHeight <= t.clientHeight; })()")
    page.close()


def test_received_mask_leaves_nothing_behind_when_a_layer_moves(browser, files):
    import base64, io
    page = browser.new_page(viewport={"width": 1000, "height": 800})
    page.goto(browser.url)
    page.set_input_files("#bgFile", str(files / "bg.png"))
    page.wait_for_function("CanvasProEditor.doc")
    page.set_input_files("#pngFile", str(files / "half.png"))
    page.wait_for_function("CanvasProEditor.doc.layers.length === 2")
    read = lambda: Image.open(io.BytesIO(base64.b64decode(page.evaluate("CanvasProEditor.maskPicture().toDataURL()").split(",")[1]))).convert("L")
    before, layer = read(), page.evaluate("CanvasProEditor.doc.layers[1].t")
    sent = before.copy()
    sent.paste(255, (5, 5, 25, 25))                                   # found by the Magic Mask
    x, y = int(layer["x"]), int(layer["y"])
    sent.paste(0, (x, y, x + 10, y + 10))                             # it does not know the layers: they stay masked
    buf = io.BytesIO()
    sent.save(buf, "PNG")
    page.route("**/blob/magic", lambda r: r.fulfill(body=buf.getvalue(), content_type="image/png"))
    page.evaluate("CanvasProEditor.receive({type: 'mask', mask: 'magic'})")
    expected = sent.copy()
    expected.paste(255, mask=before)
    assert list(read().getdata()) == list(expected.getdata())
    for field, value in (("x", "290"), ("y", "240")):
        page.fill(f"[data-n={field}]", value)
        page.press(f"[data-n={field}]", "Enter")
    moved = read()
    assert moved.getpixel((15, 15)) == 255 and moved.getpixel((340, 265)) == 255
    assert moved.getpixel((x + 50 - 60, y + 25)) == 0 and moved.getpixel((x + 30, y + 5)) == 0
    page.close()


def test_adding_a_layer_shows_no_instructions_and_mask_all_masks_everything(canvas):
    canvas.add("half.png")
    assert canvas.js("document.getElementById('options').textContent.trim()") == ""
    canvas.page.click("[data-target=mask]")
    canvas.page.click("#options button[aria-label='Mask everything']")
    assert canvas.pixel(0, 0, "maskPicture") == (255, 255, 255) and canvas.pixel(399, 299, "maskPicture") == (255, 255, 255)
    canvas.page.keyboard.press("Control+z")
    assert canvas.pixel(0, 0, "maskPicture") == (0, 0, 0)


def test_clearing_the_canvas_makes_the_next_picture_the_background(canvas):
    canvas.add("half.png")
    canvas.page.click("#clear")
    assert canvas.js("CanvasProEditor.doc") is None
    canvas.page.wait_for_selector("#empty", state="visible")
    assert canvas.page.is_disabled("#clear")
    canvas.page.keyboard.press("Control+z")                                  # undo brings the canvas back
    assert canvas.js("CanvasProEditor.doc.layers.length") == 2
    canvas.page.click("#clear")
    canvas.page.set_input_files("#pngFile", str(canvas.files / "half.png"))   # added, not opened: still the background
    canvas.page.wait_for_function("CanvasProEditor.doc")
    d = canvas.js("(() => { const d = CanvasProEditor.doc; return [d.w, d.h, d.layers.length, d.layers[0].type]; })()")
    assert d == [100, 50, 1, "paint"]
    assert canvas.pixel(10, 10) == (0, 0, 255) and canvas.pixel(60, 10) == (0, 255, 0)


HARNESS = """<!DOCTYPE html><body style="margin:0;background:#111"><div><div id="img_editor"></div>
<div id="canvas-pro"><div id="canvas-pro-mount" data-enabled="1"></div></div></div><script>%s</script></body>"""


def test_tools_sit_under_the_picture_and_the_grip_makes_the_canvas_taller(browser, files):
    """On a stand-in for WanGP's page: host.js puts the canvas in a frame, whose bottom grip sets its height."""
    import pathlib
    host_js = (pathlib.Path(__file__).resolve().parent.parent / "web" / "host.js").read_text()
    page = browser.new_page(viewport={"width": 1300, "height": 900})
    page.route("**/wangp", lambda r: r.fulfill(content_type="text/html", body=HARNESS % host_js))
    page.route("**/canvas_pro/**", lambda r: r.fulfill(response=r.fetch(url=r.request.url.replace("/canvas_pro/", "/"))))
    page.goto(browser.url + "wangp")
    frame = page.wait_for_selector("#canvas-pro iframe").content_frame()
    frame.wait_for_function("window.CanvasProEditor")
    frame.set_input_files("#bgFile", str(files / "bg.png"))
    frame.wait_for_function("CanvasProEditor.doc")
    view, tools = (frame.locator(s).bounding_box() for s in ("#view", "#tools"))
    assert tools["y"] >= view["y"] + view["height"] - 1 and tools["width"] >= view["width"] - 1   # a bar under the picture
    before, zoom = page.locator("#canvas-pro iframe").bounding_box(), frame.evaluate("CanvasProEditor.view.zoom")
    grip = frame.locator("#grip").bounding_box()
    x, y = before["x"] + grip["x"] + grip["width"] / 2, before["y"] + grip["y"] + grip["height"] / 2
    page.mouse.move(x, y); page.mouse.down(); page.mouse.move(x, y + 150, steps=6); page.mouse.up()
    after = page.locator("#canvas-pro iframe").bounding_box()
    assert abs(after["height"] - before["height"] - 150) <= 2
    assert frame.evaluate("CanvasProEditor.view.zoom") > zoom                                   # the picture grew with it
    assert page.evaluate("localStorage.getItem('canvas-pro-height')") == str(round(after["height"]))
    frame.locator("#grip").dblclick()
    assert abs(page.locator("#canvas-pro iframe").bounding_box()["height"] - before["height"]) <= 1
    page.close()
