"""eval_tree realizes a module's parameters at load."""
import unittest
from unittest import mock

import mlx.core as mx
import mlx.nn as nn

from gsvmlx.io import eval_tree


class EvalTreeTest(unittest.TestCase):
    def test_a_module_parameters_are_evaluated(self):
        with mock.patch.object(mx, "eval") as evaluated:
            eval_tree(nn.Linear(2, 2))
        self.assertEqual(sum(len(call.args[0]) for call in evaluated.call_args_list), 2)


if __name__ == "__main__":
    unittest.main()
