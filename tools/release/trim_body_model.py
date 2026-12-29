"""Writes InstantHMR's body model without the mesh vertices none of its joints uses: python trim_body_model.py SOURCE DEST.

build_mocap_component.py runs it with requirements-onnx.lock. The joints come out the same; the output `vertices` is gone.
"""
import sys

import numpy as np
import onnx
from onnx import numpy_helper
from onnx.reference import ReferenceEvaluator


def trim(model):
    graph = model.graph
    [mesh] = [output for output in graph.output if output.name == 'vertices']
    count = mesh.type.tensor_type.shape.dim[1].dim_value
    constants = {node.output[0]: node.attribute[0].t for node in graph.node if node.op_type == 'Constant'}
    [picked] = [node.input[1] for node in graph.node if node.op_type == 'Gather' and node.input[0] == 'vertices']
    used = numpy_helper.to_array(constants[picked])
    for name, tensor in constants.items():
        array = numpy_helper.to_array(tensor)
        if name == picked:
            array = np.arange(len(used))
        elif array.ndim == 1 and count in array:  # a shape
            array = np.where(array == count, len(used), array)
        else:
            for axis, size in enumerate(array.shape):
                if size and size % count == 0:  # `each` entries in a row for every vertex
                    each = size // count
                    array = array.take((used[:, None] * each + np.arange(each)).ravel(), axis)
        tensor.CopyFrom(numpy_helper.from_array(array))
    graph.output.remove(mesh)
    del graph.value_info[:]
    [faces] = [prop for prop in model.metadata_props if prop.key == 'mesh_faces']
    model.metadata_props.remove(faces)


def joints(model):
    rng = np.random.default_rng(0)
    params = {'mhr_params': rng.normal(0, 0.4, (1, 204)), 'shape_params': rng.normal(0, 1, (1, 45))}
    return ReferenceEvaluator(model).run(['joints_3d'], {name: value.astype(np.float32) for name, value in params.items()})[0]


def main():
    source, dest = sys.argv[1:]
    model = onnx.load(source)
    whole = joints(model)
    trim(model)
    apart = np.linalg.norm(joints(model) - whole, axis=-1).max()
    if not apart < 1e-4:  # metres
        sys.exit(f'the trimmed body model puts a joint {apart * 1000:.2f} mm away')
    onnx.checker.check_model(model)
    onnx.save(model, dest)


if __name__ == '__main__':
    main()
