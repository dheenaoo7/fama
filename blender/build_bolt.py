"""Build Bolt (original robot mascot) in Blender and export static/bolt.glb.

Run:  blender --background --factory-startup --python blender/build_bolt.py

Every moving part is an Empty pivot so the web app can animate it rigidly
(no skinning needed). Names and pivot positions match static/mascot.js.
Coordinates below are written in three.js space (x right, y up, z toward the
viewer) and converted to Blender's Z-up space by B().
"""

import math
import os
import sys

import bpy

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "static", "bolt.glb")


def B(x, y, z):
    """three.js (Y-up, +Z front) -> Blender (Z-up, -Y front)."""
    return (x, -z, y)


# ---------------------------------------------------------------- scene reset
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene


# ------------------------------------------------------------------ materials
def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_rgb(h):
    return tuple(srgb_to_linear(((h >> s) & 255) / 255) for s in (16, 8, 0)) + (1.0,)


def material(name, color, metallic=0.0, roughness=0.5, coat=0.0, coat_rough=0.1, emission=None, strength=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    p = m.node_tree.nodes["Principled BSDF"]
    p.inputs["Base Color"].default_value = hex_rgb(color)
    p.inputs["Metallic"].default_value = metallic
    p.inputs["Roughness"].default_value = roughness
    p.inputs["Coat Weight"].default_value = coat
    p.inputs["Coat Roughness"].default_value = coat_rough
    if emission is not None:
        p.inputs["Emission Color"].default_value = hex_rgb(emission)
        p.inputs["Emission Strength"].default_value = strength
    return m


M = {
    "shell": material("Shell", 0xE9EDF3, roughness=0.34, coat=0.8, coat_rough=0.22),
    "metal": material("Metal", 0x8E98A9, metallic=0.92, roughness=0.3),
    "dark": material("DarkMetal", 0x3A4456, metallic=0.75, roughness=0.42),
    "seam": material("Seam", 0x9AA3B2, roughness=0.6, metallic=0.2),
    "visor": material("Visor", 0x04070D, metallic=0.3, roughness=0.06, coat=1.0, coat_rough=0.04),
    "rubber": material("Rubber", 0x1B2130, roughness=0.8),
    # Glowing parts: the web app swaps these for live, state-driven materials.
    "glow": material("Glow", 0x4F8CFF, emission=0x4F8CFF, strength=2.0),
    "pupil": material("Pupil", 0x02040A, roughness=0.2),
    "glint": material("Glint", 0xFFFFFF, emission=0xFFFFFF, strength=3.0),
}


# -------------------------------------------------------------------- helpers
def link(obj, parent):
    bpy.context.collection.objects.link(obj) if obj.name not in bpy.context.collection.objects else None
    if parent is not None:
        obj.parent = parent
    return obj


def empty(name, pos, parent=None):
    e = bpy.data.objects.new(name, None)
    e.empty_display_size = 0.05
    e.location = B(*pos)
    bpy.context.collection.objects.link(e)
    e.parent = parent
    return e


def finish(obj, name, mat, parent, pos, bevel=None, segments=6, smooth=True):
    obj.name = name
    obj.data.name = name
    obj.data.materials.clear()
    obj.data.materials.append(M[mat])
    if bevel:
        mod = obj.modifiers.new("Bevel", "BEVEL")
        mod.width = bevel
        mod.segments = segments
        mod.limit_method = "NONE"
        mod.harden_normals = False
    if smooth:
        obj.data.shade_smooth()
        if bevel:
            obj.modifiers.new("WeightedNormal", "WEIGHTED_NORMAL").keep_sharp = True
    obj.parent = parent
    obj.location = B(*pos)
    return obj


def rounded_box(name, size, radius, mat, parent, pos, segments=5):
    bpy.ops.mesh.primitive_cube_add(size=1)
    o = bpy.context.active_object
    sx, sy, sz = size  # three.js width, height, depth
    o.scale = (sx, sz, sy)
    bpy.ops.object.transform_apply(scale=True)
    return finish(o, name, mat, parent, pos, bevel=min(radius, min(size) / 2 - 1e-4), segments=segments)


def sphere(name, r, mat, parent, pos, scale=(1, 1, 1)):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=r, segments=32, ring_count=16)
    o = bpy.context.active_object
    sx, sy, sz = scale
    o.scale = (sx, sz, sy)
    bpy.ops.object.transform_apply(scale=True)
    return finish(o, name, mat, parent, pos)


