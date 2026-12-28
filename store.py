"""In-memory hand-over between the canvas page and WanGP's Gradio form, and the page's web app."""
import hashlib
import io
import json
import os
import threading
import uuid
from collections import OrderedDict, deque

import numpy as np
from PIL import Image, ImageOps

WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
WEB_PATH = "/canvas_pro"
MAX_BLOB_BYTES = 256 * 1024 * 1024
_MAX_TOTAL_BYTES = 768 * 1024 * 1024
_MAX_SESSIONS = 64
_PROJECTS_PER_MODEL = 6


def png_bytes(image):
    buf = io.BytesIO()
    image.save(buf, format="PNG", compress_level=1)
    return buf.getvalue()


def as_image(picture):
    """WanGP puts a gallery picture in its form as a file path."""
    if not isinstance(picture, str):
        return picture
    with Image.open(picture) as opened:
        return ImageOps.exif_transpose(opened).copy()


def mask_to_l(layer):
    """The drawn mask of an ImageEditor layer as a hard black / white L image."""
    if layer is None:
        return None
    alpha = layer.getchannel("A") if "A" in layer.getbands() else layer.convert("L")
    return alpha.point(lambda v: 255 if v > 127 else 0)


def digest(image):
    if image is None:
        return ""
    h = hashlib.sha1(f"{image.mode}{image.size}".encode())
    h.update(np.asarray(image).tobytes())
    return h.hexdigest()


def mask_digest(mask):
    """An empty mask and no mask are the same thing."""
    return "" if mask is None or mask.getbbox() is None else digest(mask)


class BlobStore:
    """Short-lived image bytes under unguessable ids; the oldest go first when over budget."""

    def __init__(self, max_bytes=_MAX_TOTAL_BYTES):
        self._items = OrderedDict()
        self._bytes = 0
        self._max = max_bytes
        self._lock = threading.Lock()

    @staticmethod
    def _size(blobs):
        return sum(len(b) for b in blobs if isinstance(b, bytes))

    def put(self, *blobs):
        key = uuid.uuid4().hex
        with self._lock:
            self._items[key] = blobs
            self._bytes += self._size(blobs)
            while self._bytes > self._max and len(self._items) > 1:
                _, old = self._items.popitem(last=False)
                self._bytes -= self._size(old)
        return key

    def get(self, key):
        with self._lock:
            return self._items.get(key)


class ProjectStore:
    """The layers behind the flattened pictures that WanGP keeps in each model's form.

    A project is found by the exact picture and mask it produces, so whenever WanGP brings a form
    back, on a model switch or a page reload, its layers come back too. Like those forms, projects
    last as long as the server runs. Each model has its own quota: working on one never pushes out
    another's. Projects share the bytes of the layers that did not change between them."""

    def __init__(self, max_bytes=2 * _MAX_TOTAL_BYTES, per_model=_PROJECTS_PER_MODEL):
        self._items = OrderedDict()   # (image digest, mask digest) -> (key, manifest, {id: bytes}, model)
        self._max, self._per_model = max_bytes, per_model
        self._lock = threading.Lock()

    def put(self, pair, model, manifest, assets):
        with self._lock:
            self._items.pop(pair, None)
            self._items[pair] = (uuid.uuid4().hex, manifest, assets, model)
            of_model = [p for p, item in self._items.items() if item[3] == model]
            for old in of_model[:-self._per_model]:
                del self._items[old]
            while len(self._items) > 1 and sum(len(b) for b in self._assets().values()) > self._max:
                self._items.popitem(last=False)

    def _assets(self):
        return {name: data for item in self._items.values() for name, data in item[2].items()}

    def known(self, names):
        with self._lock:
            assets = self._assets()
        return {name: assets[name] for name in names if name in assets}

    def key(self, pair):
        with self._lock:
            item = self._items.get(pair)
            if item is None:
                return None
            self._items.move_to_end(pair)
            return item[0]

    def get(self, key):
        with self._lock:
            return next((item for item in self._items.values() if item[0] == key), None)


CLEAR = "clear"                  # commit token of a cleared canvas
EMPTY = {"background": None, "layers": [], "composite": None}


class SessionLink:
    """Remembers what one browser session's canvas and form last agreed on, so that the form's
    echo of our own update is not mistaken for a new image from somewhere else."""

    def __init__(self):
        self.model = None        # whose form the canvas is showing
        self.pairs = deque(maxlen=12)
        self.images = deque(maxlen=12)

    def forget(self):
        self.pairs.clear()
        self.images.clear()

    def remember(self, image_digest, mask_dig):
        self.pairs.append((image_digest, mask_dig))
        self.images.append(image_digest)


