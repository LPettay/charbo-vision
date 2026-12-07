"""Run the server: python -m gazechat [--port 8500]"""

import argparse

import uvicorn


def main():
    parser = argparse.ArgumentParser(description="Gaze chat server")
    parser.add_argument("--port", type=int, default=8500)
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()
    uvicorn.run("gazechat.server:app", host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
