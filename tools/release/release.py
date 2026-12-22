"""Canonical main-based release of one self-contained app; diagnostics are explicit."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request

ROOT=Path(__file__).resolve().parents[2]
# The canonical shell entry uses Python -I, which omits the script directory.
sys.path.insert(0,str(Path(__file__).resolve().parent))
import gate_receipt
import source_fingerprint


def git(root,*args):
    return subprocess.check_output(['git','-C',str(root),*args],text=True, encoding='utf-8', errors='replace').strip()


PROFILE_ENV='AAC_RELEASE_PROFILE'


def default_profile(root=ROOT):
    """$AAC_RELEASE_PROFILE when set (the profile of this release in every checkout), else the local release profile
    when the checkout has one, else the public app/packaging/release.json."""
    if os.environ.get(PROFILE_ENV):return Path(os.environ[PROFILE_ENV])
    local=Path(root)/'private/release/release.json'
    return local if local.is_file() else Path(root)/'app/packaging/release.json'


def source_state(root):
    head=git(root,'rev-parse','HEAD');main=git(root,'rev-parse','refs/heads/main')
    changed=set(git(root,'diff','--name-only','HEAD').splitlines()) | set(git(root,'ls-files','--others','--exclude-standard').splitlines())
    dirty=sorted(p for p in changed if source_fingerprint.shipping_path(p))
    return dict(head=head,main=main,shipping_sources_clean=not dirty,dirty_shipping=dirty)


def release_guard(root):
    state=source_state(root)
    if subprocess.run(['git','-C',str(root),'merge-base','--is-ancestor',state['head'],state['main']]).returncode:
        raise ValueError('Release HEAD is not on main. Integrate the feature branch first.')
    if state['dirty_shipping']:raise ValueError('Uncommitted shipping sources; commit and validate before release: '+', '.join(state['dirty_shipping'][:12]))
    return state


def sources_moved(before,after):
    """Main moving during a build does not count: release_guard already checked HEAD against main at the start."""
    return {k:v for k,v in before.items() if k!='main'}!={k:v for k,v in after.items() if k!='main'}


# The pages the app loads; the web-build gate suite checks its build with check_web too.
WEB_PAGES=('main.html','stack.html')


def check_web(ui):
    """Raises ValueError when the web build in ui lacks a page of WEB_PAGES or inlines a data: font."""
    missing=[name for name in WEB_PAGES if not (ui/name).is_file()]
    if missing:raise ValueError('web build lacks '+', '.join(missing))
    # The app's CSP allows fonts only from agentic-complex-ui:, so an inlined data: font would not load.
    inline=[str(p.relative_to(ui)) for p in sorted(ui.rglob('*')) if p.is_file() and b'data:font' in p.read_bytes()]
    if inline:raise ValueError('web build inlines data:font in '+', '.join(inline))


def build_web(root,ui):
    """Builds web into ui with the node on PATH, on the packages web/package-lock.json names."""
    web=root/'web'
    floor=json.loads((web/'package.json').read_text(encoding='utf-8'))['engines']['node']
    try:version=subprocess.check_output(['node','--version'],text=True, encoding='utf-8', errors='replace').strip()
    except OSError:version='none'
    if not version.startswith('v') or tuple(map(int,version[1:].split('.')))<tuple(map(int,floor.removeprefix('>=').split('.'))):
        raise ValueError(f'web build needs node {floor} on PATH; found '+version)
    subprocess.run(['npm','--prefix',str(web),'ci','--ignore-scripts','--prefer-offline'],check=True)
    subprocess.run([str(web/'node_modules/.bin/vite'),'build','--mode','app','--outDir',str(ui),'--emptyOutDir'],cwd=web,check=True)
    check_web(ui)
    return ui


def build_electron(root):
    """Builds app/electron's main process, preload and preview addon into its dist/."""
    electron=root/'app/electron'
    subprocess.run(['npm','--prefix',str(electron),'ci','--ignore-scripts','--prefer-offline'],check=True)
    subprocess.run(['npm','run','build'],cwd=electron,check=True)


