use alloc::vec::Vec;

use serde::Deserialize;

use crate::base64_to_vec_u8_required;

/// The forest that holds a procedure, as `getProcedure` returns it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeForestIdxdbObject {
    #[serde(deserialize_with = "base64_to_vec_u8_required", default)]
    pub mast: Vec<u8>,
}
