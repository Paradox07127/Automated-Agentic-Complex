/* fbx-model: the skinned meshes of an FBX file as a glTF document and its buffer, read with ufbx.
 *
 *   fbx-model <source> <document.json> <buffer.bin>
 *
 * Metres, Y up, in the pose the nodes have in the file. What differs from glTF: images may be named by the file's own `uri`
 * path; a skin's `space` is the column-major matrix from its mesh to the world in the bind pose; a material's `metalness` and
 * `roughness` are the images of maps of their own, and `plain` says it is of FBX's own shading model, which has neither.
 * A failure prints {"error":reason,"detail":text} on stderr and exits 2. It exits 3 when stdin ends: its parent is gone.
 */
#include "ufbx.h"

#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#ifdef _WIN32
#include <io.h>
#include <process.h>
#else
#include <pthread.h>
#include <unistd.h>
#endif

#define MAX_BYTES (1024.0 * 1024 * 1024)
#define MAX_MEMORY ((size_t)2048 * 1024 * 1024)
#define MAX_NODES 65535
#define MAX_VERTICES 4000000
#define MAX_TRIANGLES 4000000
#define MAX_OUTPUT ((size_t)1024 * 1024 * 1024)

typedef struct {
	char *data;
	size_t length, capacity;
} text;

typedef struct {
	float position[3], normal[3], uv[2];
	uint32_t vertex;
} corner;

static FILE *bin;
static size_t written, vertices, triangles;
static int accessor_count, view_count, skin_count, mesh_count;
static text accessors, views, skins, meshes, nodes, materials, images, textures;

static void fail(const char *reason, const char *detail)
{
	fprintf(stderr, "{\"error\":\"%s\",\"detail\":\"", reason);
	for (; *detail; detail++) {
		if (*detail == '"' || *detail == '\\') fputc('\\', stderr);
		fputc((unsigned char)*detail < 0x20 ? ' ' : *detail, stderr);
	}
	fputs("\"}\n", stderr);
	exit(2);
}

static void *room(size_t count, size_t size)
{
	void *data = calloc(count ? count : 1, size);
	if (!data) fail("too_large", "memory");
	return data;
}

static void add(text *t, const char *format, ...)
{
	va_list args;
	int size;
	va_start(args, format);
	size = vsnprintf(NULL, 0, format, args);
	va_end(args);
	if (t->length + size + 1 > t->capacity) {
		t->capacity = (t->length + size + 1) * 2;
		t->data = realloc(t->data, t->capacity);
		if (!t->data) fail("too_large", "memory");
	}
	va_start(args, format);
	vsnprintf(t->data + t->length, size + 1, format, args);
	va_end(args);
	t->length += size;
}

static void add_string(text *t, ufbx_string s)
{
	size_t i;
	add(t, "\"");
	for (i = 0; i < s.length; i++) {
		unsigned char c = (unsigned char)s.data[i];
		if (c == '"' || c == '\\') add(t, "\\%c", c);
		else if (c < 0x20) add(t, "\\u%04x", c);
		else add(t, "%c", c);
	}
	add(t, "\"");
}

static double number(ufbx_real value)
{
	return isfinite(value) ? (double)value : 0.0;
}

static void add_matrix(text *t, ufbx_matrix m)
{
	int c;
	for (c = 0; c < 4; c++)
		add(t, "%s%.9g,%.9g,%.9g,%d", c ? "," : "[", number(m.cols[c].x), number(m.cols[c].y), number(m.cols[c].z), c == 3);
	add(t, "]");
}

static int add_view(const void *data, size_t size)
{
	static const char zero[4];
	size_t pad = (4 - size % 4) % 4;
	if (size > MAX_OUTPUT - written) fail("too_large", "output");
	if (fwrite(data, 1, size, bin) != size || fwrite(zero, 1, pad, bin) != pad) fail("write", "buffer");
	add(&views, "%s{\"buffer\":0,\"byteOffset\":%zu,\"byteLength\":%zu}", view_count ? "," : "", written, size);
	written += size + pad;
	return view_count++;
}

