use idxdb_store::IdxdbStore;
use miden_client::Serializable;
use miden_client::account::AccountId as NativeAccountId;
use miden_client::assembly::Assembler as NativeAssembler;
use miden_client::note::Note as NativeNote;
use miden_client::store::{InputNoteRecord, Store};
use miden_client::testing::account_id::ACCOUNT_ID_REGULAR_PRIVATE_ACCOUNT_UPDATABLE_CODE;
use miden_client::vm::TargetType as NativeTargetType;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::js_sys::Uint8Array;

use crate::models::account_id::AccountId;
use crate::models::miden_arrays::NoteArray;

#[wasm_bindgen]
pub struct TestUtils;

#[wasm_bindgen]
impl TestUtils {
    #[wasm_bindgen(js_name = "createMockAccountId")]
    pub fn create_mock_account_id() -> AccountId {
        let native_account_id: NativeAccountId =
            ACCOUNT_ID_REGULAR_PRIVATE_ACCOUNT_UPDATABLE_CODE.try_into().unwrap();
        native_account_id.into()
    }

    #[wasm_bindgen(js_name = "upsertInputNotes")]
    pub async fn upsert_input_notes(store_name: String, notes: &NoteArray) -> Result<(), JsValue> {
        let store = IdxdbStore::new(store_name).await?;
        let records: Vec<InputNoteRecord> =
            notes.iter().map(NativeNote::from).map(InputNoteRecord::from).collect();
        Store::upsert_input_notes(&store, &records)
            .await
            .map_err(|err| JsValue::from_str(&err.to_string()))
    }

    #[wasm_bindgen(js_name = "createMockSerializedLibraryPackage")]
    pub fn create_mock_serialized_library_package() -> Uint8Array {
        pub const CODE: &str = "
            namespace miden::testing::package_tests

            pub proc foo
                push.1.2 mul
            end

            pub proc bar
                push.1.2 add
            end
        ";

        let package = NativeAssembler::default()
            .assemble_library("test_package_no_metadata", CODE, None::<&str>)
            .unwrap();

        let bytes: Vec<u8> = package.to_bytes();
        Uint8Array::from(bytes.as_slice())
    }

    #[wasm_bindgen(js_name = "createMockSerializedProgramPackage")]
    pub fn create_mock_serialized_program_package() -> Uint8Array {
        pub const CODE: &str = "
            namespace miden::testing::note_script

            @note_script
            pub proc main
                # This code computes 1001st Fibonacci number
                repeat.1000
                    swap dup.1 add
                end
            end
        ";

        let mut package = NativeAssembler::default()
            .assemble_library("test_note_script_package", CODE, None::<&str>)
            .unwrap();
        package.kind = NativeTargetType::Note;

        let bytes: Vec<u8> = package.to_bytes();
        Uint8Array::from(bytes.as_slice())
    }
}
