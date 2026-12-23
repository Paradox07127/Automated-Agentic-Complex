from brain.language import localized

TEXTS = {'zh-Hans': ('每天 9 点提醒我', '提醒我每天9点「{title}」'),
         'en': ('Remind me daily at 9', 'Remind me every day at 9:00: {title}'),
         'ja': ('毎日 9 時にリマインド', '毎日 9 時にリマインドして：{title}')}


def offer(title, language=None):
    """(label, reply) in language."""
    label, reply = localized(TEXTS, language)
    return label, reply.format(title=title)