/* type: glTF's component type and element type. */
static int add_accessor(const void *data, size_t size, size_t count, int component, const char *type)
{
	int view = add_view(data, size);
	add(&accessors, "%s{\"bufferView\":%d,\"componentType\":%d,\"count\":%zu,\"type\":\"%s\"}", accessor_count ? "," : "", view, component, count, type);
	return accessor_count++;
}

static int is_plain(const ufbx_material *m)
{
	return m->shader_type == UFBX_SHADER_FBX_LAMBERT || m->shader_type == UFBX_SHADER_FBX_PHONG;
}

/* The index of the image file a texture shows, -1 for none. */
static int image_of(const ufbx_texture *t)
{
	if (t && t->file_textures.count) t = t->file_textures.data[0];
	return t && t->has_file ? (int)t->file_index : -1;
}

static int names(const ufbx_scene *scene, int image, const char *word)
{
	ufbx_string name = scene->texture_files.data[image].filename;
	size_t i, k, n = strlen(word);
	for (i = 0; i + n <= name.length; i++) {
		for (k = 0; k < n && (name.data[i + k] | 0x20) == word[k]; k++) {}
		if (k == n) return 1;
	}
	return 0;
}

static void write_materials(const ufbx_scene *scene)
{
	size_t i;
	for (i = 0; i < scene->materials.count; i++) {
		const ufbx_material *m = scene->materials.data[i];
		int color = image_of(m->pbr.base_color.texture), normal = image_of(m->pbr.normal_map.texture), glow = image_of(m->pbr.emission_color.texture);
		int metal = image_of(m->pbr.metalness.texture), rough = image_of(m->pbr.roughness.texture), plain = is_plain(m);
		ufbx_vec3 base = m->pbr.base_color.value_vec3, light = m->pbr.emission_color.value_vec3;
		double share = number(m->pbr.base_factor.value_real), power = number(m->pbr.emission_factor.value_real), alpha = m->pbr.opacity.has_value ? number(m->pbr.opacity.value_real) : 1;
		int holes = m->pbr.opacity.texture || m->fbx.transparency_factor.texture || m->fbx.transparency_color.texture;
		if (normal < 0) normal = image_of(m->fbx.normal_map.texture);
		if (metal < 0) metal = image_of(m->fbx.reflection_factor.texture);
		if (rough < 0) rough = image_of(m->fbx.specular_exponent.texture);
		/* In FBX's own model these places hold a reflection and a shininess unless the file's name says otherwise. */
		if (plain && metal >= 0 && !names(scene, metal, "metal")) metal = -1;
		if (plain && rough >= 0 && !names(scene, rough, "rough")) rough = -1;
		/* Files name an opacity of 0 for materials that are drawn. */
		if (alpha <= 0 || alpha > 1) alpha = 1;
		/* A texture takes the place of the colour. */
		if (color >= 0) base.x = base.y = base.z = share = 1;
		add(&materials, "%s{\"name\":", i ? "," : "");
		add_string(&materials, m->name);
		add(&materials, ",\"doubleSided\":true,\"plain\":%s,\"alphaMode\":\"%s\",\"pbrMetallicRoughness\":{\"baseColorFactor\":[%.9g,%.9g,%.9g,%.9g],\"metallicFactor\":%.9g,\"roughnessFactor\":%.9g",
		    plain && metal < 0 && rough < 0 ? "true" : "false", alpha < 1 ? "BLEND" : holes && color >= 0 ? "MASK" : "OPAQUE", number(base.x) * share, number(base.y) * share, number(base.z) * share,
		    alpha, metal >= 0 ? 1 : number(m->pbr.metalness.value_real), rough >= 0 ? 1 : number(m->pbr.roughness.value_real));
		if (color >= 0) add(&materials, ",\"baseColorTexture\":{\"index\":%d}", color);
		add(&materials, "}");
		if (normal >= 0) add(&materials, ",\"normalTexture\":{\"index\":%d}", normal);
		if (glow >= 0 && power > 0) light.x = light.y = light.z = 1, add(&materials, ",\"emissiveTexture\":{\"index\":%d}", glow);
		add(&materials, ",\"emissiveFactor\":[%.9g,%.9g,%.9g]", number(light.x) * power, number(light.y) * power, number(light.z) * power);
		if (metal >= 0) add(&materials, ",\"metalness\":%d", metal);
		if (rough >= 0) add(&materials, ",\"roughness\":%d", rough);
		add(&materials, "}");
	}
	for (i = 0; i < scene->texture_files.count; i++) {
		const ufbx_texture_file *f = &scene->texture_files.data[i];
		ufbx_string name = f->relative_filename.length ? f->relative_filename : f->absolute_filename.length ? f->absolute_filename : f->filename;
		add(&textures, "%s{\"source\":%zu}", i ? "," : "", i);
		add(&images, "%s{\"name\":", i ? "," : "");
		add_string(&images, name);
		if (f->content.size) add(&images, ",\"bufferView\":%d}", add_view(f->content.data, f->content.size));
		else {
			add(&images, ",\"uri\":");
			add_string(&images, name);
			add(&images, "}");
		}
	}
}

