import argparse
from . import build

parser = argparse.ArgumentParser(description='Write the garments of an unpacked character package')
parser.add_argument('package'); parser.add_argument('--appearance', default='default')
args = parser.parse_args()
for line in build(args.package, args.appearance):print(line)
