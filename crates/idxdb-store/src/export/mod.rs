use alloc::string::String;

use miden_client::store::StoreError;

use super::IdxdbStore;
use crate::promise::await_js_value;

mod js_bindings;
use js_bindings::idxdb_export_store;

impl IdxdbStore {
    pub async fn export_store(&self) -> Result<String, StoreError> {
        let promise = idxdb_export_store(self.db_id());
        let js_value = await_js_value(promise, "Failed to export store").await?;
        js_value
            .as_string()
            .ok_or_else(|| StoreError::DatabaseError("Export did not return a string".into()))
    }
}
