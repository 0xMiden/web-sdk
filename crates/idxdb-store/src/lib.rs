//! Provides an IndexedDB-backed implementation of the [Store] trait for web environments.
//!
//! This module enables persistence of client data (accounts, transactions, notes, block headers,
//! etc.) when running in a browser. It uses wasm-bindgen to interface with JavaScript and
//! `IndexedDB`, allowing the Miden client to store and retrieve data asynchronously.
//!
//! **Note:** This implementation is only available when targeting WebAssembly

// `#[wasm_bindgen(getter_with_clone)]` generates a `self.field.clone()` getter for every field,
// including Copy ones (u8/u32/bool/Option<u32>), which clippy's `clone_on_copy` flags. The clones
// are macro-generated and harmless, so the lint is allowed crate-wide.
#![allow(clippy::clone_on_copy)]

extern crate alloc;

use alloc::boxed::Box;
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::sync::Arc;
use alloc::vec::Vec;

use base64::Engine;
use base64::engine::general_purpose;
use miden_client::account::{
    Account,
    AccountCode,
    AccountHeader,
    AccountId,
    AccountStorage,
    Address,
    StorageMapKey,
    StorageSlotName,
};
use miden_client::asset::{Asset, AssetId, AssetVault, AssetWitness, StorageMapWitness};
use miden_client::block::{AccountWitness, BlockHeader};
use miden_client::crypto::{InOrderIndex, MmrPeaks};
use miden_client::note::{BlockNumber, NoteId, NoteScript, Nullifier};
use miden_client::note_transport::NoteTransportSyncState;
use miden_client::protocol_config::ProtocolConfig;
use miden_client::pswap::{PswapLineageFilter, PswapLineageRecord};
use miden_client::rpc::RpcLimits;
use miden_client::rpc::encryption::TransactionEncryptionKey;
use miden_client::store::{
    AccountStatus,
    BlockRelevance,
    InputNoteRecord,
    NoteFilter,
    OutputNoteRecord,
    Store,
    StoreError,
    TransactionFilter,
};
use miden_client::sync::{NoteTagRecord, StateSyncUpdate};
use miden_client::transaction::{
    BatchStoreUpdate,
    TransactionId,
    TransactionLogs,
    TransactionRecord,
    TransactionStoreUpdate,
};
use miden_client::utils::RwLock;
use miden_client::{Felt, Word};
use miden_client_core::store::{
    AccountRecord,
    AccountStorageFilter,
    ClientAccountType,
    InputNoteCursor,
    PartialBlockchainFilter,
};
use miden_processor::LoadedMastForest;
use miden_protocol::MastForest;
use miden_protocol::block::code_tree::{CodeTree, CodeTreeRoot, CodeWitness};
use miden_protocol::code::ProcedureRoot;
use miden_protocol::vm::Package;
use serde::de::Error;
use serde::{Deserialize, Deserializer};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, js_sys};

pub mod account;
pub mod auth;
mod bytes;
pub mod chain_data;
mod code;
pub mod export;
mod forest;
pub mod import;
pub mod note;
mod promise;
mod pswap;
pub mod settings;
pub mod sync;
pub mod transaction;

use forest::AccountForest;
pub use promise::js_error_message;

pub(crate) const CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

#[wasm_bindgen(module = "/src/js/utils.js")]
extern "C" {
    #[wasm_bindgen(js_name = logWebStoreError)]
    fn log_web_store_error(error: JsValue, error_context: alloc::string::String);
}

// Initialize IndexedDB
#[wasm_bindgen(module = "/src/js/schema.js")]
extern "C" {
    /// Opens the database, or joins the connection already open under `network`, and counts the
    /// caller as one holder of it. Returns the database ID (network name) which can be used to
    /// look up the database.
    #[wasm_bindgen(js_name = openDatabase)]
    fn open_database(network: &str, client_version: &str) -> js_sys::Promise;

    #[wasm_bindgen(js_name = openDatabaseWithOptions)]
    fn open_database_with_options(
        network: &str,
        client_version: &str,
        options: JsValue,
    ) -> js_sys::Promise;

    /// Releases one holder of the database opened under `network`; the last one closes it.
    #[wasm_bindgen(js_name = closeDatabase)]
    fn close_database(network: &str, holder: Option<String>);
}