/* The skin's index. */
static int write_skin(const ufbx_skin_deformer *skin)
{
	size_t i, count = skin->clusters.count;
	float *inverse = room(count, 16 * sizeof(float));
	add(&skins, "%s{\"joints\":[", skin_count ? "," : "");
	for (i = 0; i < count; i++) {
		const ufbx_skin_cluster *c = skin->clusters.data[i];
		int k;
		add(&skins, "%s%u", i ? "," : "", c->bone_node->typed_id);
		for (k = 0; k < 16; k++) inverse[i * 16 + k] = k % 4 < 3 ? (float)c->geometry_to_bone.v[k / 4 * 3 + k % 4] : (float)(k == 15);
	}
	add(&skins, "],\"inverseBindMatrices\":%d,\"space\":", add_accessor(inverse, count * 16 * sizeof(float), count, 5126, "MAT4"));
	add_matrix(&skins, ufbx_matrix_mul(&skin->clusters.data[0]->bind_to_world, &skin->clusters.data[0]->geometry_to_bone));
	add(&skins, "}");
	free(inverse);
	return skin_count++;
}

static void copy(float *out, ufbx_vec3 v)
{
	out[0] = (float)v.x, out[1] = (float)v.y, out[2] = (float)v.z;
}

/* A shape key's moves of the count corners of a part; scratch: three zeros a vertex of the mesh. */
static void write_target(const ufbx_mesh *mesh, const ufbx_blend_shape *shape, const ufbx_matrix *place, const corner *corners, size_t count, float *scratch)
{
	uint32_t *at = room(count, sizeof(uint32_t));
	float *moves = room(count, 3 * sizeof(float));
	size_t i, used = 0, offsets = shape ? shape->num_offsets : 0;
	/* A file may name vertices the mesh does not have. */
	for (i = 0; i < offsets; i++)
		if (shape->offset_vertices.data[i] < mesh->num_vertices)
			copy(scratch + 3 * (size_t)shape->offset_vertices.data[i], ufbx_transform_direction(place, shape->position_offsets.data[i]));
	for (i = 0; i < count; i++) {
		const float *move = scratch + 3 * (size_t)corners[i].vertex;
		if (move[0] == 0 && move[1] == 0 && move[2] == 0) continue;
		at[used] = (uint32_t)i;
		memcpy(moves + 3 * used++, move, 3 * sizeof(float));
	}
	for (i = 0; i < offsets; i++)
		if (shape->offset_vertices.data[i] < mesh->num_vertices) memset(scratch + 3 * (size_t)shape->offset_vertices.data[i], 0, 3 * sizeof(float));
	if (used) {
		int first = add_view(at, used * sizeof(uint32_t)), second = add_view(moves, used * 3 * sizeof(float));
		add(&accessors, "%s{\"componentType\":5126,\"count\":%zu,\"type\":\"VEC3\",\"sparse\":{\"count\":%zu,\"indices\":{\"bufferView\":%d,\"componentType\":5125},\"values\":{\"bufferView\":%d}}}",
		    accessor_count ? "," : "", count, used, first, second);
	} else add(&accessors, "%s{\"componentType\":5126,\"count\":%zu,\"type\":\"VEC3\"}", accessor_count ? "," : "", count);
	free(at);
	free(moves);
	add(&meshes, "%d", accessor_count++);
}

