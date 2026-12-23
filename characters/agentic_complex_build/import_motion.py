#!/usr/bin/env python3
"""Import a motion source onto existing characters and publish a new offline library generation; see docs/guides/motion-import.md."""
from pathlib import Path
import argparse
import datetime
import json
import shutil

from character_library import Library, read_json, write_json, need, export_package
from agentic_complex_build.motion_import import pipeline, take
from agentic_complex_build.package_copy import overlay_stage, publish_generation


def arguments(description,source):
    p=argparse.ArgumentParser(description=description)
    for key in ['library',source,'output']:p.add_argument('--'+key,type=Path,required=True)
    p.add_argument('--character',action='append',required=True,help='repeat for several existing characters')
    p.add_argument('--title');p.add_argument('--bgm',type=Path);p.add_argument('--bgm-start',type=float)
    p.add_argument('--export',action='store_true')
    return p


def offline(a,build,result):
    """Publish a new library at a.output with build(package)'s overlays; result(the values it returned) is import-result.json."""
    need(not a.output.exists(),'output_already_exists')
    need(not a.output.resolve().is_relative_to(a.library.resolve()),'output_inside_input_library')
    need(len(set(a.character))==len(a.character),'duplicate_character')
    source=Library(a.library);by={x.id:x for x in source.packages()};need(set(a.character).issubset(by),'unknown_character')
    a.output.mkdir(parents=True);results=[];selected={}
    try:
        for cid in a.character:
            selected[cid]=a.output/'overlays'/cid;selected[cid].parent.mkdir(exist_ok=True)
            package=overlay_stage(by[cid],selected[cid]);results.append(build(package))
            if a.export:export_package(package,a.output/(cid+'.acchar'))
        publish_generation(source,a.output/'library',selected)
        write_json(a.output/'import-result.json',result(results))
        print(json.dumps(result(results),ensure_ascii=False))
    except BaseException:
        shutil.rmtree(a.output);raise


def main():
    p=arguments(__doc__,'source')
    p.add_argument('--format',choices=['auto',*take.FORMATS],default='auto')
    p.add_argument('--take',type=int,default=0,help='animation index in a multi-animation glTF')
    p.add_argument('--no-foot-lock',action='store_true')
    p.add_argument('--bone-map',type=Path,help='JSON {canonical joint: source bone}, bvh and gltf only')
    a=p.parse_args()
    bone_map=read_json(a.bone_map) if a.bone_map else None
    def build(package):
        parts=pipeline.import_file(package,a.source,a.format,package.overlay,take=a.take,title=a.title,bgm=a.bgm,
                                   bgm_start=a.bgm_start,foot_lock=not a.no_foot_lock,bone_map=bone_map)
        created_at=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')
        return take.build_result(character=package.id,version=package.version,created_at=created_at,**parts)
    offline(a,build,lambda results:results)


if __name__=='__main__':main()
