"""Stands in for tools/text_sidecar.py, which is started as a script: runs fake_gsv_server.py as the sidecar."""
import os
import runpy
import sys

sys.argv[1:1] = ["sidecar"]
runpy.run_path(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake_gsv_server.py"), run_name="__main__")
