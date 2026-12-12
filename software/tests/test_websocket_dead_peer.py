"""Mainboard: a pulled tether must free the single operator slot quickly.

websockets 16 sends its keepalive ping only after the send buffer drains, so
against a vanished peer the ping never leaves and only the kernel's
retransmission limit (about 15 min) ended the connection. TCP_USER_TIMEOUT
makes the kernel drop it once sent data stays unacknowledged that long.
"""

import asyncio
import contextlib
import socket
from unittest.mock import Mock

import pytest
import websockets

from rov_firmware.websocket import server as server_module
from rov_firmware.websocket.server import WebsocketServer


pytestmark = pytest.mark.skipif(
    not hasattr(socket, "TCP_USER_TIMEOUT"), reason="Linux-only socket option"
)


def test_operator_socket_drops_a_dead_peer_after_ten_seconds(rov_state):
    async def scenario() -> int:
        instance = WebsocketServer(rov_state, Mock())
        async with websockets.serve(instance.handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with websockets.connect(f"ws://127.0.0.1:{port}"):
                async with asyncio.timeout(5):
                    while instance.client is None:
                        await asyncio.sleep(0.01)
                sock = instance.client.transport.get_extra_info("socket")
                return sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_USER_TIMEOUT)

    assert asyncio.run(scenario()) == 10_000


def test_a_failed_socket_option_frees_the_operator_slot(rov_state, monkeypatch):
    def broken(_websocket):
        raise OSError(9, "Bad file descriptor")

    monkeypatch.setattr(server_module, "_drop_dead_peer", broken)

    async def scenario() -> None:
        instance = WebsocketServer(rov_state, Mock())
        async with websockets.serve(instance.handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with websockets.connect(f"ws://127.0.0.1:{port}") as client:
                with contextlib.suppress(websockets.ConnectionClosed):
                    async with asyncio.timeout(5):
                        await client.recv()
            async with asyncio.timeout(5):
                while instance.client is not None:
                    await asyncio.sleep(0.01)

    asyncio.run(scenario())
