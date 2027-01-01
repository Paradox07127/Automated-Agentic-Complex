/* fbx-tool: the animation takes and the skinned meshes of an FBX file, read with ufbx.
 *
 *   fbx-tool probe <source> <takes.json>
 *   fbx-tool sample <source> <file> <take> <fps>
 *   fbx-tool model <source> <document.json> <buffer.bin>
 *   fbx-tool --version
 *
 * A failure prints {"error":reason,"detail":text} on stderr and exits 2. It exits 3 when stdin ends: its parent is gone.
 *
 * sample writes one JSON line {"takes":count,"nodes":[{"name","parent"}],"frames":F}, then (F + 1) x nodes x 12 little-endian
 * float64, each matrix 3x4 row-major; matrix set 0 is the unevaluated scene, set k + 1 the take at time_begin + k / fps, the
 * last set at time_end (take.frame_count). Axes and units are left as the file has them.
 *
 * model writes a glTF document and its buffer. Metres, Y up, in the pose the nodes have in the file. What differs from glTF: images may be named by the file's own `uri`
 * path; a skin's `space` is the column-major matrix from its mesh to the world in the bind pose; a material's `metalness`,
 * `roughness` and `opacity` are the images of maps of their own, the last of transparency where `inverse` is true, and `plain`
 * says it is of FBX's own shading model, which has no metalness or roughness; `glossy` says its roughness map holds glossiness.
 * What the file hides is left out, and the materials and images only it shows; `leftOut` lists, as code:name, what else is.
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
#define MAX_SAMPLES 4000000.0 /* frames x nodes, as the glTF importer */
#define END_TOLERANCE 1e-3 /* frames, as take.END_TOLERANCE */
#define MAX_SECONDS 360 /* of a take, as take.MAX_SECONDS */

typedef struct {
	char *data;
	size_t length, capacity;
} text;

typedef struct {
	float position[3], normal[3], uv[2];
	uint32_t vertex;
} corner;

static FILE *bin;
/* listed: the bytes of all texts. */
static size_t written, listed, vertices, triangles;
static int accessor_count, view_count, skin_count, mesh_count, left_count;
/* left: the document's leftOut, what the import tells it left out. */
static text accessors, views, skins, meshes, nodes, materials, images, textures, left;
/* The skins' bones and all above them. */
static char *holds;
/* The numbers of the materials and image files in the document, by their index in the scene; -1 for one left out. */
static int *material_number, *image_number, material_total, image_total;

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
	if (written + listed + size > MAX_OUTPUT) fail("too_large", "output");
	listed += size;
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

static void add_chars(text *t, ufbx_string s)
{
	size_t i;
	for (i = 0; i < s.length; i++) {
		unsigned char c = (unsigned char)s.data[i];
		if (c == '"' || c == '\\') add(t, "\\%c", c);
		else if (c < 0x20) add(t, "\\u%04x", c);
		else add(t, "%c", c);
	}
}

static void add_string(text *t, ufbx_string s)
{
	add(t, "\"");
	add_chars(t, s);
	add(t, "\"");
}

/* Tells the import it leaves something out, as code:name. */
static void leave_out(const char *code, ufbx_string name)
{
	add(&left, "%s\"%s:", left_count++ ? "," : "", code);
	add_chars(&left, name);
	add(&left, "\"");
}

/* The last part of a path. */
static ufbx_string base_name(ufbx_string s)
{
	size_t i;
	for (i = s.length; i > 0; i--)
		if (s.data[i - 1] == '/' || s.data[i - 1] == '\\') {
			s.data += i, s.length -= i;
			break;
		}
	return s;
}

static double number(ufbx_real value)
{
	return isfinite(value) ? (double)value : 0.0;
}

