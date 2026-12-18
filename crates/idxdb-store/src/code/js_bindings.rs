use alloc::string::String;

use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::js_sys;

// Code Registry IndexedDB Operations
#[wasm_bindgen(module = "/src/js/code.js")]
extern "C" {
    #[wasm_bindgen(js_name = getProcedureCount)]
    pub fn idxdb_get_procedure_count(db_id: &str) -> js_sys::Promise;

    #[wasm_bindgen(js_name = getProcedureRoots)]
    pub fn idxdb_get_procedure_roots(db_id: &str) -> js_sys::Promise;

    #[wasm_bindgen(js_name = getProcedure)]
    pub fn idxdb_get_procedure(db_id: &str, procedure_root: String) -> js_sys::Promise;
}
