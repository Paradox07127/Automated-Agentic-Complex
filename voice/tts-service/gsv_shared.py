"""GPT-SoVITS facts shared by the TTS server and the MFA worker. Standard library only: mfa_worker.py runs under the MFA env python."""
import os,pathlib
ROOT=pathlib.Path(os.environ.get('AAC_VOICE_ROOT','/srv/tts'));REPO=pathlib.Path(os.environ.get('AAC_GPT_SOVITS') or ROOT/'GPT-SoVITS')
# v5dev's vocoder output rate, the rate C2 and the MFA worker take.
SAMPLE_RATE=48000

# GSV phone units (audio/alignment-bench units.py)
JA_VOWELS={'a','i','u','e','o','A','I','U','E','O'}
JA_CONSONANTS={'k','g','s','sh','z','j','t','ch','ts','d','n','h','f','m','y','r','w','b','p','v','ky','gy','ny','hy','my','ry','by','py','dy','ty'}
JA_PHONES=JA_VOWELS|JA_CONSONANTS|{'N','cl'}
ZH_NON_PHONES={'SP','SP2','SP3','UNK'}

def is_phone(lang,symbol):
    if lang=='ja':return symbol in JA_PHONES
    return symbol not in ZH_NON_PHONES and any(c.isalpha() for c in symbol)