def signing_identity(root):
    """The identity the release signs with, which sign_bundle.sh gets as AAC_SIGN_IDENTITY: AAC_SIGN_IDENTITY, else the first
    line of the main checkout's .local/signing-identity, else ad hoc."""
    if os.environ.get('AAC_SIGN_IDENTITY'):return os.environ['AAC_SIGN_IDENTITY']
    common=Path(git(root,'rev-parse','--path-format=absolute','--git-common-dir'))
    try:return (common.parent/'.local/signing-identity').read_text(encoding='utf-8').splitlines()[0] or '-'
    except (OSError,IndexError):return '-'


def developer_id(identity):
    return identity.startswith('Developer ID Application:')


def default_build_version(now):
    """YYYYMMDD.<HHMMSS as an integer>: numbers without leading zeros, as package_windows.BUILD_VERSION needs, rising with now."""
    return now.strftime('%Y%m%d')+'.'+str(int(now.strftime('%H%M%S')))


VELOPACK_LOCK='app/packaging/velopack.lock.json'
# The staged app's CFBundleExecutable.
MAIN_EXE='AgenticComplex'


def prepare_vpk(cache,root=ROOT):
    """vpk at velopack.lock.json's version, installed by `dotnet tool install` into cache with the lock's osx-arm64 .NET SDK
    (its official archive, sha512 checked); each is kept while its version is there. Returns vpk's path and the environment
    it runs in: the SDK's and NuGet's homes and caches in cache, no telemetry."""
    lock=json.loads((Path(root)/VELOPACK_LOCK).read_text(encoding='utf-8'));sdk=lock['dotnet_sdk']['platforms']['osx-arm64']
    cache=Path(cache).resolve();home=cache/'home'
    dotnet=cache/f'dotnet-sdk-{sdk["version"]}-{sdk["platform"]}';tool=cache/f'vpk-{lock["version"]}'
    env=dict(DOTNET_ROOT=str(dotnet),DOTNET_CLI_HOME=str(home/'dotnet-home'),NUGET_PACKAGES=str(home/'nuget-packages'),
        NUGET_HTTP_CACHE_PATH=str(home/'nuget-http-cache'),NUGET_PLUGINS_CACHE_PATH=str(home/'nuget-plugins-cache'),
        DOTNET_CLI_TELEMETRY_OPTOUT='1',DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1',DOTNET_NOLOGO='1',
        # Else the SDK's first run adds the tools directory to the user's PATH and makes an HTTPS development certificate.
        DOTNET_ADD_GLOBAL_TOOLS_TO_PATH='false',DOTNET_GENERATE_ASPNET_CERTIFICATE='false')
    home.mkdir(parents=True,exist_ok=True)
    if not (dotnet/'sdk'/sdk['version']).is_dir():
        archive=home/sdk['archive'];hashed=hashlib.sha512()
        with urllib.request.urlopen(sdk['url'],timeout=60) as response,archive.open('wb') as out:
            while chunk:=response.read(4*1024*1024):hashed.update(chunk);out.write(chunk)
        if hashed.hexdigest()!=sdk['sha512']:archive.unlink();raise ValueError('dotnet_sdk_hash_mismatch: '+sdk['url'])
        partial=cache/(dotnet.name+'.partial')
        if partial.exists():shutil.rmtree(partial)
        partial.mkdir()
        subprocess.run(['tar','-xzf',str(archive),'-C',str(partial)],check=True)
        archive.unlink()
        if dotnet.exists():shutil.rmtree(dotnet)
        os.replace(partial,dotnet)
    if not (tool/'.store/vpk'/lock['version']).is_dir():
        if tool.exists():shutil.rmtree(tool)
        # NuGet reads only this config: nuget.org and no user or machine source.
        config=home/'nuget.config'
        config.write_text('<configuration><packageSources><clear /><add key="nuget.org" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>', encoding='utf-8')
        subprocess.run([str(dotnet/'dotnet'),'tool','install','vpk','--version',lock['version'],'--tool-path',str(tool),
            '--allow-roll-forward','--configfile',str(config)],env=os.environ|env,check=True)
    return tool/'vpk',env


