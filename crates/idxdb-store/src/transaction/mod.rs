use alloc::collections::BTreeMap;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use miden_client::Word;
use miden_client::note::BlockNumber;
use miden_client::store::{StoreError, TransactionFilter, TransactionFilterQuery};
use miden_client::sync::{NoteTagRecord, NoteTagSource};
use miden_client::transaction::{
    BatchStoreUpdate,
    ExecutedTransaction,
    TransactionDetails,
    TransactionId,
    TransactionLogs,
    TransactionRecord,
    TransactionScript,
    TransactionStatus,
    TransactionStatusVariant,
    TransactionStoreUpdate,
};
use miden_client_core::store::NoteUpdates;
use miden_client_proto::decode_unchecked;
use serde::Serialize;
use wasm_bindgen::JsValue;
use wasm_bindgen_futures::js_sys;

use super::IdxdbStore;
use super::account::utils::{creation_account_from_patch, patch_code_bytes};
use super::account::{JsStorageMapEntry, JsStorageSlot, JsVaultAsset};
use super::note::utils::{
    SerializedInputNoteData,
    SerializedOutputNoteData,
    serialize_input_note,
    serialize_output_note,
};
use crate::bytes::ToStoreBytes;
use crate::promise::await_js;
use crate::sync::JsAccountUpdate;

mod js_bindings;
use js_bindings::{
    idxdb_apply_transaction_batch,
    idxdb_get_transaction_logs,
    idxdb_get_transactions,
};

mod models;
use models::{TransactionIdxdbObject, TransactionLogIdxdbObject};

pub mod utils;
use utils::{
    SerializedTransactionData,
    SerializedTransactionLog,
    build_transaction_record,
    serialize_transaction_logs,
    serialize_transaction_record,
    transaction_logs_from_idxdb,
};

// BATCH PAYLOAD TYPES
// ================================================================================================

/// Serializable representation of the TS `JsFullAccountState` interface.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchFullAccountState {
    account_id: String,
    nonce: String,
    storage_slots: Vec<JsStorageSlot>,
    storage_map_entries: Vec<JsStorageMapEntry>,
    assets: Vec<JsVaultAsset>,
    code_root: String,
    storage_root: String,
    vault_root: String,
    committed: bool,
    account_commitment: String,
    #[serde(with = "serde_bytes", skip_serializing_if = "Option::is_none")]
    account_seed: Option<Vec<u8>>,
    #[serde(with = "serde_bytes", skip_serializing_if = "Vec::is_empty")]
    code: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum BatchAccountState {
    Full {
        account: BatchFullAccountState,
    },
    Delta {
        #[serde(rename = "accountId")]
        account_id: String,
        nonce: String,
        #[serde(rename = "updatedSlots")]
        updated_slots: Vec<JsStorageSlot>,
        #[serde(rename = "changedMapEntries")]
        changed_map_entries: Vec<JsStorageMapEntry>,
        #[serde(rename = "changedAssets")]
        changed_assets: Vec<JsVaultAsset>,
        #[serde(rename = "codeRoot")]
        code_root: String,
        #[serde(rename = "storageRoot")]
        storage_root: String,
        #[serde(rename = "vaultRoot")]
        vault_root: String,
        committed: bool,
        commitment: String,
        #[serde(with = "serde_bytes", skip_serializing_if = "Vec::is_empty")]
        code: Vec<u8>,
    },
}

/// Serializable representation of the TS `JsBatchNoteTag` interface.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchNoteTag {
    #[serde(with = "serde_bytes")]
    tag: Vec<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_note_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_subscription_key: Option<String>,
}

/// Serializable representation of the TS `JsBatchUpdatePayload` interface.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchUpdatePayload {
    initial_account_commitment: String,
    transaction_record: SerializedTransactionData,
    transaction_logs: Vec<SerializedTransactionLog>,
    account_state: BatchAccountState,
    input_notes: Vec<SerializedInputNoteData>,
    output_notes: Vec<SerializedOutputNoteData>,
    tags: Vec<BatchNoteTag>,
}

/// Applies a [`TransactionFilterQuery`] to decoded records, as the `SQLite` store does: it keeps
/// the records that match the account and the status, orders them from the newest to the oldest,
/// and keeps at most `limit` of them. The transaction ID breaks a tie between equal creation times,
/// so the order is stable.
fn apply_transaction_query(records: &mut Vec<TransactionRecord>, query: &TransactionFilterQuery) {
    if let Some(account_id) = query.account_id {
        records.retain(|record| record.details.account_id == account_id);
    }
    if let Some(status) = query.status {
        records.retain(|record| record.status.variant() == status);
    }
    records.sort_by(|a, b| {
        b.details
            .creation_timestamp
            .cmp(&a.details.creation_timestamp)
            .then_with(|| b.id.as_bytes().cmp(&a.id.as_bytes()))
    });
    if let Some(limit) = query.limit {
        records.truncate(limit as usize);
    }
}

