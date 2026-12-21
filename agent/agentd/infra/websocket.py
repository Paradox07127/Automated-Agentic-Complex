"""A WebSocket on a request of agentd's own HTTP server."""
import socket


def accept(handler, max_size):
    """The WebSocket of the GET that `handler`, a BaseHTTPRequestHandler, has read off its socket: the request is given to it
    again. Raises InvalidHandshake once a request that asks for no WebSocket has its answer."""
    from websockets.server import ServerProtocol
    from websockets.sync.server import ServerConnection
    handler.close_connection = True
    sock = handler.connection
    sock.settimeout(None)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, True)
    protocol = ServerProtocol(max_size=max_size)
    ws = ServerConnection(sock, protocol, close_timeout=2)
    head = f"{handler.requestline}\r\n" + "".join(f"{k}: {v}\r\n" for k, v in handler.headers.items()) + "\r\n"
    with ws.protocol_mutex:
        protocol.receive_data(head.encode("latin-1"))
        for event in protocol.events_received():
            ws.process_event(event)
    ws.handshake()
    return ws