class CanvasBridge:
    def __init__(self):
        self.blobs = BlobStore()
        self.projects = ProjectStore()
        self._links = OrderedDict()
        self._lock = threading.Lock()

    def _link(self, session):
        with self._lock:
            link = self._links.setdefault(session, SessionLink())
            self._links.move_to_end(session)
            while len(self._links) > _MAX_SESSIONS:
                self._links.popitem(last=False)
            return link

    @staticmethod
    def _read(value):
        """The picture and hard mask of a form value, or (None, None)."""
        background = value.get("background") if isinstance(value, dict) else value
        if background is None:
            return None, None
        image = as_image(background).convert("RGB")
        layers = value.get("layers") if isinstance(value, dict) else None
        mask = mask_to_l(as_image(layers[0])) if layers else None
        if mask is not None and mask.size != image.size:
            mask = mask.resize(image.size, Image.NEAREST)
        return image, mask

    def commit(self, session, token, model=None, current=None):
        """The form value for a canvas upload, or None when the upload is gone. The CLEAR token empties the form."""
        if token == CLEAR:
            link = self._link(session)
            if link.model not in (None, model):
                return None              # another model was chosen meanwhile: its form keeps its picture
            link.model = model
            link.forget()
            return EMPTY
        item = self.blobs.get(token)
        if item is None or len(item) not in (2, 3):
            return None
        image = Image.open(io.BytesIO(item[0])).convert("RGB")
        mask = Image.open(io.BytesIO(item[1])).convert("L").point(lambda v: 255 if v > 127 else 0)
        if mask.size != image.size:
            raise ValueError(f"Canvas mask is {mask.size}, image is {image.size}")
        link, pair = self._link(session), (digest(image), mask_digest(mask))
        if link.model not in (None, model) and link.pairs:
            # Another model was chosen while this was on its way. Its form keeps its own picture.
            held, held_mask = self._read(current)
            if held is None or (digest(held), mask_digest(held_mask)) not in link.pairs:
                return None
        link.model = model
        link.remember(*pair)
        if len(item) == 3:
            self.projects.put(pair, model, *item[2])
        white = Image.new("L", mask.size, 255)
        return {"background": image, "layers": [Image.merge("RGBA", (white, white, white, mask))], "composite": None}

    def host_changed(self, session, value, force=False, model=None):
        """What the canvas must load after the form's image changed, or None when it already shows it."""
        image, mask = self._read(value)
        link = self._link(session)
        switched = link.model is not None and model != link.model   # the form now shown is another model's
        link.model = model
        if force or switched:
            link.forget()
        if image is None:
            return {"type": "empty", "switched": switched}
        # WanGP cannot save a form that holds a path (it fails on a model switch): the canvas then sends the picture back
        resend = isinstance(value.get("background") if isinstance(value, dict) else value, str)
        img_d, msk_d = digest(image), mask_digest(mask)
        if (img_d, msk_d) in link.pairs and not resend:
            return None
        same_image = img_d in link.images
        if not same_image:
            link.forget()
        link.remember(img_d, msk_d)
        project = None if same_image else self.projects.key((img_d, msk_d))
        if project:
            return {"type": "project", "project": project, "switched": switched, "resend": resend}
        message = {"type": "mask" if same_image else "image", "mask": self.blobs.put(png_bytes(mask)) if msk_d else None, "switched": switched, "resend": resend}
        if not same_image:
            message["image"] = self.blobs.put(png_bytes(image))
        return message


def create_web_app(bridge):
    from fastapi import FastAPI, Form, HTTPException, Request, UploadFile
    from fastapi.responses import FileResponse, JSONResponse, Response
    from fastapi.staticfiles import StaticFiles

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def no_cache(request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/")
    def index():
        return FileResponse(os.path.join(WEB_DIR, "index.html"))

    @app.post("/commit")
    async def commit(request: Request, image: UploadFile, mask: UploadFile, project: str = Form(""), assets: list[UploadFile] = []):
        # a custom header cannot be sent by another site's form without a CORS preflight
        if request.headers.get("x-canvas-pro") != "1":
            raise HTTPException(403)
        blobs = [await image.read(MAX_BLOB_BYTES + 1), await mask.read(MAX_BLOB_BYTES + 1)]
        layers = {a.filename: await a.read(MAX_BLOB_BYTES + 1) for a in assets}
        if any(len(b) > MAX_BLOB_BYTES for b in (*blobs, *layers.values())):
            raise HTTPException(413, "The canvas is too large.")
        if any(not b.startswith(b"\x89PNG") for b in (*blobs, *layers.values())):
            raise HTTPException(415, "PNG expected.")
        if not project:
            return {"token": bridge.blobs.put(*blobs)}
        try:
            names = {str(name) for name in json.loads(project)["assets"]}
        except (ValueError, KeyError, TypeError):
            raise HTTPException(422, "Damaged project.")
        layers.update(bridge.projects.known(names))   # what is stored already is never replaced
        missing = sorted(names - layers.keys())
        if missing:
            return JSONResponse({"missing": missing}, status_code=409)
        return {"token": bridge.blobs.put(*blobs, (project, {name: layers[name] for name in names}))}

    @app.get("/project/{key}")
    def project(key: str):
        item = bridge.projects.get(key)
        if item is None:
            raise HTTPException(404)
        return Response(item[1], media_type="application/json")

    @app.get("/project/{key}/{name}")
    def layer(key: str, name: str):
        item = bridge.projects.get(key)
        if item is None or name not in item[2]:
            raise HTTPException(404)
        return Response(item[2][name], media_type="image/png")

    @app.get("/blob/{key}")
    def blob(key: str):
        item = bridge.blobs.get(key)
        if item is None:
            raise HTTPException(404)
        return Response(item[0], media_type="image/png")

    app.mount("/", StaticFiles(directory=WEB_DIR))
    return app
