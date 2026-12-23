def service_or_refusal(server, service, error):
    if server.resetting or server.closing:
        return (503, {'error': 'unavailable'}), None
    server.sync_privacy()
    if service is None:
        return (503, {'error': error}), None
    return None, service
