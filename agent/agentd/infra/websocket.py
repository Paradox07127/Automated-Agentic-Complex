import socket
import threading
from types import SimpleNamespace


def accept(handler, max_size):
    from websockets.server import ServerProtocol
    from websockets.sync.server import ServerConnection
    handler.close_connection = True
    sock = handler.connection
    sock.settimeout(None)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, True)
    protocol = ServerProtocol(max_size=max_size)
    server = SimpleNamespace(socket_closed=threading.Event())  # handshake() refuses the request once this is set
    ws = ServerConnection(sock, protocol, server, close_timeout=2)
    head = f"{handler.requestline}\r\n" + "".join(f"{k}: {v}\r\n" for k, v in handler.headers.items()) + "\r\n"
    with ws.protocol_mutex:
        protocol.receive_data(head.encode("latin-1"))
        for event in protocol.events_received():
            ws.process_event(event)
    ws.handshake()
    if protocol.handshake_exc is not None:
        raise protocol.handshake_exc
    return ws
