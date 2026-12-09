# Bolt redesign brief (for an AI driving Blender through MCP)

You are redesigning **Bolt**, the 3D mascot of a speech-to-text web app, inside the open
Blender session (MCP for Blender). You own the visual design. The web app animates the
model, so the **contract below is fixed**. Break it and the robot stops moving.

## Character
- Bolt is an **original** small helper robot. Friendly, toy-like, premium product feel
  (think high-end consumer electronics, not sci-fi armour).
- Do **not** imitate any existing film, game or brand character (no WALL-E-style
  trash-compactor body, binocular eyes or treads; no EVE-style egg; no BB-8 ball).
- Palette: off-white shell, graphite/gunmetal joints, one accent colour #4F8CFF for lights.
- Silhouette must read at 340×340 px: big expressive eye area, clear head/torso/arms.

## Realism
- Bevel every hard edge, so no 90° edges. Use smooth shading and a Weighted Normal modifier.
- Principled BSDF only (exports cleanly to glTF): clear-coated plastic shell, brushed metal
  joints, glossy dark glass visor, rubber/soft-touch accents.
- Add small believable details: panel seams, screws, vents, cable/neck ribs, speaker grilles.
- Keep it light: **under 1.5 MB GLB and about 60k triangles**. No image textures needed. If
  you do use them, keep them at 1K maximum.

## Contract (do not change names or hierarchy)
Units are metres. The robot faces **−Y in Blender** (+Z in the web app); up is +Z.
All moving parts are **Empties** with **zero rotation and scale 1** at rest.

```
Bolt (Empty, origin 0,0,0)
├─ Base (Empty)                   hover base; may contain mesh "BaseGlow*"
├─ Head (Empty, pivot at neck top ≈ z 0.35)
│  ├─ Antenna (Empty)             mesh "AntennaTip" = glowing ball
│  ├─ EyeL / EyeR (Empty)         blink = scale Z; children:
│  │  └─ IrisL / IrisR (Empty)    gaze = move X/Z; mesh "IrisDisk*" glows
│  ├─ EarL / EarR (Empty)         ear speakers at the head sides (x ≈ ±0.375, z ≈ 0.61)
│  │                              mesh "EarGlow*" glows
│  └─ Mouth0 … Mouth6 (meshes)    7 LED bars in a row; the app scales their height
├─ ShoulderL / ShoulderR (Empty)  at x ±0.47, z 0.13; arm hangs straight down (−Z)
│  └─ ElbowL/R (Empty)            0.27 below the shoulder
│     └─ WristL/R (Empty)         0.25 below the elbow; hand meshes under it
└─ "Stripe" (mesh)                chest light bar
```
- Meshes whose names start with `IrisDisk`, `Mouth`, `EarGlow`, `BaseGlow`, `Stripe`,
  `AntennaTip` or `Glint` get live, state-driven materials in the app. Give them a simple
  emissive placeholder.
- Upper arm 0.27, forearm 0.25: the app's IK uses these lengths. The hands must be able to
  reach the ears when the arms are raised.
- Overall height about 1.7 m from base bottom to antenna tip, width about 1.0 m including arms.

## Deliverable
1. Build the model in the open Blender scene. Check it from front, ¾ and side views, and
   render a preview.
2. Export **GLB** to `/Users/dheena007/Projects/procucev-stt/static/bolt.glb` with
   *Apply Modifiers*, *+Y Up* and materials on.
3. Save the .blend to `/Users/dheena007/Projects/procucev-stt/blender/bolt.blend`.
4. Report the triangle count, the file size, and any deviation from this brief.

Fallback: `blender/build_bolt.py` regenerates the current, working design.