static void add_matrix(text *t, ufbx_matrix m)
{
	int c;
	for (c = 0; c < 12; c++)
		if (!isfinite(m.v[c])) fail("fbx", "transform");
	for (c = 0; c < 4; c++)
		add(t, "%s%.9g,%.9g,%.9g,%d", c ? "," : "[", number(m.cols[c].x), number(m.cols[c].y), number(m.cols[c].z), c == 3);
	add(t, "]");
}

static int add_view(const void *data, size_t size)
{
	static const char zero[4];
	size_t pad = (4 - size % 4) % 4;
	if (written + listed + size + pad > MAX_OUTPUT) fail("too_large", "output");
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

/* The texture of a file a map shows, the first of its layers; NULL for none. */
static const ufbx_texture *texture_of(const ufbx_material_map *m)
{
	const ufbx_texture *t = m->texture_enabled && !m->feature_disabled ? m->texture : NULL;
	return t && t->file_textures.count ? t->file_textures.data[0] : t;
}

/* The index of the image file a map shows, -1 for none. */
static int image_of(const ufbx_material_map *m)
{
	const ufbx_texture *t = texture_of(m);
	return t && t->has_file ? (int)t->file_index : -1;
}

/* Tells the layers of a map's texture past the first, which are left out. */
static void tell_layers(const ufbx_material_map *m)
{
	const ufbx_texture *t = m->texture_enabled && !m->feature_disabled ? m->texture : NULL;
	size_t i;
	for (i = 1; t && i < t->file_textures.count; i++) leave_out("texture_layer", base_name(t->file_textures.data[i]->filename));
}

static int names(const ufbx_scene *scene, int image, const char *word)
{
	ufbx_string name = base_name(scene->texture_files.data[image].filename);
	size_t i, k, n = strlen(word);
	for (i = 0; i + n <= name.length; i++) {
		for (k = 0; k < n && (name.data[i + k] | 0x20) == word[k]; k++) {}
		if (k == n) return 1;
	}
	return 0;
}

/* The map with a texture, even a disabled one. */
static const ufbx_material_map *either(const ufbx_material_map *a, const ufbx_material_map *b)
{
	return a->texture ? a : b;
}

/* pbr.opacity holds opacity, the other two hold transparency. */
static const ufbx_material_map *opacity_map(const ufbx_material *m)
{
	return either(&m->pbr.opacity, either(&m->fbx.transparency_factor, &m->fbx.transparency_color));
}

/* What the file states as the opacity of the whole material. */
static double stated_opacity(const ufbx_material *m)
{
	const ufbx_material_map *factor = &m->fbx.transparency_factor, *color = &m->fbx.transparency_color;
	ufbx_props own = m->props;
	const ufbx_prop *stated;
	double value = 1;
	/* A texture takes the place of the value. */
	if (image_of(opacity_map(m)) >= 0) return 1;
	own.defaults = NULL;
	stated = ufbx_find_prop(&own, "Opacity");
	if (m->pbr.opacity.has_value) value = m->pbr.opacity.value_real;
	else if (stated) value = stated->value_real;
	/* One without the other says nothing. */
	else if (factor->has_value && color->has_value) value = 1 - factor->value_real * (color->value_vec3.x + color->value_vec3.y + color->value_vec3.z) / 3;
	return isfinite(value) ? fmin(fmax(value, 0), 1) : 1;
}

/* The opacity of a material; 0 is not drawn. A file that states 0 for all of them means none of them. */
static double opacity_of(const ufbx_material *m)
{
	const ufbx_material_list *all = &m->element.scene->materials;
	size_t i;
	double value = stated_opacity(m);
	for (i = 0; value <= 0 && i < all->count; i++)
		if (stated_opacity(all->data[i]) > 0) return value;
	return value > 0 ? value : 1;
}

/* The colour that multiplies a map's texture. A grey one is what exporters write beside a texture, not a tint. */
static ufbx_vec3 tint(const ufbx_material_map *m)
{
	const ufbx_vec3 white = { { { 1, 1, 1 } } }, own = m->value_vec3;
	return m->has_value && (fabs(own.x - own.y) > 1e-4 || fabs(own.y - own.z) > 1e-4) ? own : white;
}

/* The image file's number in the document, given at its first use; -1 for none. */
static int image_numbered(int file)
{
	if (file < 0) return -1;
	if (image_number[file] < 0) image_number[file] = image_total++;
	return image_number[file];
}

/* The materials of what is drawn and the image files they show; glossy: a roughness map that holds glossiness. */
static void write_materials(const ufbx_scene *scene)
{
	size_t i;
	int *order = room(scene->texture_files.count, sizeof(int));
	for (i = 0; i < scene->materials.count; i++) {
		const ufbx_material *m = scene->materials.data[i];
		const ufbx_material_map *mask = opacity_map(m), *normal_map = either(&m->pbr.normal_map, &m->fbx.normal_map);
		const ufbx_material_map *metal_map = either(&m->pbr.metalness, &m->fbx.reflection_factor), *rough_map = either(&m->pbr.roughness, &m->fbx.specular_exponent);
		int glossy = m->features.roughness_as_glossiness.enabled && image_of(&m->pbr.glossiness) >= 0;
		int color, normal, glow, metal, rough, holes, plain = is_plain(m);
		ufbx_vec3 base = m->pbr.base_color.value_vec3, light = m->pbr.emission_color.value_vec3;
		double share = number(m->pbr.base_factor.value_real), power = number(m->pbr.emission_factor.value_real), alpha;
		if (material_number[i] < 0) continue;
		if (glossy) rough_map = &m->pbr.glossiness;
		color = image_of(&m->pbr.base_color), normal = image_of(normal_map), glow = image_of(&m->pbr.emission_color);
		metal = image_of(metal_map), rough = image_of(rough_map), holes = image_of(mask), alpha = opacity_of(m);
		/* In FBX's own model these places hold a reflection and a shininess unless the file's name says otherwise. */
		if (plain && metal >= 0 && !names(scene, metal, "metal")) metal = -1;
		if (plain && rough >= 0 && !names(scene, rough, "rough")) rough = -1;
		if (color >= 0) base = tint(&m->pbr.base_color), share = 1;
		add(&materials, "%s{\"name\":", material_number[i] ? "," : "");
		add_string(&materials, m->name);
		add(&materials, ",\"doubleSided\":true,\"plain\":%s,\"alphaMode\":\"%s\",\"pbrMetallicRoughness\":{\"baseColorFactor\":[%.9g,%.9g,%.9g,%.9g],\"metallicFactor\":%.9g,\"roughnessFactor\":%.9g",
		    plain && metal < 0 && rough < 0 ? "true" : "false", alpha < 1 ? "BLEND" : holes >= 0 && holes == color ? "MASK" : "OPAQUE", number(base.x) * share, number(base.y) * share, number(base.z) * share,
		    alpha, metal >= 0 ? 1 : number(m->pbr.metalness.value_real), rough >= 0 ? 1 : number(m->pbr.roughness.value_real));
		if (color >= 0) add(&materials, ",\"baseColorTexture\":{\"index\":%d}", image_numbered(color)), tell_layers(&m->pbr.base_color);
		add(&materials, "}");
		if (normal >= 0) add(&materials, ",\"normalTexture\":{\"index\":%d}", image_numbered(normal)), tell_layers(normal_map);
		if (glow >= 0 && !m->pbr.emission_factor.has_value) power = 1;
		if (glow >= 0 && power > 0) light = tint(&m->pbr.emission_color), add(&materials, ",\"emissiveTexture\":{\"index\":%d}", image_numbered(glow)), tell_layers(&m->pbr.emission_color);
		add(&materials, ",\"emissiveFactor\":[%.9g,%.9g,%.9g]", number(light.x) * power, number(light.y) * power, number(light.z) * power);
		if (metal >= 0) add(&materials, ",\"metalness\":%d", image_numbered(metal)), tell_layers(metal_map);
		if (rough >= 0) add(&materials, ",\"roughness\":%d%s", image_numbered(rough), glossy ? ",\"glossy\":true" : ""), tell_layers(rough_map);
		if (holes >= 0 && holes != color)
			add(&materials, ",\"opacity\":%d,\"inverse\":%s", image_numbered(holes), mask == &m->pbr.opacity || names(scene, holes, "opac") || names(scene, holes, "alpha") || names(scene, holes, "mask") ? "false" : "true"), tell_layers(mask);
		add(&materials, "}");
	}
	for (i = 0; i < scene->texture_files.count; i++)
		if (image_number[i] >= 0) order[image_number[i]] = (int)i;
	for (i = 0; i < (size_t)image_total; i++) {
		const ufbx_texture_file *f = &scene->texture_files.data[order[i]];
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
	free(order);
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
	/* A file may name vertices the mesh does not have, and one twice; Blender writes a weight for each move. */
	for (i = 0; i < offsets; i++)
		if (shape->offset_vertices.data[i] < mesh->num_vertices) {
			float *move = scratch + 3 * (size_t)shape->offset_vertices.data[i];
			ufbx_vec3 by = ufbx_transform_direction(place, shape->position_offsets.data[i]);
			ufbx_real weight = i < shape->offset_weights.count ? shape->offset_weights.data[i] : 1;
			move[0] += (float)(by.x * weight), move[1] += (float)(by.y * weight), move[2] += (float)(by.z * weight);
		}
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

static const ufbx_material *material_of(const ufbx_node *node, const ufbx_mesh_part *part)
{
	const ufbx_material_list *own = node->materials.count ? &node->materials : &node->mesh->materials;
	return part->index < own->count ? own->data[part->index] : NULL;
}

static int is_hole(const ufbx_mesh *mesh, uint32_t face)
{
	return face < mesh->face_hole.count && mesh->face_hole.data[face];
}

/* The number of a part's triangles that are drawn. */
static size_t drawn(const ufbx_node *node, const ufbx_mesh_part *part)
{
	const ufbx_material *material = material_of(node, part);
	size_t i, count = part->num_triangles;
	if (material && opacity_of(material) <= 0) return 0;
	for (i = 0; i < part->num_faces; i++) {
		uint32_t face = part->face_indices.data[i], corners = node->mesh->faces.data[face].num_indices;
		if (corners > 2 && is_hole(node->mesh, face)) count -= corners - 2;
	}
	return count;
}

/* Writes the triangles of one material, `total` corners, as a primitive. */
static void write_part(const ufbx_node *node, const ufbx_mesh *mesh, const ufbx_mesh_part *part, size_t total, const ufbx_skin_deformer *skin, const ufbx_matrix *place, float *scratch)
{
	size_t at = 0, i, k, count, d, n;
	/* A mirroring place turns the triangles over. */
	int over = ufbx_matrix_determinant(place) < 0;
	corner *corners = room(total, sizeof(corner));
	uint32_t *indices = room(total, sizeof(uint32_t)), *face = room(mesh->max_face_triangles * 3, sizeof(uint32_t));
	float *column = NULL;
	ufbx_vertex_stream stream = { 0 };
	ufbx_error error;
	ufbx_matrix turn = ufbx_matrix_for_normals(place);
	const ufbx_material *material = material_of(node, part);
	/* The colour's texture names the UV set it lies by and places itself in it. */
	const ufbx_texture *pattern = material && image_of(&material->pbr.base_color) >= 0 ? texture_of(&material->pbr.base_color) : NULL;
	const ufbx_vertex_vec2 *uvs = &mesh->vertex_uv;

	for (i = 0; pattern && i < mesh->uv_sets.count; i++) {
		ufbx_string own = mesh->uv_sets.data[i].name;
		if (own.length == pattern->uv_set.length && !memcmp(own.data, pattern->uv_set.data, own.length)) uvs = &mesh->uv_sets.data[i].vertex_uv;
	}
	for (i = 0; i < part->num_faces; i++) {
		size_t size = is_hole(mesh, part->face_indices.data[i]) ? 0 : 3 * (size_t)ufbx_triangulate_face(face, mesh->max_face_triangles * 3, mesh, mesh->faces.data[part->face_indices.data[i]]);
		for (k = 0; k < size && at < total; k++) {
			corner *c = &corners[at++];
			uint32_t from = face[over ? k + 2 - k % 3 * 2 : k];
			c->vertex = mesh->vertex_indices.data[from];
			copy(c->position, ufbx_transform_position(place, ufbx_get_vertex_vec3(&mesh->vertex_position, from)));
			copy(c->normal, ufbx_transform_direction(&turn, ufbx_get_vertex_vec3(&mesh->vertex_normal, from)));
			if (uvs->exists) {
				ufbx_vec2 uv = ufbx_get_vertex_vec2(uvs, from);
				ufbx_vec3 at = { 0 };
				at.x = uv.x, at.y = uv.y;
				if (pattern) at = ufbx_transform_position(&pattern->uv_to_texture, at);
				c->uv[0] = (float)at.x, c->uv[1] = 1 - (float)at.y;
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
	if (vertices > MAX_VERTICES) fail("too_large", "geometry");

	column = room(count, 3 * sizeof(float));
#define COLUMN(field, width, name, type) \
	for (i = 0; i < count; i++) memcpy(column + i * width, corners[i].field, width * sizeof(float)); \
	add(&meshes, name, add_accessor(column, count * width * sizeof(float), count, 5126, type))
	COLUMN(position, 3, "{\"attributes\":{\"POSITION\":%d", "VEC3");
	COLUMN(normal, 3, ",\"NORMAL\":%d", "VEC3");
	COLUMN(uv, 2, ",\"TEXCOORD_0\":%d", "VEC2");
	if (skin) write_weights(skin, corners, count);
	add(&meshes, "},\"indices\":%d", add_accessor(indices, total * sizeof(uint32_t), total, 5125, "SCALAR"));
	if (material) add(&meshes, ",\"material\":%d", material_number[material->typed_id]);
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

/* The mesh's first skin that holds vertices, NULL without one: a mesh with an empty skin follows its own node. */
static const ufbx_skin_deformer *skin_of(const ufbx_mesh *mesh)
{
	size_t i;
	for (i = 0; i < mesh->skin_deformers.count; i++) {
		const ufbx_skin_deformer *skin = mesh->skin_deformers.data[i];
		if (skin->clusters.count && skin->weights.count) return skin;
	}
	return NULL;
}

/* Writes the node's mesh as mesh mesh_count; false when nothing of it is drawn. */
static int write_mesh(const ufbx_node *node, int *skin_index)
{
	const ufbx_mesh *mesh = node->mesh;
	const ufbx_skin_deformer *skin = skin_of(mesh);
	const ufbx_matrix place = skin ? ufbx_identity_matrix : node->geometry_to_node;
	size_t i, k, n = 0, total = 0;
	float *scratch;

	*skin_index = -1;
	for (i = 0; i < mesh->material_parts.count; i++) total += drawn(node, &mesh->material_parts.data[i]);
	if (!total) return 0;
	if (total > MAX_TRIANGLES - triangles || mesh->num_vertices > MAX_VERTICES) fail("too_large", "geometry");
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
	add(&meshes, "]}");
	for (i = 0, n = 0; i < mesh->blend_deformers.count; i++)
		for (k = 0; k < mesh->blend_deformers.data[i]->channels.count; k++) {
			const ufbx_blend_channel *c = mesh->blend_deformers.data[i]->channels.data[k];
			ufbx_real full = c->keyframes.count ? c->keyframes.data[c->keyframes.count - 1].target_weight : 0;
			add(&meshes, "%s%.9g", n++ ? "," : ",\"weights\":[", full != 0 ? number(c->weight / full) : 0.0);
			/* Only the last shape of a key is written: the ones between are left out. */
			if (c->keyframes.count > 1) leave_out("in_between", c->name);
		}
	add(&meshes, n ? "],\"primitives\":[" : ",\"primitives\":[");
	for (i = 0, n = 0; i < mesh->material_parts.count; i++) {
		size_t count = drawn(node, &mesh->material_parts.data[i]);
		if (!count) continue;
		if (n++) add(&meshes, ",");
		write_part(node, mesh, &mesh->material_parts.data[i], count * 3, skin, &place, scratch);
	}
	add(&meshes, "]}");
	free(scratch);
	mesh_count++;
	return 1;
}

/* Whether the file hides a node. A hidden node hides what is below it, but for one that holds bones: that hides the skeleton. */
static int is_hidden(const ufbx_node *node)
{
	while (node->visible && node->parent && !holds[node->parent->typed_id] && ufbx_find_int(&node->props, "Visibility Inheritance", 1)) node = node->parent;
	return !node->visible;
}

/* Finds the bones, and numbers the materials of what is drawn. */
static void find_drawn(const ufbx_scene *scene)
{
	size_t i, k;
	holds = room(scene->nodes.count, 1);
	material_number = room(scene->materials.count, sizeof(int));
	image_number = room(scene->texture_files.count, sizeof(int));
	for (i = 0; i < scene->texture_files.count; i++) image_number[i] = -1;
	for (i = 0; i < scene->skin_clusters.count; i++) {
		const ufbx_node *node = scene->skin_clusters.data[i]->bone_node;
		for (; node && !holds[node->typed_id]; node = node->parent) holds[node->typed_id] = 1;
	}
	for (i = 0; i < scene->nodes.count; i++) {
		const ufbx_node *node = scene->nodes.data[i];
		for (k = 0; node->mesh && !is_hidden(node) && k < node->mesh->material_parts.count; k++) {
			const ufbx_material *m = material_of(node, &node->mesh->material_parts.data[k]);
			if (m && drawn(node, &node->mesh->material_parts.data[k])) material_number[m->typed_id] = 1;
		}
	}
	for (i = 0; i < scene->materials.count; i++) material_number[i] = material_number[i] ? material_total++ : -1;
}

/* A size of nothing has no inverse: the node's own is written as a millionth. */
static ufbx_matrix sized(const ufbx_node *node, ufbx_matrix local)
{
	ufbx_transform own = node->local_transform;
	int c, none = 0;
	for (c = 0; c < 3; c++)
		if (local.cols[c].x * local.cols[c].x + local.cols[c].y * local.cols[c].y + local.cols[c].z * local.cols[c].z <= 1e-24) {
			if (fabs(own.scale.v[c]) <= 1e-12) own.scale.v[c] = 1e-6;
			none = 1;
		}
	return none ? ufbx_transform_to_matrix(&own) : local;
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
		add_matrix(&nodes, sized(node, local));
		if (node->children.count) {
			add(&nodes, ",\"children\":");
			for (k = 0; k < node->children.count; k++) add(&nodes, "%s%u", k ? "," : "[", node->children.data[k]->typed_id);
			add(&nodes, "]");
		}
		if (node->mesh && !is_hidden(node) && write_mesh(node, &skin)) {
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

static ufbx_scene *load(const char *path, ufbx_load_opts *opts)
{
	struct stat info;
	ufbx_error error;
	ufbx_scene *scene;

	if (stat(path, &info) != 0) fail("fbx", "cannot read the file");
	if ((double)info.st_size > MAX_BYTES) fail("too_large", "file");
	opts->temp_allocator.memory_limit = opts->result_allocator.memory_limit = MAX_MEMORY;
	scene = ufbx_load_file(path, opts, &error);
	if (!scene) fail(error.type == UFBX_ERROR_MEMORY_LIMIT ? "too_large" : "fbx", error.description.data);
	return scene;
}

static FILE *create(const char *path)
{
	FILE *out = fopen(path, "wb");
	if (!out) fail("write", "cannot open the output");
	return out;
}

/* ufbx's front is the opposite of forward, so right x up = front in a right-handed file. */
static int right_handed(ufbx_coordinate_axes axes)
{
	ufbx_coordinate_axis named[] = { axes.right, axes.up, axes.front };
	ufbx_matrix frame = { 0 };
	int i;
	if (!ufbx_coordinate_axes_valid(axes)) return 0;
	for (i = 0; i < 3; i++) frame.cols[i].v[named[i] / 2] = named[i] % 2 ? -1 : 1;
	return ufbx_matrix_determinant(&frame) > 0;
}

/* A scene with a take, its geometry left out. */
static ufbx_scene *load_motion(const char *path)
{
	ufbx_load_opts opts = { 0 };
	ufbx_scene *scene;
	opts.ignore_geometry = true;
	opts.ignore_embedded = true;
	scene = load(path, &opts);
	if (!right_handed(scene->settings.axes)) fail("left_handed_axes", "");
	if (!scene->anim_stacks.count) fail("no_animation", "");
	return scene;
}

static double duration(const ufbx_anim_stack *stack)
{
	if (!isfinite(stack->time_begin) || !isfinite(stack->time_end) || stack->time_end < stack->time_begin) fail("fbx", "take time");
	return stack->time_end - stack->time_begin;
}

static void probe(const char *path, const char *out_path)
{
	const ufbx_scene *scene = load_motion(path);
	text takes = { 0 };
	FILE *out = create(out_path);
	size_t i;
	for (i = 0; i < scene->anim_stacks.count; i++) {
		add(&takes, "%s{\"name\":", i ? "," : "[");
		add_string(&takes, scene->anim_stacks.data[i]->name);
		add(&takes, ",\"duration\":%.17g}", duration(scene->anim_stacks.data[i]));
	}
	fprintf(out, "%s]", takes.data);
	if (fclose(out) != 0) fail("write", "output");
}

static void write_places(FILE *out, const ufbx_scene *scene, ufbx_node **kept, size_t count)
{
	size_t k;
	int i;
	for (k = 0; k < count; k++) {
		const ufbx_matrix *m = &scene->nodes.data[kept[k]->typed_id]->node_to_world;
		double row[12];
		for (i = 0; i < 12; i++) row[i] = m->v[i % 4 * 3 + i / 4];
		if (fwrite(row, sizeof(row), 1, out) != 1) fail("write", "output");
	}
}

static void sample(const char *path, const char *out_path, long take, double fps)
{
	ufbx_scene *scene = load_motion(path);
	const ufbx_anim_stack *stack;
	size_t count = 0, i, frames;
	/* A node's number among the kept, by its index in the scene. */
	int *number_of = room(scene->nodes.count, sizeof(int));
	ufbx_node **kept = room(scene->nodes.count, sizeof(ufbx_node *));
	ufbx_evaluate_opts opts = { 0 };
	text head = { 0 };
	double span;
	FILE *out;

	if (take < 0 || (size_t)take >= scene->anim_stacks.count) fail("take", "");
	stack = scene->anim_stacks.data[take];
	span = duration(stack) * fps - END_TOLERANCE;
	for (i = 0; i < scene->nodes.count; i++) {
		ufbx_node *node = scene->nodes.data[i];
		number_of[i] = -1;
		if (node->is_root || node->is_geometry_transform_helper || node->is_scale_helper) continue;
		number_of[i] = (int)count;
		kept[count++] = node;
	}
	if (!(span <= MAX_SECONDS * fps)) fail("too_long", "");
	frames = span > 0 ? (size_t)ceil(span) + 1 : 1;
	if ((double)frames * (double)(count ? count : 1) > MAX_SAMPLES) fail("too_long", "");

	add(&head, "{\"takes\":%zu,\"frames\":%zu,\"nodes\":[", scene->anim_stacks.count, frames);
	for (i = 0; i < count; i++) {
		const ufbx_node *parent = kept[i]->parent;
		while (parent && number_of[parent->typed_id] < 0) parent = parent->parent;
		add(&head, "%s{\"name\":", i ? "," : "");
		add_string(&head, kept[i]->name);
		add(&head, ",\"parent\":%d}", parent ? number_of[parent->typed_id] : -1);
	}
	out = create(out_path);
	fprintf(out, "%s]}\n", head.data);
	write_places(out, scene, kept, count);
	opts.temp_allocator.memory_limit = opts.result_allocator.memory_limit = MAX_MEMORY;
	for (i = 0; count && i < frames; i++) {
		ufbx_error error;
		ufbx_scene *state = ufbx_evaluate_scene(scene, stack->anim, i + 1 == frames ? stack->time_end : stack->time_begin + (double)i / fps, &opts, &error);
		if (!state) fail("fbx", error.description.data);
		write_places(out, state, kept, count);
		ufbx_free_scene(state);
	}
	if (fclose(out) != 0) fail("write", "output");
}

static void model(const char *path, const char *document_path, const char *buffer_path)
{
	ufbx_load_opts opts = { 0 };
	ufbx_scene *scene;
	FILE *out;

	opts.target_axes = ufbx_axes_right_handed_y_up;
	opts.target_unit_meters = 1;
	opts.space_conversion = UFBX_SPACE_CONVERSION_ADJUST_TRANSFORMS;
	opts.clean_skin_weights = true;
	opts.generate_missing_normals = true;
	opts.use_blender_pbr_material = true;
	scene = load(path, &opts);
	if (scene->nodes.count > MAX_NODES) fail("too_large", "nodes");
	if (!scene->meshes.count) fail(scene->bones.count && scene->anim_stacks.count ? "motion" : "no_mesh", "");
	if (!scene->skin_clusters.count) fail("no_skeleton", "");

	bin = create(buffer_path);
	out = create(document_path);
	find_drawn(scene);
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
	fprintf(out, ",\"leftOut\":[%s]", left.data ? left.data : "");
	/* Only whether there is one: exporters write an empty take into every file. */
	for (size_t i = 0; i < scene->anim_curves.count; i++) {
		if (scene->anim_curves.data[i]->keyframes.count < 2) continue;
		fputs(",\"animations\":[{}]", out);
		break;
	}
	fprintf(out, ",\"bufferViews\":[%s],\"buffers\":[{\"byteLength\":%zu}]}", views.data ? views.data : "", written);
	if (fclose(bin) != 0 || fclose(out) != 0) fail("write", "output");
}

static void start_watch(void)
{
#ifdef _WIN32
	if (!_beginthreadex(NULL, 0, watch, NULL, 0, NULL)) fail("fbx", "thread");
#else
	pthread_t thread;
	if (pthread_create(&thread, NULL, watch, NULL)) fail("fbx", "thread");
#endif
}

int main(int argc, char **argv)
{
	const char *command = argc > 1 ? argv[1] : "";
	if (argc == 2 && !strcmp(command, "--version")) return puts("{\"tool\":\"fbx-tool/1\"}") < 0;
	start_watch();
	if (argc == 4 && !strcmp(command, "probe")) probe(argv[2], argv[3]);
	else if (argc == 6 && !strcmp(command, "sample")) sample(argv[2], argv[3], strtol(argv[4], NULL, 10), strtod(argv[5], NULL));
	else if (argc == 5 && !strcmp(command, "model")) model(argv[2], argv[3], argv[4]);
	else return fputs("usage: fbx-tool probe <source> <takes.json> | sample <source> <file> <take> <fps> | model <source> <document.json> <buffer.bin> | --version\n", stderr), 1;
	return 0;
}