/// `IdxdbStore` provides an `IndexedDB`-backed implementation of the Store trait.
///
/// The database reference is stored in a JavaScript registry and looked up by
/// `database_id` when needed. This avoids storing `JsValue` references in Rust
/// which would prevent the struct from being Send + Sync.
pub struct IdxdbStore {
    database_id: String,
    storage_holder: Option<String>,
    smt_forest: RwLock<AccountForest>,
    /// The code tree, built from the code registry on the first read. See [`code`].
    code_tree: RwLock<Option<Arc<CodeTree>>>,
}

impl IdxdbStore {
    pub async fn new(database_name: String) -> Result<IdxdbStore, JsValue> {
        Self::new_with_options(database_name, None).await
    }

    pub async fn new_with_options(
        database_name: String,
        options: Option<JsValue>,
    ) -> Result<IdxdbStore, JsValue> {
        // Built before the open: once the open counts this store as a holder, only `Drop`
        // releases it, so nothing after the open may fail.
        let smt_forest = AccountForest::new().map_err(|e| {
            JsValue::from(JsError::new(&format!("Failed to create SMT forest: {e:?}")))
        })?;

        let storage_holder = if let Some(options) = options {
            let holder =
                JsFuture::from(open_database_with_options(&database_name, CLIENT_VERSION, options))
                    .await?;
            Some(
                holder
                    .as_string()
                    .ok_or_else(|| JsValue::from_str("Invalid IndexedDB holder"))?,
            )
        } else {
            JsFuture::from(open_database(&database_name, CLIENT_VERSION)).await?;
            None
        };

        Ok(IdxdbStore {
            database_id: database_name,
            storage_holder,
            smt_forest: RwLock::new(smt_forest),
            code_tree: RwLock::new(None),
        })
    }

    /// Returns the database ID as a string slice for passing to JS functions.
    pub(crate) fn db_id(&self) -> &str {
        self.database_id.as_str()
    }
}

/// Releases this store's hold on the `IndexedDB` connection it opened, so the connection closes
/// once no store on the same name is left, whether the owning client is released by `free()` or
/// by the `FinalizationRegistry`.
impl Drop for IdxdbStore {
    fn drop(&mut self) {
        close_database(&self.database_id, self.storage_holder.take());
    }
}

#[async_trait::async_trait(?Send)]
impl Store for IdxdbStore {
    fn identifier(&self) -> &str {
        &self.database_id
    }

    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    fn get_current_timestamp(&self) -> Option<u64> {
        Some(current_timestamp_u64())
    }

    // SYNC
    // --------------------------------------------------------------------------------------------
    async fn get_note_tags(&self) -> Result<Vec<NoteTagRecord>, StoreError> {
        self.get_note_tags().await
    }

    async fn add_note_tag(&self, tag: NoteTagRecord) -> Result<bool, StoreError> {
        self.add_note_tag(tag).await
    }

    async fn remove_note_tag(&self, tag: NoteTagRecord) -> Result<usize, StoreError> {
        self.remove_note_tag(tag).await
    }

    async fn get_sync_height(&self) -> Result<BlockNumber, StoreError> {
        self.get_sync_height().await
    }

    async fn apply_state_sync(&self, state_sync_update: StateSyncUpdate) -> Result<(), StoreError> {
        self.apply_state_sync(state_sync_update).await
    }

    // TRANSACTIONS
    // --------------------------------------------------------------------------------------------

    async fn get_transactions(
        &self,
        transaction_filter: TransactionFilter,
    ) -> Result<Vec<TransactionRecord>, StoreError> {
        self.get_transactions(transaction_filter).await
    }

    async fn get_transaction_logs(
        &self,
        transaction_id: TransactionId,
    ) -> Result<Option<TransactionLogs>, StoreError> {
        self.get_transaction_logs(transaction_id).await
    }

    async fn apply_transaction(&self, tx_update: TransactionStoreUpdate) -> Result<(), StoreError> {
        self.apply_transaction(tx_update).await
    }

    async fn apply_transaction_batch(
        &self,
        batch_update: BatchStoreUpdate,
    ) -> Result<(), StoreError> {
        self.apply_transaction_batch_atomic(batch_update).await
    }

    // NOTES
    // --------------------------------------------------------------------------------------------
    async fn get_input_notes(
        &self,
        filter: NoteFilter,
    ) -> Result<Vec<InputNoteRecord>, StoreError> {
        self.get_input_notes(filter).await
    }

    async fn get_output_notes(
        &self,
        note_filter: NoteFilter,
    ) -> Result<Vec<OutputNoteRecord>, StoreError> {
        self.get_output_notes(note_filter).await
    }

