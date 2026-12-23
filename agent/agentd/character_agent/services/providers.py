"""Pi catalog providers a runtime provider may name; each keeps its key in its own backend."""
DEEPSEEK_BASE_URL = "https://api.deepseek.com"
XAI_BASE_URL = "https://api.x.ai/v1"

PROFILES = {
    'xai': {'title': 'Grok / xAI', 'base_url': XAI_BASE_URL,
            'docs': 'https://docs.x.ai/developers/tools/function-calling'},
    'deepseek': {'title': 'DeepSeek', 'base_url': DEEPSEEK_BASE_URL, 'docs': 'https://api-docs.deepseek.com/'},
}


def catalog():
    return [{'id': name, **profile, 'harness': 'pi', 'auth_source': 'api_key'} for name, profile in PROFILES.items()]


def connection(provider, settings, auth_source):
    if auth_source != 'api_key':
        raise ValueError('provider_profile_requires_api_key')
    return {'provider': provider, 'auth_source': auth_source,
            'base_url': settings['backends'][provider]['base_url'].rstrip('/')}
