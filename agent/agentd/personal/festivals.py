"""The festivals of a local date, named in the reply language: a fixed month-day table and the lunar festivals' dates
for 2026-2035. Never from a model's recall or the network."""
import datetime

from brain.language import localized

NAMES = {
    "new_year": {"zh-Hans": "元旦", "en": "New Year's Day", "ja": "元日"},
    "valentine": {"zh-Hans": "情人节", "en": "Valentine's Day", "ja": "バレンタインデー"},
    "labour_day": {"zh-Hans": "劳动节", "en": "Labour Day", "ja": "メーデー"},
    "national_day": {"zh-Hans": "国庆节", "en": "China's National Day", "ja": "中国の国慶節"},
    "halloween": {"zh-Hans": "万圣夜", "en": "Halloween", "ja": "ハロウィン"},
    "christmas_eve": {"zh-Hans": "平安夜", "en": "Christmas Eve", "ja": "クリスマス・イブ"},
    "christmas": {"zh-Hans": "圣诞节", "en": "Christmas", "ja": "クリスマス"},
    "new_years_eve": {"zh-Hans": "跨年夜", "en": "New Year's Eve", "ja": "大晦日"},
    "lunar_new_years_eve": {"zh-Hans": "除夕", "en": "Chinese New Year's Eve", "ja": "旧正月の大晦日（除夕）"},
    "spring_festival": {"zh-Hans": "春节", "en": "the Spring Festival (Chinese New Year)", "ja": "春節"},
    "lantern": {"zh-Hans": "元宵节", "en": "the Lantern Festival", "ja": "元宵節"},
    "dragon_boat": {"zh-Hans": "端午节", "en": "the Dragon Boat Festival", "ja": "端午節"},
    "qixi": {"zh-Hans": "七夕", "en": "the Qixi Festival", "ja": "中国の七夕（旧暦）"},
    "mid_autumn": {"zh-Hans": "中秋节", "en": "the Mid-Autumn Festival", "ja": "中秋節"},
}
FIXED = {(1, 1): "new_year", (2, 14): "valentine", (5, 1): "labour_day", (10, 1): "national_day",
         (10, 31): "halloween", (12, 24): "christmas_eve", (12, 25): "christmas", (12, 31): "new_years_eve"}
# Gregorian dates from ICU's Chinese calendar (Apple Foundation Calendar(.chinese), Asia/Shanghai).
LUNAR = {
    "lunar_new_years_eve": ("2026-02-16", "2027-02-05", "2028-01-25", "2029-02-12", "2030-02-02",
                            "2031-01-22", "2032-02-10", "2033-01-30", "2034-02-18", "2035-02-07"),
    "spring_festival": ("2026-02-17", "2027-02-06", "2028-01-26", "2029-02-13", "2030-02-03",
                        "2031-01-23", "2032-02-11", "2033-01-31", "2034-02-19", "2035-02-08"),
    "lantern": ("2026-03-03", "2027-02-20", "2028-02-09", "2029-02-27", "2030-02-17",
                "2031-02-06", "2032-02-25", "2033-02-14", "2034-03-05", "2035-02-22"),
    "dragon_boat": ("2026-06-19", "2027-06-09", "2028-05-28", "2029-06-16", "2030-06-05",
                    "2031-06-24", "2032-06-12", "2033-06-01", "2034-06-20", "2035-06-10"),
    "qixi": ("2026-08-19", "2027-08-08", "2028-08-26", "2029-08-16", "2030-08-05",
             "2031-08-24", "2032-08-12", "2033-08-01", "2034-08-20", "2035-08-10"),
    "mid_autumn": ("2026-09-25", "2027-09-15", "2028-10-03", "2029-09-22", "2030-09-12",
                   "2031-10-01", "2032-09-19", "2033-09-08", "2034-09-27", "2035-09-16"),
}
_ON = {datetime.date.fromisoformat(day): key for key, days in LUNAR.items() for day in days}
JOIN = {"zh-Hans": "、", "en": " and ", "ja": "、"}


def names(date, language):
    """The festivals on date, joined in language (None: Chinese); "" when there is none."""
    keys = [key for key in (_ON.get(date), FIXED.get((date.month, date.day))) if key]
    return localized(JOIN, language).join(localized(NAMES[key], language) for key in keys)
