import json
import unittest

import validate

RECT = dict(x=702.0, y=610.0, width=214.5, height=58.0)


def errors(direction, **fields):
    return validate.check_lines((json.dumps(dict(v=1, **fields)) + '\n').encode(), direction, session=False)


class RoomTests(unittest.TestCase):
    def test_an_open_names_an_absolute_directory_a_station_and_the_band(self):
        for path in ['/rooms/cardtable', 'C:\\rooms\\cardtable', 'C:/rooms/cardtable', '\\\\host\\share\\cardtable']:
            self.assertEqual(errors('c2a', type='room', req=1, open=path, station='cards', stage='band'), [], path)
        for path in ['rooms/cardtable', '', 'C:rooms', '\\\\\\x', '\\\\', 5]:
            self.assertTrue(errors('c2a', type='room', req=1, open=path, station='cards', stage='band'), path)
        self.assertTrue(errors('c2a', type='room', req=1, open='/r', station='cards'))
        self.assertTrue(errors('c2a', type='room', req=1, open='/r', station='table_5', stage='band'))

    def test_a_close_is_true_alone(self):
        self.assertEqual(errors('c2a', type='room', req=2, close=True), [])
        for extra in [dict(close=False), dict(close=True, stage='band'), dict(close=True, open='/r', station='cards', stage='band'), dict()]:
            self.assertTrue(errors('c2a', type='room', req=2, **extra), extra)
        self.assertTrue(errors('c2a', type='room', close=True))

    def test_the_ack_and_room_seat_carry_head_and_hand_together(self):
        self.assertEqual(errors('a2c', type='ack', req=1, ok=True, head=RECT, hand=RECT), [])
        self.assertEqual(errors('a2c', type='ack', req=1, ok=False, error='unknown_station'), [])
        self.assertTrue(errors('a2c', type='ack', req=1, ok=True, head=RECT))
        self.assertTrue(errors('a2c', type='ack', req=1, ok=False, error='failed', head=RECT, hand=RECT))
        self.assertEqual(errors('a2c', type='room_seat', head=RECT, hand=RECT), [])
        for bad in [dict(RECT, width=0), dict(x=1, y=2, w=3, h=4), dict(RECT, extra=1), dict(RECT, x=1e9)]:
            self.assertTrue(errors('a2c', type='room_seat', head=bad, hand=RECT), bad)

    def test_both_sides_need_room_switch(self):
        hello = dict(v=1, type='hello', role='avatar', pid=1, protocol=1, capabilities=['ack'])
        seat = dict(v=1, type='room_seat', head=RECT, hand=RECT)
        ack = dict(v=1, type='ack', req=1, ok=True, head=RECT, hand=RECT)
        for line in [seat, ack]:
            raw = ''.join(json.dumps(m) + '\n' for m in [hello, line]).encode()
            self.assertTrue(validate.check_lines(raw, 'a2c', session=True), line['type'])
        companion = dict(v=1, type='hello', role='companion', pid=1, protocol=1, capabilities=[])
        raw = ''.join(json.dumps(m) + '\n' for m in [companion, dict(v=1, type='room', req=1, close=True)]).encode()
        self.assertTrue(validate.check_lines(raw, 'c2a', session=True))

    def test_an_unknown_station_ack_needs_room_switch(self):
        ack = dict(v=1, type='ack', req=1, ok=False, error='unknown_station')
        for caps, ok in [(['ack'], False), (['ack', 'room_switch'], True)]:
            hello = dict(v=1, type='hello', role='avatar', pid=1, protocol=1, capabilities=caps)
            raw = ''.join(json.dumps(m) + '\n' for m in [hello, ack]).encode()
            found = validate.check_lines(raw, 'a2c', session=True)
            if ok:
                self.assertEqual(found, [], caps)
            else:
                self.assertTrue(any("needs 'room_switch'" in e for e in found), found)


if __name__ == '__main__':
    unittest.main()
