from brain.language import localized

TEXTS = {'zh-Hans': (('明天 9 点提醒我', '提醒我明天9点接着做「{title}」：{step}'), ('每天 9 点提醒我', '提醒我每天9点「{title}」')),
         'en': (('Remind me tomorrow at 9', 'Remind me tomorrow at 9:00 to continue "{title}": {step}'),
                ('Remind me daily at 9', 'Remind me every day at 9:00: {title}')),
         'ja': (('明日 9 時にリマインド', '明日 9 時に「{title}」の続きをリマインドして：{step}'),
                ('毎日 9 時にリマインド', '毎日 9 時にリマインドして：{title}'))}
BARE = {'zh-Hans': '提醒我明天9点接着做「{title}」', 'en': 'Remind me tomorrow at 9:00 to continue "{title}"',
        'ja': '明日 9 時に「{title}」の続きをリマインドして'}


def offer(title, next_step, daily=False, language=None):
    """(label, reply) in language."""
    label, reply = localized(TEXTS, language)[daily]
    if not daily and not next_step:
        reply = localized(BARE, language)
    return label, reply.format(title=title, step=next_step)
