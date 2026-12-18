use super::{Outcome, animation::read_matrix, scene_geometry::pixel_dimension};
use crate::serialization::value::number;
use scene_logic::{animation::SpriteGeometry, geometry::Affine, uv::TextureSize};
use serde_json::{Value, json};

pub(super) fn batch(values: &Value) -> Outcome {
    let batch = values.as_array().ok_or("Invalid animation geometry")?;
    Ok(json!(
        batch.iter().map(geometry).collect::<Result<Vec<_>, _>>()?
    ))
}

pub(super) fn geometry(a: &Value) -> Outcome {
    let num = |v: &Value| number(v).ok_or("Invalid animation geometry");
    let fraction = num(&a[5])?;
    let texture = TextureSize::new(pixel_dimension(&a[1])?, pixel_dimension(&a[2])?)
        .ok_or("scene_definition_error: invalid image size")?;
    // The wire API represents a fully hidden strip with an empty U range.
    let visible_fraction = if fraction == 0.0 { 1.0 } else { fraction };
    let sprite = SpriteGeometry::new(
        Affine(read_matrix(&a[0])?),
        texture,
        [num(&a[3])?, num(&a[4])?],
        visible_fraction,
        0,
    )
    .map_err(|_| "Invalid animation geometry")?
    .ok_or("Invalid animation geometry")?;
    let [width, height] = sprite.patch.local.size;
    let [u0, v0, u1, v1] = sprite.patch.uv.edges();
    let u1 = if fraction == 0.0 { u0 } else { u1 };
    Ok(json!({"matrix":sprite.matrix.0,"geometry":{
        "width":width,"height":height,
        "patches":[{"x":0,"y":0,"width":width,"height":height,
            "u0":u0,"v0":v0,"u1":u1,"v1":v1}]
    }}))
}