def vpk_pack(vpk,env,app,releases,pack_id,version,identity,notary,channel,root=ROOT):
    """vpk pack of the signed app into releases on the update channel osx-arm64-<channel>: the full .nupkg, a delta .nupkg from the
    previous release's full one downloaded first, the Portable.zip and the feed files, no .pkg; returns the Portable.zip. vpk adds
    UpdateMac and sq.version to its copy of the app, so with a Developer ID identity it signs that copy (sign_bundle.sh signed
    everything inside) and, with notary, notarizes and staples it."""
    import publish_github
    publish_github.download_previous([str(vpk)],'osx-arm64-'+channel,releases,env)
    with tempfile.TemporaryDirectory(prefix='aac-vpk-') as temporary:
        # vpk takes entitlements only from a file named *.entitlements.
        entitlements=Path(temporary)/'main.entitlements'
        shutil.copyfile(Path(root)/'app/packaging/entitlements/main.plist',entitlements)
        signing=['--signAppIdentity',identity,'--signDisableDeep','--signEntitlements',str(entitlements)] if developer_id(identity) else []
        subprocess.run([str(vpk),'pack','--packId',pack_id,'--packVersion',version,'--packDir',str(app),'--mainExe',MAIN_EXE,
            '--packTitle',app.stem,'--runtime','osx-arm64','--outputDir',str(releases),'--channel','osx-arm64-'+channel,'--noInst',*signing,
            *(['--notaryProfile',notary] if notary else []),
            # No check for a newer vpk and no live console widgets in a build log.
            '--skip-updates','--legacyConsole'],env=os.environ|env,check=True)
    return Path(releases)/f'{pack_id}-osx-arm64-{channel}-Portable.zip'


# The DMG window (points) and its icon centres: the app left, the Applications link right, the background's arrow between.
DMG_WINDOW=(640,400);DMG_APP_AT=(160,180);DMG_LINK_AT=(480,180)
DMG_BACKGROUND=Path('app/packaging/dmg/background.tiff')


