import argparse
from pathlib import Path
from . import build

parser = argparse.ArgumentParser(description='Write the garments of an unpacked character package')
parser.add_argument('package'); parser.add_argument('--appearance', default='default')
parser.add_argument('--confirmed-adult', action='store_true', help='the user confirmed that an imported model is of an adult')
args = parser.parse_args()
for line in build(Path(args.package), args.appearance, args.confirmed_adult):print(line)
