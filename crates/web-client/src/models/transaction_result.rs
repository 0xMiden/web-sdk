use js_export_macro::js_export;
use miden_client::transaction::TransactionResult as NativeTransactionResult;

use crate::models::executed_transaction::ExecutedTransaction;
use crate::models::transaction_id::TransactionId;
use crate::models::transaction_request::note_details_and_tag::NoteDetailsAndTag;
use crate::platform::{JsBytes, JsErr};
use crate::serialization::{decode_proto, encode_proto};

/// Represents the result of executing a transaction by the client.
///
/// It contains an `ExecutedTransaction`, and a list of `future_notes`
/// that we expect to receive in the future (you can check at swap notes for an example of this).
#[derive(Clone)]
#[js_export]
pub struct TransactionResult {
    result: NativeTransactionResult,
}

#[js_export]
impl TransactionResult {
    /// Returns the ID of the transaction.
    pub fn id(&self) -> TransactionId {
        self.result.id().into()
    }

    /// Returns the executed transaction.
    #[js_export(js_name = "executedTransaction")]
    pub fn executed_transaction(&self) -> ExecutedTransaction {
        self.result.executed_transaction().clone().into()
    }

    /// Returns notes that are expected to be created as a result of follow-up executions.
    #[js_export(js_name = "futureNotes")]
    pub fn future_notes(&self) -> Vec<NoteDetailsAndTag> {
        self.result
            .future_notes()
            .iter()
            .cloned()
            .map(|(note_details, note_tag)| {
                NoteDetailsAndTag::new(note_details.into(), note_tag.into())
            })
            .collect()
    }

    /// Serializes the transaction result into bytes, as the `miden-client-proto`
    /// `TransactionResult` message. The bytes keep the execution witness that proving needs.
    pub fn serialize(&self) -> JsBytes {
        encode_proto(&self.result)
    }

    /// Deserializes a transaction result from bytes.
    ///
    /// The transaction inputs are not authenticated against a trusted chain. Decode only bytes
    /// from a trusted source, such as the worker of this client.
    pub fn deserialize(bytes: JsBytes) -> Result<TransactionResult, JsErr> {
        decode_proto::<NativeTransactionResult>(&bytes).map(TransactionResult::from)
    }
}

impl TransactionResult {
    pub(crate) fn new(result: NativeTransactionResult) -> Self {
        Self { result }
    }

    pub(crate) fn native(&self) -> &NativeTransactionResult {
        &self.result
    }
}

impl From<NativeTransactionResult> for TransactionResult {
    fn from(result: NativeTransactionResult) -> Self {
        Self::new(result)
    }
}