def dmg_alias(volume,name,target):
    """A version 2 alias record of target, a file on the HFS+ volume name mounted at volume, as Finder reads in a view's background."""
    rel=target.relative_to(volume);made=lambda path:int(path.stat().st_birthtime)+2082844800  # HFS dates count from 1904
    def utf16(s):u=s.encode('utf-16-be');return struct.pack('>H',len(u)//2)+u
    extras=[(0,target.parent.name.encode()),(1,struct.pack('>I',target.parent.stat().st_ino)),(2,':'.join([name,*rel.parts]).encode()),
        (14,utf16(target.name)),(15,utf16(name)),(18,('/'+rel.as_posix()).encode()),(19,('/Volumes/'+name).encode())]
    record=struct.pack('>4sHHh28pI2shI64pII4s4shhI2s10s',b'',0,2,0,name.encode(),made(volume),b'H+',0,target.parent.stat().st_ino,
        target.name.encode(),target.stat().st_ino,made(target),b'',b'',-1,-1,0,b'',b'')
    record+=b''.join(struct.pack('>hH',tag,len(data))+data+b'\0'*(len(data)%2) for tag,data in extras)+struct.pack('>hH',-1,0)
    return record[:4]+struct.pack('>H',len(record))+record[6:]


def dmg_ds_store(volume,name,app,picture):
    """The .DS_Store of the DMG window: one B-tree leaf in a buddy-allocated file, with the window, view and icon records."""
    w,h=DMG_WINDOW
    window=dict(WindowBounds=f'{{{{200, 120}}, {{{w}, {h}}}}}',ShowToolbar=False,ShowSidebar=False,ContainerShowSidebar=False,
        ShowStatusBar=False,ShowPathbar=False,ShowTabView=False,PreviewPaneVisibility=False,SidebarWidth=0)
    view=dict(viewOptionsVersion=1,backgroundType=2,backgroundImageAlias=dmg_alias(volume,name,picture),backgroundColorRed=1.0,
        backgroundColorGreen=1.0,backgroundColorBlue=1.0,arrangeBy='none',gridOffsetX=0.0,gridOffsetY=0.0,gridSpacing=100.0,
        iconSize=128.0,textSize=13.0,labelOnBottom=True,showIconPreview=True,showItemInfo=False,scrollPositionX=0.0,scrollPositionY=0.0)
    def blob(data):return b'blob'+struct.pack('>I',len(data))+data
    def at(x,y):return blob(struct.pack('>II',x,y)+b'\xff'*6+b'\0\0')
    records=sorted([('.','bwsp',blob(plistlib.dumps(window,fmt=plistlib.FMT_BINARY))),('.','icvp',blob(plistlib.dumps(view,fmt=plistlib.FMT_BINARY))),
        ('.','vSrn',b'long'+struct.pack('>I',1)),('.','vstl',b'typeicnv'),(app,'Iloc',at(*DMG_APP_AT)),('Applications','Iloc',at(*DMG_LINK_AT))],
        key=lambda r:(r[0].lower(),r[1]))
    def utf16(s):u=s.encode('utf-16-be');return struct.pack('>I',len(u)//2)+u
    node=struct.pack('>II',0,len(records))+b''.join(utf16(n)+code.encode()+data for n,code,data in records)
    # Addresses are offsets past the 4-byte file prefix; each block is aligned to its power-of-two size.
    HEADER,DSDB,INFO,NODE=0,32,2048,4096
    if len(node)>4096:raise ValueError('DMG window records exceed one .DS_Store node')
    used={HEADER:32,DSDB:32,INFO:2048,NODE:4096};free=[[] for _ in range(32)]
    def split(start,size):
        if not any(start<=a<start+size for a in used):free[size.bit_length()-1].append(start)
        elif used.get(start)!=size:split(start,size//2);split(start+size//2,size//2)
    split(0,1<<31)
    addresses=[INFO|11,DSDB|5,NODE|12]
    info=struct.pack('>II256I',len(addresses),0,*addresses,*[0]*(256-len(addresses)))+struct.pack('>IB4sI',1,4,b'DSDB',1)
    info+=b''.join(struct.pack(f'>I{len(f)}I',len(f),*f) for f in free)
    out=bytearray(4+NODE+4096)
    for start,data in ((-4,struct.pack('>I4sIII16s',1,b'Bud1',INFO,2048,INFO,b'')),(INFO,info),(DSDB,struct.pack('>5I',2,0,len(records),1,4096)),(NODE,node)):
        out[4+start:4+start+len(data)]=data
    return bytes(out)


def make_dmg(folder,app,dmg,background):
    """Image folder, holding app, as the compressed dmg whose window shows app left and the Applications link right over background."""
    folder=Path(folder);name=Path(app).stem
    os.symlink('/Applications',folder/'Applications')
    (folder/'.background').mkdir();shutil.copyfile(background,folder/'.background'/background.name)
    with tempfile.TemporaryDirectory(prefix='.dmg-rw-',dir=dmg.parent) as work:
        # The window layout is written on a read-write image, whose file ids the background alias names, then compressed.
        rw=str(Path(work)/'rw.dmg');mount=Path(work)/'mount'
        subprocess.run(['hdiutil','create','-volname',name,'-srcfolder',str(folder),'-fs','HFS+','-format','UDRW',rw],check=True)
        subprocess.run(['hdiutil','attach',rw,'-nobrowse','-noautoopen','-mountpoint',str(mount)],check=True)
        try:(mount/'.DS_Store').write_bytes(dmg_ds_store(mount,name,app,mount/'.background'/background.name))
        finally:subprocess.run(['hdiutil','detach',str(mount)],check=True)
        subprocess.run(['hdiutil','convert',rw,'-format','UDZO','-o',str(dmg)],check=True)


def build(args,root=ROOT):
    from harness_runtime import lock_hashes, prepare, validate_runtime
    profile_path=default_profile(root)
    profile_bytes=profile_path.read_bytes();profile=json.loads(profile_bytes)
    notary=None if args.skip_notarization else profile.get('notary_keychain_profile')
    # A profile's ui_art names the art directory; null or absent ships without UI art and without an app icon.
    art=None if profile.get('ui_art') is None else root/profile['ui_art']
    if art is not None and not (art/'art-manifest.json').is_file():raise ValueError('UI art missing: '+str(art)+'. Render it with tools/release/render_ui_art.py.')
    if art is not None and not (art/'brand/AppIcon.icns').is_file():raise ValueError('App icon missing: '+str(art/'brand/AppIcon.icns')+'. Render it with tools/release/render_ui_art.py.')
    # A profile's game_ui names the game UI art directory (the card table's art); without it the app ships without that art.
    game_ui=None if profile.get('game_ui') is None else root/profile['game_ui']
    # Its props names the card table's props package file (cardtable.acchar); without it the app ships without the table.
    props=None if profile.get('props') is None else root/profile['props']
    identity=signing_identity(root);signing=os.environ|dict(AAC_SIGN_IDENTITY=identity)
    if notary and not developer_id(identity):
        raise ValueError('Notarization requires a Developer ID Application: identity. Set AAC_SIGN_IDENTITY to the full certificate name.')
    state=release_guard(root)
    files,fingerprint=source_fingerprint.compute(root)
    if files.get(source_fingerprint.PROFILE_KEY)!=hashlib.sha256(profile_bytes).hexdigest():
        raise ValueError('Release profile differs from the fingerprinted profile; set '+PROFILE_ENV+'='+str(profile_path))
    gate=gate_error=None
    try:gate=gate_receipt.require(root,fingerprint,args.gate_receipt)
    except ValueError as e:
        if not args.check:raise
        gate_error=str(e)
    gated=dict(source_fingerprint=fingerprint,gate_receipt=str(gate[0]) if gate else None,
        gate_profile=gate[1]['profile'] if gate else None,gate_result=gate[1]['result'] if gate else None)
    stamp=datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    base=root/profile['output_root'];output=args.output or base/(stamp+'-'+state['head'][:8])
    if output.exists():raise ValueError('Release output already exists')
    runtime_key=hashlib.sha256(json.dumps(lock_hashes(root),sort_keys=True).encode()).hexdigest()[:16]
    harness=args.harness_runtime or root/'.local/cache/personal-agent-runtime'/runtime_key
    if args.check:
        ready=harness.exists()
        if ready:validate_runtime(harness,root)
        print(json.dumps(dict(checked=True,**state,layout='portable',output=str(output),
            personal_agent_runtime=str(harness),personal_agent_runtime_prepared=ready,
            **(dict(source_fingerprint=fingerprint,gate_receipt_error=gate_error) if gate_error else gated))))
        return int(gate_error is not None)
    # The Windows release's pack id and version, so that both platforms publish under one tag.
    import package_windows
    build_version=args.build_version or default_build_version(datetime.datetime.now())
    version=package_windows.release_version(profile.get('app_version') or package_windows.build_components.DEFAULT_APP_VERSION,build_version)
    # Removed when build() returns or raises.
    web=tempfile.TemporaryDirectory(prefix='aac-web-')
    ui=build_web(root,Path(web.name)/'ui')
    python=Path(subprocess.check_output(['bash',str(root/'tools/platform/agentd-python.sh')],text=True, encoding='utf-8', errors='replace').strip())
    # The app ships no characters: an empty directory is a library without characters to package_app.py.
    library=Path(web.name)/'library';library.mkdir()
    runtime=args.python_runtime or Path(subprocess.check_output([str(python),'-I','-c','import sys;print(sys.base_prefix)'],text=True, encoding='utf-8', errors='replace').strip())
    if args.harness_runtime:validate_runtime(harness,root,execute=True)
    else:prepare(harness,python,root)
    helper=root/'app/helpers/mac'
    # A public checkout has no renderer: its app runs text-only characters.
    renderer=root/source_fingerprint.RENDERER/'host'
    # The host package links the core's and host-common's prebuilt static libraries; swift build does not make them.
    if renderer.is_dir():
        for static in ('core','common'):subprocess.run(['bash',str(renderer.parent/static/'build.sh')],check=True)
    for package in [helper]+([renderer] if renderer.is_dir() else []):
        subprocess.run(['swift','build','-c','release','--package-path',str(package)],check=True)
    tools=tempfile.TemporaryDirectory(prefix='aac-fbx-')
    fbx_tool=Path(tools.name)/'fbx-motion';lzfse_lib=Path(tools.name)/'liblzfse-decode.dylib'
    native=root/'characters/agentic_complex_build/motion_import/native'
    subprocess.run(['bash',str(native/'build.sh'),str(fbx_tool)],check=True)
    # The LZFSE decoder library keys_v2 loads.
    subprocess.run(['bash',str(native/'build_lzfse.sh'),str(lzfse_lib)],check=True)
    # The model importer's image library and FBX reader.
    image_lib=Path(tools.name)/'libimage-decode.dylib';fbx_model_tool=Path(tools.name)/'fbx-model'
    native=root/'characters/agentic_complex_build/model_import/native'
    subprocess.run(['bash',str(native/'build.sh'),str(image_lib)],check=True)
    subprocess.run(['bash',str(native/'build_fbx.sh'),str(fbx_model_tool)],check=True)
    def binary_path(package):return Path(subprocess.check_output(['swift','build','-c','release','--package-path',str(package),'--show-bin-path'],text=True, encoding='utf-8', errors='replace').strip())
    import electron_runtime
    electron_app,electron=electron_runtime.prepare(root/'.local/cache/electron-runtime',root)
    build_electron(root)
    shell=['--electron-app',str(electron_app),'--electron-dir',str(root/'app/electron'),
        '--helper',str(binary_path(helper)/'ac-helper'),
        *(['--product-name',profile['product_name']] if profile.get('product_name') else []),
        *(['--app-version',profile['app_version']] if profile.get('app_version') else [])]
    command=[str(python),'-I',str(root/'tools/release/package_app.py'),
        '--library',str(library),'--output',str(output),*shell,
        *(['--host',str(binary_path(renderer)/'metal-avatar-host')] if renderer.is_dir() else []),
        '--python',str(runtime),'--harness-runtime',str(harness),'--web-dist',str(ui),'--fbx-tool',str(fbx_tool),'--lzfse-lib',str(lzfse_lib),
        '--image-lib',str(image_lib),'--fbx-model-tool',str(fbx_model_tool),*(['--ui-art',str(art)] if art else []),
        *(['--game-ui',str(game_ui)] if game_ui else []),*(['--props',str(props)] if props else []),'--build-version',build_version]
    # The packager signs the component payloads with sign_bundle.sh.
    subprocess.run(command,check=True,env=signing)
    if json.loads((output/'source-manifest.json').read_text(encoding='utf-8'))['fingerprint']!=fingerprint:raise ValueError('Packaged sources differ from the gated source fingerprint '+fingerprint)
    staged=json.loads((output/'staging-manifest.json').read_text(encoding='utf-8'));app=output/staged['app']
    sign_bundle=['bash',str(root/'tools/platform/sign_bundle.sh')]
    subprocess.run([*sign_bundle,str(app)],check=True,env=signing)
    vpk,vpk_env=prepare_vpk(root/'.local/cache/velopack',root)
    portable=vpk_pack(vpk,vpk_env,app,output/'releases',package_windows.PACK_ID,version,identity,notary,args.channel,root)
    # From here the app is the one vpk packed, which an update replaces: with UpdateMac and sq.version.
    shutil.rmtree(app)
    dmg=output/(app.stem+'.dmg')
    with tempfile.TemporaryDirectory(prefix='.dmg-',dir=output) as folder:
        subprocess.run(['ditto','-x','-k',str(portable),folder],check=True)
        # vpk signs only for a Developer ID; any other identity signs the unpacked app as before, without hardened runtime.
        if not developer_id(identity):subprocess.run([*sign_bundle,str(Path(folder)/app.name)],check=True,env=signing)
        # The window a user drags the app from also shows where it goes.
        make_dmg(folder,app.name,dmg,root/DMG_BACKGROUND)
        os.replace(Path(folder)/app.name,app)
    if developer_id(identity):subprocess.run(['codesign','--force','--timestamp','--sign',identity,str(dmg)],check=True)
    # Only a Developer ID signature can be notarized; the DMG's ticket is stapled before the inventory and the smoke.
    notarization=None
    if notary:
        import notarize
        try:notarization=notarize.notarize(dmg,notary)
        except notarize.NotarizationError as e:raise ValueError(str(e)) from e
    subprocess.run([str(python),'-I',str(root/'tools/release/inventory_app.py'),'--app',str(app),'--output',str(output/'bundle-manifest.json')],check=True)
    smoke_path=Path(web.name)/'artifact-smoke.json'
    subprocess.run([str(python),'-I',str(root/'tools/qa/artifact_smoke.py'),'--app',str(app),'--fingerprint',fingerprint,'--output',str(smoke_path)])
    smoke=json.loads(smoke_path.read_text(encoding='utf-8')) if smoke_path.is_file() else {}
    if smoke.get('result')!='PASS':raise ValueError('Artifact smoke failed: '+str(smoke.get('error') or 'no result in '+str(smoke_path)))
    smoke.pop('support_dir',None)
    smoke['app']=app.name
    (output/'artifact-smoke.json').write_text(json.dumps(smoke,indent=2)+'\n', encoding='utf-8')
    if gate:
        _,receipt=gate
        public={k:v for k,v in receipt.items() if k!='checkout'}
        for suite in public.get('suites',[]):
            for key in ('log','lines'):suite.pop(key,None)
            if suite.get('cached'):suite['cached'].pop('from_checkout',None)
        (output/gate_receipt.LATEST).write_text(json.dumps(public,indent=1)+'\n', encoding='utf-8')
        gated['gate_receipt']=gate_receipt.LATEST
    if sources_moved(state,source_state(root)):raise ValueError('Sources changed while building')
    (output/'release-receipt.json').write_text(json.dumps(dict(schema='endfield-canonical-release/v1',**state,
        layout='portable',app=app.name,dmg=dmg.name,distribution='portable',
        velopack=dict(pack_id=package_windows.PACK_ID,version=version,channel='osx-arm64-'+args.channel),
        electron_runtime={k:v for k,v in electron.items() if k!='files'},electron_fuses=staged['electron_fuses'],notarization=notarization,
        host=staged['host'],components=staged['components'],**gated,artifact_smoke=smoke),indent=2)+'\n', encoding='utf-8')
    print(json.dumps(dict(release_ready=True,app=str(app),dmg=str(dmg),**state)))


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    for name in ['output','python-runtime','harness-runtime']:p.add_argument('--'+name,type=Path)
    p.add_argument('--skip-notarization',action='store_true',help='Sign but do not notarize: for an app run on this Mac only')
    p.add_argument('--channel',choices=['stable','beta'],default='stable',help='The update channel: a beta build updates from beta and regular releases')
    p.add_argument('--print-profile',action='store_true',help='Print the path of the profile in use and exit')
    p.add_argument('--build-version');p.add_argument('--check',action='store_true')
    p.add_argument('--gate-receipt',type=Path,help='Gate receipt to release on; default: the newest valid one in .local/gate-receipts')
    args=p.parse_args()
    if args.print_profile:print(default_profile());raise SystemExit(0)
    try:sys.exit(build(args))
    except (ValueError,OSError,subprocess.CalledProcessError) as e:print('release: '+str(e),file=sys.stderr);raise SystemExit(2)
