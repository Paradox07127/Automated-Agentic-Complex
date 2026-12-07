#!/usr/bin/env python3
"""Import a motion source (VMD, BVH, glTF, VRMA) onto existing characters and publish a new offline library generation.

Each character goes through motion_import.pipeline.import_file, the entry the app's motion_tool uses, and
<output>/import-result.json holds one endfield-motion-import/v1 result per character. The input library is never
mutated; see docs/guides/motion-import.md.
"""
from pathlib import Path
import argparse
import datetime
import json
import shutil
import sys

from character_library import Library, read_json, write_json, need, export_package
from agentic_complex_build.motion_import import pipeline, take
from agentic_complex_build.package_copy import overlay_stage, publish_generation


def main():
    p=argparse.ArgumentParser(description=__doc__)
    for key in ['library','source','output']:p.add_argument('--'+key,type=Path,required=True)
    p.add_argument('--character',action='append',required=True,help='repeat for several existing characters')
    p.add_argument('--format',choices=['auto',*take.FORMATS],default='auto')
    p.add_argument('--take',type=int,default=0,help='animation index in a multi-animation glTF')
    p.add_argument('--title');p.add_argument('--bgm',type=Path);p.add_argument('--bgm-start',type=float)
    p.add_argument('--no-foot-lock',action='store_true')
    p.add_argument('--bone-map',type=Path,help='JSON {canonical joint: source bone}, bvh and gltf only')
    p.add_argument('--export',action='store_true')
    a=p.parse_args();need(not a.output.exists(),'output_already_exists')
    need(not a.output.resolve().is_relative_to(a.library.resolve()),'output_inside_input_library')
    need(len(set(a.character))==len(a.character),'duplicate_character')
    bone_map=read_json(a.bone_map) if a.bone_map else None
    source=Library(a.library);by={x.id:x for x in source.packages()};need(set(a.character).issubset(by),'unknown_character')
    a.output.mkdir(parents=True);results=[];selected={}
    try:
        for cid in a.character:
            target=a.output/'overlays'/cid;target.parent.mkdir(exist_ok=True);package=overlay_stage(by[cid],target)
            parts=pipeline.import_file(package,a.source,a.format,target,take=a.take,title=a.title,bgm=a.bgm,
                                       bgm_start=a.bgm_start,foot_lock=not a.no_foot_lock,bone_map=bone_map)
            created_at=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')
            results.append(take.build_result(character=cid,version=package.version,created_at=created_at,**parts))
            selected[cid]=target
            if a.export:export_package(package,a.output/(cid+'.acchar'))
        publish_generation(source,a.output/'library',selected)
        write_json(a.output/'import-result.json',results)
        print(json.dumps(results,ensure_ascii=False))
    except BaseException:
        shutil.rmtree(a.output);raise
    return 0


if __name__=='__main__':sys.exit(main())
