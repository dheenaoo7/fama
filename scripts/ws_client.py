"""Stream a 16 kHz mono PCM16 file to the live websocket at real-time pace and print events.

Usage: uv run python scripts/ws_client.py samples/mixed.pcm whisper [ws://host:port]
"""

import asyncio
import json
import sys
import time

import websockets


async def main(path: str, engine: str, url: str = "ws://127.0.0.1:8000") -> None:
    pcm = open(path, "rb").read()
    async with websockets.connect(f"{url}/ws/transcribe?engine={engine}", max_size=None) as ws:
        print(await ws.recv())
        t0 = time.time()

        async def reader():
            async for m in ws:
                d = json.loads(m)
                if d["type"] == "saved":
                    t = d["transcript"]
                    print(f"{time.time() - t0:5.2f}s saved", t and {k: t[k] for k in ("id", "title", "language", "text", "duration_ms")})
                    return
                print(f"{time.time() - t0:5.2f}s", d)

        r = asyncio.create_task(reader())
        for i in range(0, len(pcm), 3200):  # 100 ms chunks
            await ws.send(pcm[i : i + 3200])
            await asyncio.sleep(0.1)
        await ws.send(b"\x00\x00" * 16000)  # 1 s of trailing silence
        await ws.send(json.dumps({"type": "stop"}))
        await r


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:]))