    async fn get_input_note_after(
        &self,
        filter: NoteFilter,
        consumer: AccountId,
        block_start: Option<BlockNumber>,
        block_end: Option<BlockNumber>,
        cursor: Option<InputNoteCursor>,
    ) -> Result<Option<InputNoteRecord>, StoreError> {
        self.get_input_note_after(filter, consumer, block_start, block_end, cursor)
            .await
    }

    async fn upsert_input_notes(&self, notes: &[InputNoteRecord]) -> Result<(), StoreError> {
        self.upsert_input_notes(notes).await
    }

    async fn get_note_script(&self, script_root: Word) -> Result<NoteScript, StoreError> {
        self.get_note_script(script_root).await
    }

    async fn upsert_note_scripts(&self, note_scripts: &[NoteScript]) -> Result<(), StoreError> {
        self.upsert_note_scripts(note_scripts).await
    }

    // CHAIN DATA
    // --------------------------------------------------------------------------------------------

    async fn insert_block_header(
        &self,
        block_header: &BlockHeader,
        nodes: &[(InOrderIndex, Word)],
        has_client_notes: bool,
    ) -> Result<(), StoreError> {
        self.insert_block_header(block_header, nodes, has_client_notes).await
    }

    async fn get_block_headers(
        &self,
        block_numbers: &BTreeSet<BlockNumber>,
    ) -> Result<Vec<(BlockHeader, BlockRelevance)>, StoreError> {
        self.get_block_headers(block_numbers).await
    }

    async fn get_tracked_block_headers(&self) -> Result<Vec<BlockHeader>, StoreError> {
        self.get_tracked_block_headers().await
    }

    async fn get_tracked_block_header_numbers(&self) -> Result<BTreeSet<usize>, StoreError> {
        self.get_tracked_block_header_numbers().await
    }

    async fn get_partial_blockchain_nodes(
        &self,
        filter: PartialBlockchainFilter,
    ) -> Result<BTreeMap<InOrderIndex, Word>, StoreError> {
        self.get_partial_blockchain_nodes(filter).await
    }

    async fn get_current_blockchain_peaks(&self) -> Result<MmrPeaks, StoreError> {
        self.get_current_blockchain_peaks().await
    }

    async fn get_blockchain_peaks_by_block_num(
        &self,
        block_num: BlockNumber,
    ) -> Result<Option<MmrPeaks>, StoreError> {
        self.get_blockchain_peaks_by_block_num(block_num).await
    }

    async fn untrack_and_prune_irrelevant_blocks(
        &self,
        blocks_to_untrack: &[BlockNumber],
        node_indices_to_remove: &[InOrderIndex],
    ) -> Result<(), StoreError> {
        self.prune_irrelevant_blocks(blocks_to_untrack, node_indices_to_remove).await
    }

    async fn prune_account_history(
        &self,
        account_id: AccountId,
        up_to_nonce: Felt,
    ) -> Result<usize, StoreError> {
        self.prune_account_history(account_id, up_to_nonce).await
    }

    async fn prune_chain_anchors(&self, up_to_block: BlockNumber) -> Result<usize, StoreError> {
        self.prune_chain_anchors(up_to_block).await
    }

    // ACCOUNTS
    // --------------------------------------------------------------------------------------------

    async fn insert_account(
        &self,
        account: &Account,
        initial_address: Address,
        client_account_type: ClientAccountType,
    ) -> Result<(), StoreError> {
        self.insert_account(account, initial_address, client_account_type).await
    }

    async fn update_account(&self, new_account_state: &Account) -> Result<(), StoreError> {
        self.update_account(new_account_state).await
    }

    async fn get_account_ids(&self) -> Result<Vec<AccountId>, StoreError> {
        self.get_account_ids().await
    }

    async fn get_account_headers(&self) -> Result<Vec<(AccountHeader, AccountStatus)>, StoreError> {
        self.get_account_headers().await
    }

    async fn get_account_header(
        &self,
        account_id: AccountId,
    ) -> Result<Option<(AccountHeader, AccountStatus)>, StoreError> {
        self.get_account_header(account_id).await
    }

    async fn get_account_header_by_commitment(
        &self,
        account_commitment: Word,
    ) -> Result<Option<AccountHeader>, StoreError> {
        self.get_account_header_by_commitment(account_commitment).await
    }

    async fn get_account(
        &self,
        account_id: AccountId,
    ) -> Result<Option<AccountRecord>, StoreError> {
        self.get_account(account_id).await
    }

    async fn get_account_code(
        &self,
        account_id: AccountId,
    ) -> Result<Option<AccountCode>, StoreError> {
        self.get_account_code_for_account(account_id).await
    }

