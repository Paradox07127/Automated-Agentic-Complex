"""A minimal Chrome DevTools Protocol client over the shell's --remote-debugging-port, standard library only.

Input sent through it goes to one page of the shell, never to the window server: no other app can receive it."""
import base64
import http.client
import json
import os
import socket
import struct


def targets(port):
    """The debugging port's page list: [{id, type, title, url, webSocketDebuggerUrl}]; [] while it does not answer."""
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
    try:
        connection.request('GET', '/json/list')
        return json.loads(connection.getresponse().read().decode('utf-8'))
    except (OSError, ValueError):
        return []
    finally:
        connection.close()


def browser(port):
    """The debugging port's browser-wide websocket URL (/json/version); None while it does not answer."""
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
    try:
        connection.request('GET', '/json/version')
        return json.loads(connection.getresponse().read().decode('utf-8')).get('webSocketDebuggerUrl')
    except (OSError, ValueError, AttributeError):
        return None
    finally:
        connection.close()


class Page:
    """One target's websocket; call() sends a method and returns its result, skipping the events between."""

    def __init__(self, url, timeout=10):
        rest = url.split('://', 1)[1]
        address, _, path = rest.partition('/')
        host, _, port = address.partition(':')
        self.sock = socket.create_connection((host, int(port)), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode('ascii')
        self.sock.sendall((f'GET /{path} HTTP/1.1\r\nHost: {address}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                           f'Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode('ascii'))
        head = b''
        while b'\r\n\r\n' not in head:
            chunk = self.sock.recv(1)
            if not chunk:
                raise OSError('websocket handshake closed')
            head += chunk
        if b' 101 ' not in head.split(b'\r\n', 1)[0]:
            raise OSError('websocket handshake refused')
        self.next = 0

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

    def _send(self, text):
        data = text.encode('utf-8')
        mask = os.urandom(4)
        if len(data) < 126:
            header = struct.pack('!BB', 0x81, 0x80 | len(data))
        elif len(data) < 65536:
            header = struct.pack('!BBH', 0x81, 0x80 | 126, len(data))
        else:
            header = struct.pack('!BBQ', 0x81, 0x80 | 127, len(data))
        self.sock.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _exact(self, n):
        data = b''
        while len(data) < n:
            chunk = self.sock.recv(n - len(data))
            if not chunk:
                raise OSError('websocket closed')
            data += chunk
        return data

    def _receive(self):
        message = b''
        while True:
            first, second = self._exact(2)
            length = second & 0x7f
            if length == 126:
                length = struct.unpack('!H', self._exact(2))[0]
            elif length == 127:
                length = struct.unpack('!Q', self._exact(8))[0]
            payload = self._exact(length)
            opcode = first & 0x0f
            if opcode == 0x8:
                raise OSError('websocket closed by the page')
            if opcode == 0x9:
                continue
            message += payload
            if first & 0x80:
                return message.decode('utf-8')

    def call(self, method, **params):
        self.next += 1
        ident = self.next
        self._send(json.dumps({'id': ident, 'method': method, 'params': params}))
        while True:
            reply = json.loads(self._receive())
            if reply.get('id') == ident:
                if 'error' in reply:
                    raise RuntimeError(f'{method}: {reply["error"].get("message")}')
                return reply.get('result', {})

    def evaluate(self, expression):
        """The expression's value (JSON-able), a promise awaited; raises on a thrown exception."""
        result = self.call('Runtime.evaluate', expression=expression, returnByValue=True, awaitPromise=True)
        if 'exceptionDetails' in result:
            raise RuntimeError(result['exceptionDetails'].get('exception', {}).get('description') or 'evaluation failed')
        return result.get('result', {}).get('value')

    def click(self, x, y):
        for kind in ('mouseMoved', 'mousePressed', 'mouseReleased'):
            self.call('Input.dispatchMouseEvent', type=kind, x=x, y=y, button='left' if kind != 'mouseMoved' else 'none',
                      clickCount=1 if kind != 'mouseMoved' else 0)

    def key(self, key, code, keycode, text=None):
        down = {'type': 'keyDown' if text else 'rawKeyDown', 'key': key, 'code': code, 'windowsVirtualKeyCode': keycode}
        if text:
            down['text'] = down['unmodifiedText'] = text
        self.call('Input.dispatchKeyEvent', **down)
        self.call('Input.dispatchKeyEvent', type='keyUp', key=key, code=code, windowsVirtualKeyCode=keycode)

    def select_all(self):
        """Control+A in the focused field, so the next typed text replaces what it holds."""
        self.call('Input.dispatchKeyEvent', type='rawKeyDown', key='a', code='KeyA', windowsVirtualKeyCode=65, modifiers=2,
                  commands=['selectAll'])
        self.call('Input.dispatchKeyEvent', type='keyUp', key='a', code='KeyA', windowsVirtualKeyCode=65, modifiers=2)

    def type_text(self, text):
        self.call('Input.insertText', text=text)