impl IdxdbStore {
    pub async fn get_transactions(
        &self,
        filter: TransactionFilter,
    ) -> Result<Vec<TransactionRecord>, StoreError> {
        let filter_as_str = match &filter {
            TransactionFilter::All => "All",
            TransactionFilter::Uncommitted => "Uncommitted",
            TransactionFilter::Ids(ids) => &{
                let ids_str =
                    ids.iter().map(ToString::to_string).collect::<Vec<String>>().join(",");
                format!("Ids:{ids_str}")
            },
            // The status is the only criterion of a query that the JS side can select by, and it
            // has an index for the pending transactions alone. `apply_transaction_query` applies
            // the whole query to the decoded records.
            TransactionFilter::Query(query) => match query.status {
                Some(TransactionStatusVariant::Pending) => "Uncommitted",
                _ => "All",
            },
            _ => {
                return Err(StoreError::DatabaseError(format!(
                    "unsupported transaction filter: {filter:?}"
                )));
            },
        };

        let promise = idxdb_get_transactions(self.db_id(), filter_as_str.to_string());
        let transactions_idxdb: Vec<TransactionIdxdbObject> =
            await_js(promise, "failed to get transactions").await?;

        let transaction_records: Result<Vec<TransactionRecord>, StoreError> = transactions_idxdb
            .into_iter()
            .map(|tx_idxdb| {
                let id: Word = tx_idxdb.id.try_into()?;

                let details: TransactionDetails = decode_unchecked(&tx_idxdb.details)?;

                let script: Option<TransactionScript> = if tx_idxdb.script_root.is_some() {
                    let tx_script = tx_idxdb
                        .tx_script
                        .map(|script| decode_unchecked::<TransactionScript>(&script))
                        .transpose()?
                        .ok_or(StoreError::DatabaseError(
                            "transaction script missing from store despite script_root being set"
                                .into(),
                        ))?;

                    Some(tx_script)
                } else {
                    None
                };

                let status: TransactionStatus = decode_unchecked(&tx_idxdb.status)?;

                Ok(TransactionRecord {
                    id: TransactionId::from_raw(id),
                    details,
                    script,
                    status,
                })
            })
            .collect();
        let mut transaction_records = transaction_records?;

        if let TransactionFilter::Query(query) = &filter {
            apply_transaction_query(&mut transaction_records, query);
        }

        Ok(transaction_records)
    }

    /// Retrieves the logs that a stored transaction emitted, in emission order.
    ///
    /// Returns `None` if the store does not hold the transaction.
    pub async fn get_transaction_logs(
        &self,
        transaction_id: TransactionId,
    ) -> Result<Option<TransactionLogs>, StoreError> {
        let promise = idxdb_get_transaction_logs(self.db_id(), transaction_id.as_word().to_hex());
        let rows: Option<Vec<TransactionLogIdxdbObject>> =
            await_js(promise, "failed to get transaction logs").await?;

        rows.map(transaction_logs_from_idxdb).transpose()
    }

    pub async fn apply_transaction(
        &self,
        tx_update: TransactionStoreUpdate,
    ) -> Result<(), StoreError> {
        self.apply_executed_transactions(
            core::slice::from_ref(tx_update.executed_transaction()),
            tx_update.submission_height(),
            tx_update.note_updates(),
            tx_update.new_tags(),
        )
        .await
    }

    /// Applies a batch update atomically in a single Dexie transaction.
    pub async fn apply_transaction_batch_atomic(
        &self,
        batch_update: BatchStoreUpdate,
    ) -> Result<(), StoreError> {
        self.apply_executed_transactions(
            batch_update.executed_transactions(),
            batch_update.submission_height(),
            batch_update.note_updates(),
            batch_update.new_tags(),
        )
        .await
    }

