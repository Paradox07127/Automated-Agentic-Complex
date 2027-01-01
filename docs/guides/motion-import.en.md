# Importing external motion

[简体中文](motion-import.md) · [Documentation index](../README.en.md)

## Overview

The app imports BVH, glTF/GLB, VRMA and FBX motion into the current Operator with `agent/agentd/motion_tool.py import`; a VMD is a dance, which `agent/agentd/dance_tool.py` keeps in the dance library every Operator shares, outside the Operator packs. Every format of an Operator's motion goes through `motion_import.pipeline.import_file`, and the result is `endfield-motion-import/v1`.

In the app, import motion from Operator › Motions, or drop a `.vmd` (into the dance library) or a `.bvh` / `.vrma` (into the current Operator's motions) directly onto the desktop Operator.

## Desktop window motion

When the Operator walks on her own across the left or right edge of a regular window, she goes a short way behind it: the window hides the overlapping part and takes the pointer there, and if she goes further in she backs out by herself. A window dragged or lifted onto her does not cover her. Picking up the Operator and placing her in front of a window changes her depth. While **Window Interaction** is on (the default), the Operator on her own tries to sit on top of the window that covers her: she fades out where she stands and fades in seated on its top, with no movement between. This needs locomotion and a window-top seat in the Operator pack, an exposed top edge and room above it. Once seated she moves with the window, the window top holds her up, and the furniture prop of the seated pose is hidden. When she leaves the top, or the window closes or is minimized, she falls to the ground. Typing, dragging the Operator or a change of window scene gives up the chance.

With it on, also drop the Operator at an exposed side of a regular window to trigger a short push; she winds up first. macOS requires Accessibility access. When the window has moved, changed identity or already reached the edge of the work area, the helper drops the stale push.

For Operator-specific performances, share semantic torso, head, arm and leg slots across rigs. Keep each Operator's idle and seated poses. Mark preparation, contact, exertion, hold and recovery in an authored take. Check the contact frames against actual height and reach, then preview on Operators with short arms, long sleeves and bulky equipment. An existing clip with an entry, loop and exit can supply an Operator-specific version. Imported or generated takes can fill gaps after review. Window geometry and pointer ownership are resolved at runtime.

### Falling and landing

A drop after a drag and leaving a window top share one set of clips. The Operator pack names them in `roles` of `animation/motion-bindings.json`: `lift_start` is the loop while she hangs and falls, `land_start` is the landing; `lift_end` must be given with `lift_start` and closes the drop when there is no `land_start`. With `land_heavy` (a heavy landing) and, if you have one, `land_block` (the heaviest) she lands by the height she fell: the higher, the deeper she crouches and the longer she takes to stand up, with these clips mixed for the heights between; the speed of a throw downward counts as height. The landing starts in the frame she touches the ground, without waiting for the loop to end, and blends in over its own time. An Operator without a landing goes straight back to idle. Neither clip is a candidate for idle motion or conversation gestures.

### Giving Operators distinct window interactions

For a peek, establish which side of the window is exposed and how much of the body should appear. Dedicated start, loop and end peek clips in an Operator pack keep the Operator's personality and can serve as a reference for custom performances. The shared procedural pose leans the spine and head toward the exposed side while the feet stay planted. An Operator can glance first or hesitate before pulling back. The timing of the shoulders, neck and hold gives each performance a different feel.

For holding an edge and pushing, block the rhythm on a reference humanoid, then retarget to each Operator. Mark which hand touches the rim, which foot bears weight and when each contact releases. Check a short-armed Operator and Operators with long sleeves or weapons against the same rim. External clips can supply reference for weight transfer and exertion. Check their terms before distributing them in a product.

The existing Kimodo service accepts a prompt and timed ground-plane root paths. It can generate offline variants for reaching, exertion and release, but takes no target for a hand or a foot. Precise palm and finger contact requires authored grips, wrist constraints and a check on each Operator. [Kimodo motion constraints](https://research.nvidia.com/labs/sil/projects/kimodo/docs/key_concepts/constraints.html)

## MMD project import in the app

The whole package of an MMD song (a folder, a ZIP or several selected files) can be imported into the shared dance library at once; it may hold several body motions, lip-sync VMDs, several cameras, several audio tracks, lyrics and stage models (PMX, "Stage" on the page):

- `dance_tool.py scan` sorts the files first: a VMD with bone keys is a body (with camera keys too it is also listed as a camera, chosen when no camera file fits), one with only camera keys a camera, one with only keys of morphs or of the eye bones (両目, 左目, 右目) a lip-sync (face) VMD; one that moves only a prop (an umbrella, a ball, a microphone) is no dancer and is ignored; audio goes by suffix, a PMX as the point on stages says, lyrics as the point on them says, and the rest is listed as ignored. A folder is walked recursively, skipping hidden entries and `__MACOSX`; a ZIP is extracted into a temporary folder.
- Each body is labelled by the part of its file name that differs from the other bodies' (`…_SampleDancerA_v1.1[f-19].vmd` and `…_SampleDancerB_v1.1[f-19].vmd` become `SampleDancerA` and `SampleDancerB`).
- A trailing `[fN]` on a body VMD's stem (such as `[f-19]` or `[f4930]`) places the motion at frame N of the song (30 fps), so the music offset defaults to N / 30 seconds. It may be negative: the music then starts after that many seconds of silence.
- When the selection holds several songs, the scan sorts the files into songs by folder (`motion/mmd_songs.py`), each with its own bodies, lip sync, cameras, audio and default choices; a ZIP inside counts as a folder.
- By default the longest body is chosen. Each dancer has media of her own: a camera of about her length, audio (see the next point), the lip-sync VMD whose name says it is hers (or the only one) and her own music offset; the page lets you change each. Several lip-sync files may be chosen: each is laid over those before it, and the import makes one of them.
- Audio files are told apart by their names as a whole song, an accompaniment or a vocal (`TRACKS` in `motion/zip_import.py`). An accompaniment and a vocal are chosen together: each dancer gets the vocal whose name says it is hers, else one that names no dancer, and a single vocal goes to all; otherwise a whole song comes first, then an accompaniment, and a vocal last.
- Stages: a PMX with a humanoid's bones is a character model and is ignored; every other PMX is listed in `stages`. When exactly one of them is large enough (at least 4 m wide and deep) it is chosen, otherwise the user chooses. Its pictures are found anywhere in the picked folder or ZIP and do not count as unused files; for a PMX picked by itself they are looked for only in its own folder. `dance_tool.py stages --source <PMX, folder or ZIP>` lists the stages in something picked by itself; the page's folder icon uses it.
- Lyrics: `agent/agentd/motion/lyrics.py` reads LRC (by line, or the enhanced form with `<mm:ss>` before each word) and SRT into one JSON form: the start and end of each line in seconds, its rows of text and, where the file has them, the start and end of each word. Lines that start less than 0.1 s apart become the rows of one (an original and its translation); other lines that overlap show together, the later one below. The `[offset:]` of an LRC file counts. An ASS/SSA file stays as it is, in UTF-8; the fonts its words use (named by styles, `\fn` and `\r`) are looked up by the names inside the font files, first in the folder of the lyrics, the folders in it and a folder beside it with "font" in its name, then in the font folders of the system. A file may be UTF-8, UTF-16, Shift_JIS or GB18030. One without a line of text with a time is ignored. A song's only lyrics file is chosen; of several, the one with the name of the music or the motion, or one close to it; else the user chooses.
- The page imports in batches with `dance_tool.py import --plan <file>`: it checks the files and keeps one copy, the VMDs compressed and the music and the vocal as they are, a stage's PMX and pictures as one ZIP that all the dances using it share, and the lyrics as the JSON above or the ASS text, with one copy of each font it uses; it bakes nothing and touches no Operator pack. One that fails leaves the others, and the result lists each dance. A dance whose stage cannot be read is still imported, and `stage_error` in its result says why; pictures of a stage that are missing or cannot be read are listed in `stage_left_out`, which the page shows, also when `media` changes the stage; fonts the lyrics use that are nowhere are listed in `fonts_missing` and shown too, except for an ASS file with its own `[Fonts]`.
- The library is `<character library>/mmd-library/`: `index.json` lists the songs, `sources/` holds the source files, `cache/<dance id>/` the baked results.
- `dance_tool.py bake` bakes a dance for an Operator's skeleton. After an import the shell bakes the new dances in the background, one at a time, for the Operator on the desktop; any other is baked when it is first played. It writes `body.json`, `body.keys`, `face.json` with lip sync and `camera.json` with a camera, whose keys without perspective are shown in perspective; every Operator shares one `music.wav`, which has a separate vocal mixed in at its own offset and volume, the whole mix lowered only when its peak would clip; the renderers play this one file. With a stage it writes `stage.acstage`, made again from the library when it is missing; when that fails the dance still plays, the preview's `loaded` event says so in `stage_error`, and the page shows it on the preview. The shell passes that folder to the renderer as `dance` of `play_action`. The queue also bakes its next dance ahead. A changed Operator pack is baked for again; a dance that cannot be baked is recorded in `failed.json`.
- A foot is held only while it stands: from its landing it goes as the source's does, and within 0.2 s of lifting it is back in the retargeted pose. Twist and corrective bones follow the body the way they do in the character's own motions, and so do skirts and other hanging cloth, which the cloth simulation then moves on (what was learnt lies in `mmd-library/fits/` and is learnt again when deleted); arms take the twist of the VMD. Only the keys the motion needs are kept (within 0.05° and 0.05 mm), in a packed EFKEY002.
- Over the "Dance Cache Limit" of the settings, the dances not played for longest go first.
- `dance_tool.py media` gives a song other music, another vocal, another stage or other lyrics, changes the offsets and the vocal's volume, or says whether the lyrics show: it makes only `music.wav` or `stage.acstage` again, nothing for the lyrics, without baking, and keeps the id. A song that gets its first music, or loses it, is baked again when it is next played.
- Second 0 of the lyrics is the start of the music file: the offset of the music moves the lyrics with it, and their own offset is added. The pages show them by the progress the renderer reports, at the foot of the picture in the preview and, on the desktop, at the foot of her screen above the place of the player bar (`stack.html#/dance`); between two reports their clock goes on by itself. Lyrics with word times fill each word as it is sung. JASSUB (libass) draws an ASS/SSA file frame by frame over the whole preview or, on the desktop, over her whole screen, for which the window grows; the file and its fonts come from `agentic-complex-ui://app/dance-lyrics/`, and HarmonyOS Sans SC stands in for a font that is nowhere.
- Limits: a ZIP file is at most 512 MiB and holds at most 2000 files, 1 GiB unpacked; a folder holds at most 10,000 files.

## Formats

`detect` in `motion_import/formats.py` decides the format, checking the content first and the suffix last:

1. A `Vocaloid Motion Data` header → `vmd`; an `EFGEN001` header → `generated`;
2. A GLB 2 with the `glTF` header → `vrma` when it uses the `VRMC_vrm_animation` extension, else `gltf`;
3. `PK\x03\x04` → `zip`; `Kaydara FBX Binary` → `fbx`;
4. Text starting with `HIERARCHY` → `bvh`; starting with `; FBX` → `fbx`;
5. JSON starting with `{` that has `asset` → `vrma` or `gltf` (as in 2);
6. Otherwise by suffix: `.vmd`, `.bvh`, `.glb`/`.gltf`, `.vrma`, `.fbx`, `.zip`.

- `vmd`, `bvh`, `gltf`, `vrma`, `fbx` and `generated` can be imported.
- `fbx` is read by `fbx-tool`. The app ships this tool; in a source checkout, `build.sh` or `build.bat` in `characters/agentic_complex_build/motion_import/native/` builds it at first use (macOS needs clang, Windows a Visual Studio with the C++ x64 tools).
- `zip` is recognized but not imported (`unsupported_format: zip`). On the app side, `agent/agentd/motion/zip_import.py` unpacks ZIP files.
- `generated` is a motion the Operator generated and played: `EFGEN001`, a u32 little-endian length n, n bytes of the UTF-8 clip document (`metal-actor-clip-v1`), then its EFKEY001 keys. Its curves already drive the Operator's native skeleton, so it is installed as it is (`retarget: "generated"`); the clip keeps the generated `curve_provenance.kind`, which the motion graph reads as a generated clip. When you click **Add to Library** on a favorited motion under Operator › Generate, agentd's `POST /motions/library/<id>/table` writes it to such a file and imports it.
- VMD is retargeted by `import_vmd.bake_dance`. Other formats are first read into a `MotionTake` on the canonical joints, resampled to 30 fps, then baked by `motion_import/bake.py` onto the Operator's native skeleton by bone direction (`retarget: "humanoid-bone-direction"`).

## Retargeting

- Source bones are mapped to canonical joints by name (`take.CANONICAL`, including `HandTip`). Unrecognized bones go into `unmapped`. A missing required bone, such as a leg, fails with `unmapped_skeleton: <canonical name>`.
- Neutral pose: for BVH, the OFFSET hierarchy with all channels at 0 (identity global rotations); for glTF and VRMA, each node's default TRS (the VRMA extension requires it to be the VRM T-pose). Rotations are global rotations relative to the neutral pose.
- No unit guessing and no axis conversion: the source's length unit and up axis are kept as they are. Baking uses only bone directions and relative rotations, so the same motion in centimetres or metres, Y-up or Z-up, bakes to the same pose.
- Missing joints are synthesized from the neutral pose, independent of units: a missing `Shoulder` is the midpoint of `Chest` and `Arm`; a missing `HandTip` is `Hand + 0.4×(Hand − ForeArm)`; a missing `ToeBase` extends 0.12 of the leg length forward along the facing direction. When `Neck1` is missing, VRM lacks `chest`, or Hips connects straight to the neck, the spine and neck are filled in on the Hips→Head line by `humanoid_map.SPINE_HEIGHTS`, taking the rotation of the real bone below. Missing limbs, Hips or Head still fail with `unmapped_skeleton`.
- Ground contact is judged in the target skeleton's space (metres, Y up), then the feet are locked.
- A mirrored node in glTF (negative determinant) fails with `bad_source: mirrored_node`.

## Limits and coverage

Limits:

- One motion, music track or face clip is at most 360 seconds (`MAX_SECONDS` in `motion_import/take.py`, which the dance library also checks a VMD against); imports are 30 fps.
- A ZIP file is at most 512 MiB and holds at most 2000 files, 1 GiB unpacked; a folder holds at most 10,000 files.
- File size: VMD and BVH 64 MiB, glTF/GLB/VRMA 256 MiB, background music 256 MiB.
- Samples: for BVH and glTF, frames × joints/nodes is at most 4,000,000; glTF morph weights, sampled at 30 fps, take at most 256 MB; BVH has at most 512 joints.

Coverage:

- Body and root motion: imported for every importable format.
- Fingers: VMD fingers are retargeted (`fingers: "retargeted"`). Other formats retarget fingers too when the finger bones map; otherwise they stay at rest (`fingers: "rest"`, warning `fingers_rest`).
- Expressions: VMD expressions (the body VMD's own and a lip-sync VMD's) are baked with the dance. VRMA expressions and glTF morph weights go into `tracks.face`: `mmd/expression-names.json` maps VRM's preset expressions (happy, angry, sad, relaxed, surprised, aa/ih/ou/ee/oh, blink) and the morph names of VRoid and ARKit onto the Operator's face, and MMD morph names are known as well. `source.expressions` lists every name in the file; those that match nothing are in `tracks.face.unmapped`, with the warning `expressions_not_applied`; so are lookLeft/Right/Up/Down, because her own gaze decides where the eyes look.
- Camera: only a dance has one (a camera VMD); other formats import no camera.
- VRMA `lookAt` is ignored; VRMA translation channels other than hips, and all scale channels, are ignored (`translation_ignored`, `scale_ignored`).

## VMD import

### Music sync

- `--bgm` is decoded to stereo 48 kHz 16-bit PCM: on macOS by the system's `/usr/bin/afconvert`; on Windows by `music-decode.exe` (the system's Media Foundation), which comes from the same place as `fbx-tool`. Media Foundation reads no AIFF, so on Windows an `.aif`/`.aiff` (PCM, or uncompressed AIFF-C `NONE`/`sowt`) is first turned into a WAV in Python; a Windows N edition needs the Media Feature Pack installed. By default the music plays from its beginning; `--bgm-start` sets the track start (the second of the source audio that motion frame 0 plays with; a negative value pads that much silence first). The track is cut to the motion length, a shortfall is padded with silence, and the padded frame count is recorded in the report.
- The music starts once the first real Metal committed frame of that play is confirmed. Animation time follows the source sample position consumed by `AVAudioPlayerNode`; when the Operator view is hidden or paused, both freeze and then resume. A looping play restarts the track from zero; when the motion is replaced or stopped, the old track stops.
- This clock is the render progress of the source audio; the display, the audio device and the speakers each add latency, so it is not an acoustic or end-to-end sync accuracy.

### Coverage and limits

- Supported: VMD 0002 body, root motion, Bezier interpolation, fingers, twist and standard foot/toe IK, and the semi-standard bones 腰, 肩P, 足D, ひざD and 足首D. The bones of the original model's own hair and clothes are not used: hers move by physics. Retargeting reads the project's own standard MMD control skeleton as the source, so a motion made for a model of other proportions can look off.
- Expressions and gaze: when the VMD has morphs or turns the eye bones, and the Operator pack has `original-face-controls.json` (`endfield-original-face-controls-v2`) and `emotion-lipsync.json`, `import_vmd.py` uses `mmd/morph.py` to write the mappable morphs and the turns of the eyes to `face.json`, which the host plays with the dance. The gaze of a lip-sync VMD is laid over the body VMD's. 照れ, 頬染め and the like are her blush, for a character whose face material binds an `_EmotionMap` texture. A `mmd-morph-map.json` in the package overrides the default mapping.
- Camera: with a camera VMD, `import_vmd.py` writes `camera.json`; the host frames by it in the stage box only with `set_render.camera.track` set to `stage`.
- Stage: `python3 -I characters/build.py import_stage <PMX, folder or ZIP> --output <song folder>/stage.acstage` writes a stage model (PMX) and its pictures as one file. The renderer host draws it behind her in that song's dances: always in the preview, and on the desktop only while the dance has the whole screen. `to_rig` in `dance.json` gives it the scale of the dance, and her feet stand on the stage's floor (y = 0). The stage is drawn at rest, with diffuse colours and pictures, transparency and two-sided faces, and no lighting; her shadow falls on it.
- MME `.fx` effects, `.x` and `.vac` accessories, a stage's own motion and lights are not read, and there is no full MMD physics. A material whose picture is a DDS or WebP file keeps its plain colour, and `left_out` in the command's output lists it.
- Portrait framing keeps the Operator's original composition; large sideways moves or stretches can leave the frame.

## Structures

The import result `endfield-motion-import/v1` is built in `motion_import/take.py`.