def cylinder(name, r_top, r_bottom, h, mat, parent, pos, axis="y", bevel=0.006):
    """Cylinder along three.js `axis` ('y' up, 'x' sideways, 'z' toward viewer)."""
    bpy.ops.mesh.primitive_cone_add(vertices=36, radius1=r_bottom, radius2=r_top, depth=h)
    o = bpy.context.active_object
    if axis == "x":
        o.rotation_euler = (0, math.pi / 2, 0)
    elif axis == "z":
        o.rotation_euler = (math.pi / 2, 0, 0)
    bpy.ops.object.transform_apply(rotation=True)
    return finish(o, name, mat, parent, pos, bevel=bevel, segments=3)


def capsule(name, r, length, mat, parent, pos):
    """Vertical capsule (three.js y axis) of total `length`, centred on pos."""
    bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=r, depth=length)
    o = bpy.context.active_object
    return finish(o, name, mat, parent, pos, bevel=r * 0.95, segments=6)


def torus(name, R, r, mat, parent, pos, facing="up"):
    bpy.ops.mesh.primitive_torus_add(major_radius=R, minor_radius=r, major_segments=48, minor_segments=12)
    o = bpy.context.active_object
    if facing == "front":
        o.rotation_euler = (math.pi / 2, 0, 0)
    elif facing == "side":
        o.rotation_euler = (0, math.pi / 2, 0)
    bpy.ops.object.transform_apply(rotation=True)
    return finish(o, name, mat, parent, pos)


def disc(name, r, depth, mat, parent, pos):
    """Thin disc facing the viewer (+z in three.js)."""
    return cylinder(name, r, r, depth, mat, parent, pos, axis="z", bevel=None)


# ---------------------------------------------------------------------- model
root = empty("Bolt", (0, 0, 0))

# Hover base
base = empty("Base", (0, -0.58, 0), root)
torus("BaseRing", 0.31, 0.055, "metal", base, (0, 0, 0))
cylinder("BaseCap", 0.27, 0.3, 0.06, "dark", base, (0, 0, 0))
torus("BaseGlow", 0.22, 0.02, "glow", base, (0, -0.035, 0))

# Torso
rounded_box("Torso", (0.78, 0.7, 0.6), 0.14, "shell", root, (0, -0.1, 0))
rounded_box("WaistSeam", (0.786, 0.014, 0.606), 0.006, "seam", root, (0, -0.3, 0), segments=2)
rounded_box("ChestPlate", (0.62, 0.3, 0.02), 0.04, "seam", root, (0, -0.04, 0.293), segments=4)
rounded_box("ChestPanel", (0.6, 0.28, 0.02), 0.035, "shell", root, (0, -0.04, 0.298), segments=4)
rounded_box("Stripe", (0.46, 0.07, 0.02), 0.012, "glow", root, (0, -0.02, 0.309), segments=3)
for i, (x, y) in enumerate([(-0.26, 0.07), (0.26, 0.07), (-0.26, -0.15), (0.26, -0.15)]):
    cylinder(f"Screw{i}", 0.013, 0.013, 0.01, "metal", root, (x, y, 0.31), axis="z", bevel=0.003)
# Side vents
for side in (-1, 1):
    for j in range(3):
        rounded_box(f"Vent{'LR'[side > 0]}{j}", (0.012, 0.035, 0.22), 0.005, "dark", root,
                    (side * 0.392, -0.16 + j * 0.06, 0), segments=2)

