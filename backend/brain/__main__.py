"""`python -m brain` → API + WS + SPA on http://127.0.0.1:8765"""
import logging
import os

os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

import uvicorn  # noqa: E402

from .api import create_app  # noqa: E402
from .config import Settings  # noqa: E402


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    s = Settings()
    print(f"\n  Second Brain  ->  http://localhost:{s.port}\n  vault: {s.vault}\n", flush=True)
    uvicorn.run(create_app(s), host=s.host, port=s.port, log_level="warning", ws_ping_interval=20)


if __name__ == "__main__":
    main()