    async fn get_minimal_partial_account(
        &self,
        account_id: AccountId,
    ) -> Result<Option<AccountRecord>, StoreError> {
        self.get_minimal_partial_account(account_id).await
    }

    async fn upsert_foreign_account_code(
        &self,
        account_id: AccountId,
        code: AccountCode,
    ) -> Result<(), StoreError> {
        self.upsert_foreign_account_code(account_id, code).await
    }

    async fn get_foreign_account_code(
        &self,
        account_ids: Vec<AccountId>,
    ) -> Result<BTreeMap<AccountId, AccountCode>, StoreError> {
        self.get_foreign_account_code(account_ids).await
    }

    async fn get_unspent_input_note_nullifiers(&self) -> Result<Vec<Nullifier>, StoreError> {
        self.get_unspent_input_note_nullifiers().await
    }

    async fn get_account_vault(&self, account_id: AccountId) -> Result<AssetVault, StoreError> {
        self.get_account_vault(account_id).await
    }

    async fn get_account_storage(
        &self,
        account_id: AccountId,
        filter: AccountStorageFilter,
    ) -> Result<AccountStorage, StoreError> {
        self.get_account_storage(account_id, filter).await
    }

    async fn get_account_asset(
        &self,
        account_id: AccountId,
        vault_id: AssetId,
    ) -> Result<Option<(Asset, AssetWitness)>, StoreError> {
        self.get_account_asset(account_id, vault_id).await
    }

    async fn get_account_map_item(
        &self,
        account_id: AccountId,
        slot_name: StorageSlotName,
        key: StorageMapKey,
    ) -> Result<(Word, StorageMapWitness), StoreError> {
        self.get_account_map_item(account_id, slot_name, key).await
    }

    async fn get_addresses_by_account_id(
        &self,
        account_id: AccountId,
    ) -> Result<Vec<Address>, StoreError> {
        self.get_account_addresses(account_id).await
    }

    async fn insert_address(
        &self,
        address: Address,
        account_id: AccountId,
    ) -> Result<(), StoreError> {
        // Tag registration moved upstream — `Self::add_note_tag` is the
        // caller's responsibility per the new trait contract.
        self.insert_address(address, &account_id).await
    }

    async fn remove_address(&self, address: Address) -> Result<bool, StoreError> {
        // Tag removal moved upstream — `Self::remove_note_tag` is the
        // caller's responsibility per the new trait contract.
        self.remove_address(address).await
    }

    // ACCOUNT WITNESSES
    // --------------------------------------------------------------------------------------------

    async fn track_account_witness(&self, account_id: AccountId) -> Result<bool, StoreError> {
        self.track_account_witness(account_id).await
    }

    async fn untrack_account_witness(&self, account_id: AccountId) -> Result<bool, StoreError> {
        self.untrack_account_witness(account_id).await
    }

    async fn tracked_account_witnesses(&self) -> Result<Vec<AccountId>, StoreError> {
        self.tracked_account_witnesses().await
    }

    async fn get_account_witness(
        &self,
        account_id: AccountId,
    ) -> Result<Option<AccountWitness>, StoreError> {
        self.get_account_witness(account_id).await
    }

    async fn update_account_witness(
        &self,
        account_id: AccountId,
        witness: &AccountWitness,
    ) -> Result<bool, StoreError> {
        self.update_account_witness(account_id, witness).await
    }

    // SETTINGS
    // --------------------------------------------------------------------------------------------

    async fn set_setting(&self, key: String, value: Vec<u8>) -> Result<(), StoreError> {
        self.set_setting(key, value).await
    }

    async fn get_setting(&self, key: String) -> Result<Option<Vec<u8>>, StoreError> {
        self.get_setting(key).await
    }

    async fn remove_setting(&self, key: String) -> Result<bool, StoreError> {
        self.remove_setting(key).await
    }

    async fn list_setting_keys(&self) -> Result<Vec<String>, StoreError> {
        self.list_setting_keys().await
    }

    // PSWAP
    // --------------------------------------------------------------------------------------------

    async fn get_pswap_lineage(
        &self,
        order_id: Felt,
    ) -> Result<Option<PswapLineageRecord>, StoreError> {
        self.get_pswap_lineage(order_id).await
    }

    async fn get_pswap_order_id_by_tip(&self, tip: NoteId) -> Result<Option<Felt>, StoreError> {
        self.get_pswap_order_id_by_tip(tip).await
    }

