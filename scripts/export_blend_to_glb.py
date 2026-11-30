# Запуск:
# blender --background "/Users/dim/Downloads/meridian-learning-center.blend" --python scripts/export_blend_to_glb.py
#
# Скрипт экспортирует всю видимую геометрию сцены в GLB.
# Перед экспортом можно открыть .blend в Blender и скрыть ненужные объекты.

import bpy
from pathlib import Path

output = Path(__file__).resolve().parents[1] / "public" / "models" / "building.glb"
output.parent.mkdir(parents=True, exist_ok=True)

# Экспортируем только видимые объекты текущей сцены.
bpy.ops.export_scene.gltf(
    filepath=str(output),
    export_format='GLB',
    use_selection=False,
    export_apply=True,
    export_cameras=False,
    export_lights=False,
    export_materials='EXPORT',
    export_image_format='AUTO',
)

print(f"GLB exported to: {output}")
