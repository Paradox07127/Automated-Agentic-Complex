"""The HTTP server of agentd's own listeners."""
from http.server import ThreadingHTTPServer
from socketserver import TCPServer


class LocalServer(ThreadingHTTPServer):
    def server_bind(self):
        # HTTPServer's own asks the DNS for this address's name: half a minute on a Mac whose DNS does not answer.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]
