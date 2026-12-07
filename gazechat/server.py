"""The app: the gaze chat routes plus the page files."""

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from gazechat.routes import WEB_DIR, router

app = FastAPI(title="Gaze chat")
app.mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static")
app.include_router(router)
