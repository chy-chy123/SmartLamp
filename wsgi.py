import atexit
from app import create_app

if "app" not in globals():
    app = create_app(enable_camera=False)
    hub = app.extensions["smartlamp"]["hub"]
    hub.start()
    atexit.register(hub.close)
