import socket
import threading
from types import SimpleNamespace


def accept(handler, max_size):
    from websockets.server import ServerProtocol
    from websockets.sync.server import ServerConnection
    handler.close_connection = True
    protocol = ServerProtocol(max_size=max_size)
    head = f"{handler.requestline}\r\n" + "".join(f"{k}: {v}\r\n" for k, v in handler.headers.items()) + "\r\n"
    protocol.receive_data(head.encode("latin-1"))
    if protocol.handshake_exc is not None:  # else handshake() would wait for a request that never comes
        handler.json(400, {"error": "invalid_handshake"})
        raise protocol.handshake_exc
    sock = handler.connection
    # websockets waits for readability in a selector. Keep the server's timeout on sendall, which holds the protocol lock.
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, True)
    server = SimpleNamespace(socket_closed=threading.Event())  # handshake() refuses the request once this is set
    ws = ServerConnection(sock, protocol, server, close_timeout=2)
    with ws.protocol_mutex:
        for event in protocol.events_received():
            ws.process_event(event)
    try:
        ws.handshake()  # of a refused program that stays connected, it raises ConnectionClosed
    finally:
        if protocol.handshake_exc is not None:
            raise protocol.handshake_exc
    return ws
