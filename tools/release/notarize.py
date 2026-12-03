"""Notarize a Developer ID signed DMG with notarytool and staple the ticket to it. The app inside is notarized by vpk pack."""
import json
from pathlib import Path
import subprocess


class NotarizationError(RuntimeError):
    pass


def notarize(dmg, keychain_profile, run=subprocess.run):
    """Submit the DMG itself; return {'id', 'status', 'covers'} of an accepted submission, covers the DMG's name, or raise
    NotarizationError."""
    dmg = Path(dmg)
    profile = ['--keychain-profile', keychain_profile]
    submitted = run(['xcrun', 'notarytool', 'submit', str(dmg), *profile, '--wait', '--output-format', 'json'],
                    capture_output=True, text=True)
    try:
        submission = json.loads(submitted.stdout)
        identifier, status = submission['id'], submission['status']
    except (ValueError, TypeError, KeyError):
        raise NotarizationError(f'notarytool submit failed ({submitted.returncode}): '
                                f'{submitted.stderr.strip() or submitted.stdout.strip()}') from None
    if status != 'Accepted':
        log = run(['xcrun', 'notarytool', 'log', identifier, *profile], capture_output=True, text=True)
        raise NotarizationError(f'notarization {status}: submission {identifier}\n{log.stdout.strip() or log.stderr.strip()}')
    run(['xcrun', 'stapler', 'staple', str(dmg)], check=True)
    run(['xcrun', 'stapler', 'validate', str(dmg)], check=True)
    return dict(id=identifier, status=status, covers=[dmg.name])