    /// Writes the transactions in order, then the note updates and the tags, in a single Dexie
    /// transaction.
    async fn apply_executed_transactions(
        &self,
        transactions: &[ExecutedTransaction],
        submission_height: BlockNumber,
        note_updates: &NoteUpdates,
        new_tags: &[NoteTagRecord],
    ) -> Result<(), StoreError> {
        if transactions.is_empty() {
            return Ok(());
        }
        let mut expected = BTreeMap::new();
        // Read every persisted input before staging any forest updates.
        for tx in transactions {
            let id = tx.account_id();
            let commitment = if let Some(commitment) = expected.get(&id) {
                *commitment
            } else {
                self.current_account_header(id).await?.to_commitment()
            };
            if tx.initial_account().to_commitment() != commitment {
                return Err(StoreError::DatabaseError(format!(
                    "transaction input account commitment does not match state for {id}",
                )));
            }
            expected.insert(id, tx.final_account().to_commitment());
        }
        let serializer = serde_wasm_bindgen::Serializer::new();
        let js_array = js_sys::Array::new();
        let last = transactions.len() - 1;
        for (index, tx) in transactions.iter().enumerate() {
            let mut payload = self.prepare_transaction_for_batch(tx, submission_height)?;
            // The JS side writes the notes and tags of a payload after its account state, so the
            // last payload carries them and they are written after every transaction.
            if index == last {
                payload.input_notes = note_updates
                    .input_notes()
                    .iter()
                    .map(|u| serialize_input_note(u.inner()))
                    .collect();
                payload.output_notes = note_updates
                    .output_notes()
                    .iter()
                    .map(|u| serialize_output_note(u.inner()))
                    .collect();
                payload.tags = new_tags.iter().map(batch_note_tag).collect();
            }
            let value = payload.serialize(&serializer).map_err(|error| {
                StoreError::DatabaseError(format!("serialization error: {error}"))
            })?;
            js_array.push(&value);
        }
        // A failed write leaves the staged forest ahead of the tables, which its readers detect.
        let promise = idxdb_apply_transaction_batch(self.db_id(), JsValue::from(js_array));
        crate::promise::await_ok(promise, "batch apply").await
    }

    /// Pre-computes all SMT work for a single transaction and builds the serializable payload
    /// for the batch JS call, without notes or tags.
    fn prepare_transaction_for_batch(
        &self,
        executed_tx: &ExecutedTransaction,
        submission_height: BlockNumber,
    ) -> Result<BatchUpdatePayload, StoreError> {
        let patch = executed_tx.account_patch();
        let final_header = executed_tx.final_account();
        let account_id = executed_tx.account_id();

        // Build transaction record payload via the shared serializer.
        let record = build_transaction_record(executed_tx, submission_height);
        let transaction_record = serialize_transaction_record(&record);

        // Build the payload and advance the forest. Later updates in the batch read the forest, so
        // each sees the earlier ones' state even though nothing has been written yet.
        let account_state = if let Some(account) = creation_account_from_patch(patch, final_header)?
        {
            self.smt_forest.write().rebuild_account(&account)?;

            // The same full-account shape the sync path writes, seed included.
            let update = JsAccountUpdate::from_account(&account, account.seed());

            BatchAccountState::Full {
                account: BatchFullAccountState {
                    account_id: update.account_id,
                    nonce: update.nonce,
                    storage_slots: update.storage_slots,
                    storage_map_entries: update.storage_map_entries,
                    assets: update.assets,
                    code_root: update.code_root,
                    storage_root: update.storage_root,
                    vault_root: update.vault_root,
                    committed: update.committed,
                    account_commitment: update.account_commitment,
                    account_seed: update.account_seed,
                    code: update.code,
                },
            }
        } else {
            let code = patch_code_bytes(patch, final_header)?;
            let (js_slots, js_map_entries, js_assets) =
                self.prepare_patch_write(final_header, patch)?;

            BatchAccountState::Delta {
                account_id: account_id.to_string(),
                nonce: final_header.nonce().to_string(),
                updated_slots: js_slots,
                changed_map_entries: js_map_entries,
                changed_assets: js_assets,
                code_root: final_header.code_commitment().to_string(),
                storage_root: final_header.storage_commitment().to_string(),
                vault_root: final_header.vault_root().to_string(),
                committed: account_id.is_public(),
                commitment: final_header.to_commitment().to_string(),
                code,
            }
        };

        let payload = BatchUpdatePayload {
            initial_account_commitment: executed_tx.initial_account().to_commitment().to_string(),
            transaction_record,
            transaction_logs: serialize_transaction_logs(executed_tx.logs()),
            account_state,
            input_notes: Vec::new(),
            output_notes: Vec::new(),
            tags: Vec::new(),
        };

        Ok(payload)
    }
}

fn batch_note_tag(tag_record: &NoteTagRecord) -> BatchNoteTag {
    let (source_note_id, source_account_id, source_subscription_key) = match &tag_record.source {
        NoteTagSource::Note(note_id) => (Some(note_id.to_hex()), None, None),
        NoteTagSource::Account(acc_id) => (None, Some(acc_id.to_hex()), None),
        NoteTagSource::Subscription(key) => (None, None, Some(key.to_hex())),
        NoteTagSource::User => (None, None, None),
    };
    BatchNoteTag {
        tag: tag_record.tag.to_store_bytes(),
        source_note_id,
        source_account_id,
        source_subscription_key,
    }
}
