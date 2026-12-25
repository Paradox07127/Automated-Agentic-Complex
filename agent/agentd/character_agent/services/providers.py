DEEPSEEK_BASE_URL = "https://api.deepseek.com"
XAI_BASE_URL = "https://api.x.ai/v1"

KEYED = ("xai", "deepseek")  # Pi reaches them with their API key alone


def connection(provider, settings, auth_source):
    if auth_source != 'api_key':
        raise ValueError('provider_profile_requires_api_key')
    return {'provider': provider, 'auth_source': auth_source,
            'base_url': settings['backends'][provider]['base_url'].rstrip('/')}