static void write_weights(const ufbx_skin_deformer *skin, const corner *corners, size_t count)
{
	uint16_t *joints = room(count, 4 * sizeof(uint16_t));
	float *weights = room(count, 4 * sizeof(float));
	size_t i, k;
	for (i = 0; i < count; i++) {
		const ufbx_skin_vertex *v;
		if (corners[i].vertex >= skin->vertices.count) continue;
		v = &skin->vertices.data[corners[i].vertex];
		/* The largest come first. */
		for (k = 0; k < 4 && k < v->num_weights; k++) {
			joints[i * 4 + k] = (uint16_t)skin->weights.data[v->weight_begin + k].cluster_index;
			weights[i * 4 + k] = (float)skin->weights.data[v->weight_begin + k].weight;
		}
	}
	add(&meshes, ",\"JOINTS_0\":%d", add_accessor(joints, count * 4 * sizeof(uint16_t), count, 5123, "VEC4"));
	add(&meshes, ",\"WEIGHTS_0\":%d", add_accessor(weights, count * 4 * sizeof(float), count, 5126, "VEC4"));
	free(joints);
	free(weights);
}

/* Writes the triangles of one material as a primitive. */
static void write_part(const ufbx_node *node, const ufbx_mesh *mesh, const ufbx_mesh_part *part, const ufbx_skin_deformer *skin, const ufbx_matrix *place, float *scratch)
{
	size_t total = part->num_triangles * 3, at = 0, i, k, count, d, n;
	corner *corners = room(total, sizeof(corner));
	uint32_t *indices = room(total, sizeof(uint32_t)), *face = room(mesh->max_face_triangles * 3, sizeof(uint32_t));
	float *column = NULL;
	ufbx_vertex_stream stream = { 0 };
	ufbx_error error;
	ufbx_matrix turn = ufbx_matrix_for_normals(place);
	const ufbx_material_list *own = node->materials.count ? &node->materials : &mesh->materials;

	for (i = 0; i < part->num_faces; i++) {
		size_t size = 3 * (size_t)ufbx_triangulate_face(face, mesh->max_face_triangles * 3, mesh, mesh->faces.data[part->face_indices.data[i]]);
		for (k = 0; k < size && at < total; k++) {
			corner *c = &corners[at++];
			c->vertex = mesh->vertex_indices.data[face[k]];
			copy(c->position, ufbx_transform_position(place, ufbx_get_vertex_vec3(&mesh->vertex_position, face[k])));
			copy(c->normal, ufbx_transform_direction(&turn, ufbx_get_vertex_vec3(&mesh->vertex_normal, face[k])));
			if (mesh->vertex_uv.exists) {
				ufbx_vec2 uv = ufbx_get_vertex_vec2(&mesh->vertex_uv, face[k]);
				c->uv[0] = (float)uv.x, c->uv[1] = 1 - (float)uv.y;
			}
		}
	}
	if (at != total) fail("fbx", "triangles");
	stream.data = corners;
	stream.vertex_count = total;
	stream.vertex_size = sizeof(corner);
	count = ufbx_generate_indices(&stream, 1, indices, total, NULL, &error);
	if (!count) fail("fbx", error.description.data);
	vertices += count;
	triangles += total / 3;
	if (vertices > MAX_VERTICES || triangles > MAX_TRIANGLES) fail("too_large", "geometry");

	column = room(count, 3 * sizeof(float));
#define COLUMN(field, width, name, type) \
	for (i = 0; i < count; i++) memcpy(column + i * width, corners[i].field, width * sizeof(float)); \
	add(&meshes, name, add_accessor(column, count * width * sizeof(float), count, 5126, type))
	COLUMN(position, 3, "{\"attributes\":{\"POSITION\":%d", "VEC3");
	COLUMN(normal, 3, ",\"NORMAL\":%d", "VEC3");
	COLUMN(uv, 2, ",\"TEXCOORD_0\":%d", "VEC2");
	if (skin) write_weights(skin, corners, count);
	add(&meshes, "},\"indices\":%d", add_accessor(indices, total * sizeof(uint32_t), total, 5125, "SCALAR"));
	if (part->index < own->count && own->data[part->index]) add(&meshes, ",\"material\":%u", own->data[part->index]->typed_id);
	add(&meshes, ",\"targets\":[");
	for (d = 0, n = 0; d < mesh->blend_deformers.count; d++)
		for (k = 0; k < mesh->blend_deformers.data[d]->channels.count; k++) {
			add(&meshes, n++ ? ",{\"POSITION\":" : "{\"POSITION\":");
			write_target(mesh, mesh->blend_deformers.data[d]->channels.data[k]->target_shape, place, corners, count, scratch);
			add(&meshes, "}");
		}
	add(&meshes, "]}");
	free(corners);
	free(indices);
	free(face);
	free(column);
}