    async fn get_pswap_lineages(
        &self,
        filter: PswapLineageFilter,
    ) -> Result<Vec<PswapLineageRecord>, StoreError> {
        self.get_pswap_lineages(&filter).await
    }

    async fn upsert_pswap_lineage(&self, record: &PswapLineageRecord) -> Result<(), StoreError> {
        self.upsert_pswap_lineage(record).await
    }

    // TRANSPORT
    // --------------------------------------------------------------------------------------------

    async fn get_note_transport_sync_state(
        &self,
    ) -> Result<Option<NoteTransportSyncState>, StoreError> {
        self.get_note_transport_sync_state().await
    }

    async fn set_note_transport_sync_state(
        &self,
        state: &NoteTransportSyncState,
    ) -> Result<(), StoreError> {
        self.set_note_transport_sync_state(state).await
    }

    // PROTOCOL CONFIG
    // --------------------------------------------------------------------------------------------

    async fn get_protocol_config(
        &self,
        commitment: Word,
    ) -> Result<Option<ProtocolConfig>, StoreError> {
        self.get_protocol_config(commitment).await
    }

    async fn insert_protocol_config(&self, config: &ProtocolConfig) -> Result<(), StoreError> {
        self.insert_protocol_config(config).await
    }

    // CODE REGISTRY
    // --------------------------------------------------------------------------------------------

    async fn insert_procedures(&self, procedures: Vec<Arc<MastForest>>) -> Result<(), StoreError> {
        self.insert_procedures(procedures).await
    }

    async fn insert_procedures_with_debug_info(
        &self,
        packages: Vec<Arc<Package>>,
    ) -> Result<(), StoreError> {
        self.insert_procedures_with_debug_info(packages).await
    }

    async fn get_procedure(
        &self,
        procedure_root: ProcedureRoot,
    ) -> Result<Option<LoadedMastForest>, StoreError> {
        self.get_procedure(procedure_root).await
    }

    async fn get_procedure_witness(
        &self,
        procedure_root: ProcedureRoot,
    ) -> Result<CodeWitness, StoreError> {
        self.get_procedure_witness(procedure_root).await
    }

    async fn get_code_tree_root(&self) -> Result<CodeTreeRoot, StoreError> {
        self.get_code_tree_root().await
    }

    // RPC LIMITS
    // --------------------------------------------------------------------------------------------

    async fn get_rpc_limits(&self) -> Result<Option<RpcLimits>, StoreError> {
        self.get_rpc_limits().await
    }

    async fn set_rpc_limits(&self, limits: RpcLimits) -> Result<(), StoreError> {
        self.set_rpc_limits(limits).await
    }

    // TRANSACTION ENCRYPTION KEY
    // --------------------------------------------------------------------------------------------

    async fn get_transaction_encryption_key(
        &self,
    ) -> Result<Option<TransactionEncryptionKey>, StoreError> {
        self.get_transaction_encryption_key().await
    }

    async fn set_transaction_encryption_key(
        &self,
        key: &TransactionEncryptionKey,
    ) -> Result<(), StoreError> {
        self.set_transaction_encryption_key(key).await
    }

    async fn remove_transaction_encryption_key(&self) -> Result<(), StoreError> {
        self.remove_transaction_encryption_key().await
    }
}

// UTILS
// ================================================================================================

/// Returns the current UTC timestamp as `u64` (non-leap seconds since Unix epoch).
pub(crate) fn current_timestamp_u64() -> u64 {
    let now = chrono::Utc::now();
    u64::try_from(now.timestamp()).expect_throw("timestamp is always after epoch")
}

/// Helper function to decode a base64 string to a `Vec<u8>`.
pub(crate) fn base64_to_vec_u8_required<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
where
    D: Deserializer<'de>,
{
    let base64_str: String = Deserialize::deserialize(deserializer)?;
    general_purpose::STANDARD
        .decode(&base64_str)
        .map_err(|e| Error::custom(format!("Base64 decode error: {e}")))
}

/// Helper function to decode a base64 string to an `Option<Vec<u8>>`.
pub(crate) fn base64_to_vec_u8_optional<'de, D>(
    deserializer: D,
) -> Result<Option<Vec<u8>>, D::Error>
where
    D: Deserializer<'de>,
{
    let base64_str: Option<String> = Option::deserialize(deserializer)?;
    match base64_str {
        Some(str) => general_purpose::STANDARD
            .decode(&str)
            .map(Some)
            .map_err(|e| Error::custom(format!("Base64 decode error: {e}"))),
        None => Ok(None),
    }
}
