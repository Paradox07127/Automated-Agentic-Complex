def service_or_refusal(server, service, error):
    """(refusal, service): refusal is the 503 (status, body) while the server resets or closes, or, after the
    privacy sync, when service is None (body error); else None."""
    if server.resetting or server.closing:
        return (503, {'error': 'unavailable'}), None
    server.sync_privacy()
    if service is None:
        return (503, {'error': error}), None
    return None, service