/* Writes the node's mesh as mesh mesh_count; false when it has no triangles. */
static int write_mesh(const ufbx_node *node, int *skin_index)
{
	const ufbx_mesh *mesh = node->mesh;
	const ufbx_skin_deformer *skin = mesh->skin_deformers.count && mesh->skin_deformers.data[0]->clusters.count ? mesh->skin_deformers.data[0] : NULL;
	const ufbx_matrix place = skin ? ufbx_identity_matrix : node->geometry_to_node;
	size_t i, k, n = 0;
	float *scratch;

	*skin_index = -1;
	if (!mesh->num_triangles) return 0;
	if (skin && skin->clusters.count > MAX_NODES) fail("too_large", "bones");
	scratch = room(mesh->num_vertices, 3 * sizeof(float));
	if (skin) *skin_index = write_skin(skin);
	add(&meshes, "%s{\"name\":", mesh_count ? "," : "");
	add_string(&meshes, node->name);
	add(&meshes, ",\"extras\":{\"targetNames\":[");
	for (i = 0; i < mesh->blend_deformers.count; i++)
		for (k = 0; k < mesh->blend_deformers.data[i]->channels.count; k++) {
			add(&meshes, n++ ? "," : "");
			add_string(&meshes, mesh->blend_deformers.data[i]->channels.data[k]->name);
		}
	add(&meshes, "]},\"primitives\":[");
	for (i = 0, n = 0; i < mesh->material_parts.count; i++) {
		if (!mesh->material_parts.data[i].num_triangles) continue;
		if (n++) add(&meshes, ",");
		write_part(node, mesh, &mesh->material_parts.data[i], skin, &place, scratch);
	}
	add(&meshes, "]}");
	free(scratch);
	mesh_count++;
	return 1;
}

