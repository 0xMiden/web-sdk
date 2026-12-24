use alloc::string::String;

use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::js_sys;

// Code Registry IndexedDB Operations
#[wasm_bindgen(module = "/src/js/code.js")]
extern "C" {
    #[wasm_bindgen(js_name = getCodeTreeStamp)]
    pub fn idxdb_get_code_tree_stamp(db_id: &str) -> js_sys::Promise;

    #[wasm_bindgen(js_name = getCodeTreeState)]
    pub fn idxdb_get_code_tree_state(db_id: &str) -> js_sys::Promise;

    #[wasm_bindgen(js_name = getProcedure)]
    pub fn idxdb_get_procedure(db_id: &str, procedure_root: String) -> js_sys::Promise;
}