# Arms: Shoulder -> Elbow -> Wrist pivots (rest pose hangs straight down)
UPPER, FORE = 0.27, 0.25
for side, tag in ((-1, "L"), (1, "R")):
    sh = empty(f"Shoulder{tag}", (side * 0.47, 0.13, 0.02), root)
    sphere(f"ShoulderBall{tag}", 0.075, "metal", sh, (0, 0, 0))
    capsule(f"UpperArm{tag}", 0.052, UPPER - 0.02, "shell", sh, (0, -UPPER / 2, 0))
    el = empty(f"Elbow{tag}", (0, -UPPER, 0), sh)
    sphere(f"ElbowBall{tag}", 0.056, "metal", el, (0, 0, 0))
    capsule(f"Forearm{tag}", 0.048, FORE - 0.02, "shell", el, (0, -FORE / 2, 0))
    wr = empty(f"Wrist{tag}", (0, -FORE, 0), el)
    cylinder(f"Cuff{tag}", 0.05, 0.05, 0.03, "dark", wr, (0, 0.0, 0), bevel=0.008)
    sphere(f"Hand{tag}", 0.075, "dark", wr, (0, -0.04, 0), scale=(0.8, 1.05, 0.95))
    th = capsule(f"Thumb{tag}", 0.022, 0.07, "dark", wr, (-side * 0.055, -0.02, 0.03))
    th.rotation_euler = (0, -side * math.radians(35), 0)  # tilt toward the body (about the view axis)

# Neck + head
cylinder("Neck", 0.1, 0.13, 0.14, "metal", root, (0, 0.29, 0))
for k in range(3):
    torus(f"NeckRib{k}", 0.112 + k * 0.006, 0.006, "dark", root, (0, 0.25 + k * 0.035, 0))
head = empty("Head", (0, 0.35, 0), root)
rounded_box("HeadShell", (0.72, 0.5, 0.56), 0.13, "shell", head, (0, 0.25, 0))
rounded_box("HeadSeam", (0.726, 0.012, 0.566), 0.006, "seam", head, (0, 0.06, 0), segments=2)
rounded_box("VisorFrame", (0.6, 0.36, 0.04), 0.07, "dark", head, (0, 0.25, 0.268))
rounded_box("Visor", (0.56, 0.32, 0.04), 0.06, "visor", head, (0, 0.25, 0.276))

# Eyes: Eye{L,R} pivot (blink = scale y) -> Iris{L,R} pivot (gaze = move x/y)
for side, tag in ((-1, "L"), (1, "R")):
    eye = empty(f"Eye{tag}", (side * 0.13, 0.29, 0.298), head)
    torus(f"EyeRim{tag}", 0.084, 0.012, "dark", eye, (0, 0, 0), facing="front")
    iris = empty(f"Iris{tag}", (0, 0, 0.002), eye)
    disc(f"IrisDisk{tag}", 0.066, 0.002, "glow", iris, (0, 0, 0))
    disc(f"Pupil{tag}", 0.034, 0.002, "pupil", iris, (0, 0, 0.0012))
    disc(f"Glint{tag}", 0.012, 0.002, "glint", iris, (0.024, 0.024, 0.0024))

# LED mouth bars (scale y animates with speech)
for i in range(7):
    rounded_box(f"Mouth{i}", (0.018, 0.06, 0.008), 0.008, "glow", head, ((i - 3) * 0.028, 0.14, 0.299), segments=2)

# Ear speakers
for side, tag in ((-1, "L"), (1, "R")):
    ear = empty(f"Ear{tag}", (side * 0.375, 0.26, 0), head)
    cylinder(f"EarCap{tag}", 0.1, 0.1, 0.05, "metal", ear, (0, 0, 0), axis="x", bevel=0.01)
    cylinder(f"EarGrille{tag}", 0.07, 0.07, 0.054, "dark", ear, (0, 0, 0), axis="x", bevel=0.004)
    torus(f"EarGlow{tag}", 0.06, 0.012, "glow", ear, (side * 0.028, 0, 0), facing="side")

# Antenna
ant = empty("Antenna", (0, 0.5, -0.02), head)
cylinder("AntennaCollar", 0.045, 0.06, 0.035, "metal", ant, (0, 0.012, 0))
cylinder("AntennaStem", 0.013, 0.018, 0.2, "metal", ant, (0, 0.12, 0), bevel=None)
sphere("AntennaTip", 0.045, "glow", ant, (0, 0.235, 0))

# ---------------------------------------------------------------------- export
os.makedirs(os.path.dirname(OUT), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=OUT,
    export_format="GLB",
    export_apply=True,
    export_yup=True,
    export_extras=False,
    export_materials="EXPORT",
)
print("EXPORTED", os.path.abspath(OUT), os.path.getsize(OUT), "bytes", file=sys.stderr)