static void write_nodes(const ufbx_scene *scene)
{
	size_t i, k;
	for (i = 0; i < scene->nodes.count; i++) {
		const ufbx_node *node = scene->nodes.data[i];
		ufbx_matrix local = node->node_to_parent;
		int skin;
		/* With FBX's other ways to inherit a scale the parents' matrices do not multiply to the node's. */
		if (node->parent && fabs(ufbx_matrix_determinant(&node->parent->node_to_world)) > 1e-30) {
			ufbx_matrix back = ufbx_matrix_invert(&node->parent->node_to_world);
			local = ufbx_matrix_mul(&back, &node->node_to_world);
		}
		add(&nodes, "%s{\"name\":", i ? "," : "");
		add_string(&nodes, node->name);
		add(&nodes, ",\"matrix\":");
		add_matrix(&nodes, local);
		if (node->children.count) {
			add(&nodes, ",\"children\":");
			for (k = 0; k < node->children.count; k++) add(&nodes, "%s%u", k ? "," : "[", node->children.data[k]->typed_id);
			add(&nodes, "]");
		}
		if (node->mesh && write_mesh(node, &skin)) {
			add(&nodes, ",\"mesh\":%d", mesh_count - 1);
			if (skin >= 0) add(&nodes, ",\"skin\":%d", skin);
		}
		add(&nodes, "}");
	}
}

#ifdef _WIN32
static unsigned __stdcall watch(void *unused)
{
	char c;
	while (_read(0, &c, 1) > 0) {}
	_exit(3);
	return 0;
}
#else
static void *watch(void *unused)
{
	char c;
	(void)unused;
	while (read(0, &c, 1) > 0) {}
	_exit(3);
}
#endif

int main(int argc, char **argv)
{
	struct stat info;
	ufbx_load_opts opts = { 0 };
	ufbx_error error;
	ufbx_scene *scene;
	FILE *out;

	if (argc != 4) {
		fputs("usage: fbx-model <source> <document.json> <buffer.bin>\n", stderr);
		return 1;
	}
	{
#ifdef _WIN32
		if (!_beginthreadex(NULL, 0, watch, NULL, 0, NULL)) fail("fbx", "thread");
#else
		pthread_t thread;
		if (pthread_create(&thread, NULL, watch, NULL)) fail("fbx", "thread");
#endif
	}
	if (stat(argv[1], &info) != 0) fail("fbx", "cannot read the file");
	if ((double)info.st_size > MAX_BYTES) fail("too_large", "file");
	opts.temp_allocator.memory_limit = opts.result_allocator.memory_limit = MAX_MEMORY;
	opts.target_axes = ufbx_axes_right_handed_y_up;
	opts.target_unit_meters = 1;
	opts.space_conversion = UFBX_SPACE_CONVERSION_ADJUST_TRANSFORMS;
	opts.clean_skin_weights = true;
	opts.generate_missing_normals = true;
	opts.use_blender_pbr_material = true;
	scene = ufbx_load_file(argv[1], &opts, &error);
	if (!scene) fail(error.type == UFBX_ERROR_MEMORY_LIMIT ? "too_large" : "fbx", error.description.data);
	if (scene->nodes.count > MAX_NODES) fail("too_large", "nodes");
	if (!scene->meshes.count) fail(scene->bones.count && scene->anim_stacks.count ? "motion" : "no_mesh", "");
	if (!scene->skin_clusters.count) fail("no_skeleton", "");

	bin = fopen(argv[3], "wb");
	out = fopen(argv[2], "wb");
	if (!bin || !out) fail("write", "cannot open the output");
	write_materials(scene);
	write_nodes(scene);
	fputs("{\"asset\":{\"version\":\"2.0\"}", out);
#define LIST(name) fprintf(out, ",\"" #name "\":[%s]", name.data ? name.data : "")
	LIST(accessors);
	LIST(skins);
	LIST(meshes);
	LIST(nodes);
	LIST(materials);
	LIST(images);
	LIST(textures);
	/* Only whether there is one: exporters write an empty take into every file. */
	for (size_t i = 0; i < scene->anim_curves.count; i++) {
		if (scene->anim_curves.data[i]->keyframes.count < 2) continue;
		fputs(",\"animations\":[{}]", out);
		break;
	}
	fprintf(out, ",\"bufferViews\":[%s],\"buffers\":[{\"byteLength\":%zu}]}", views.data ? views.data : "", written);
	if (fclose(bin) != 0 || fclose(out) != 0) fail("write", "output");
	return 0;
}
