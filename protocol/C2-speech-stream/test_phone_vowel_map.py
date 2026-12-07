import json
import os
import unittest

from make_phone_vowel_map import build

HERE = os.path.dirname(os.path.abspath(__file__))


class PhoneVowelMapTest(unittest.TestCase):
    def setUp(self):
        with open(os.path.join(HERE, "phone-vowel-map.json"), encoding="utf-8") as f:
            self.phones = json.load(f)["phones"]

    def test_file_matches_generator(self):
        self.assertEqual(self.phones, build()["phones"])

    def test_every_phone_maps_to_a_vowel_with_a_weight(self):
        self.assertTrue(all(p["vowel"] in "aiueo" and 0 < p["weight"] <= 1 for p in self.phones.values()))


if __name__ == "__main__":
    unittest.main()
