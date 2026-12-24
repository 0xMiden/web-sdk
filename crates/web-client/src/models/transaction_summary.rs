use js_export_macro::js_export;
use miden_client::transaction::TransactionSummary as NativeTransactionSummary;
use miden_objects::proto;

use super::account_delta::AccountDelta;
use super::felt::Felt;
use super::input_notes::InputNotes;
use super::output_notes::OutputNotes;
use super::transaction_logs::TransactionLogs;
use super::word::Word;
use crate::platform::{JsBytes, JsErr};
use crate::serialization::encode_message;
use crate::serialization::summary::decode_transaction_summary;

/// Represents a transaction summary.
#[derive(Clone)]
#[js_export]
pub struct TransactionSummary(NativeTransactionSummary);

#[js_export]
impl TransactionSummary {
    /// Serializes the summary as the canonical `miden_objects` Protobuf
    /// `transaction.TransactionSummary` message.
    pub fn serialize(&self) -> JsBytes {
        encode_message(&proto::transaction::TransactionSummary::from(&self.0))
    }

    /// Deserializes a summary from bytes.
    ///
    /// A summary usually comes from a counterparty, such as the proposer of a multisig
    /// transaction, so a message with unused bytes is rejected.
    pub fn deserialize(bytes: JsBytes) -> Result<TransactionSummary, JsErr> {
        decode_transaction_summary(&bytes).map(TransactionSummary)
    }

    /// Returns the account delta described by the summary.
    #[js_export(js_name = "accountDelta")]
    pub fn account_delta(&self) -> Result<AccountDelta, JsErr> {
        Ok(self.0.account_delta().into())
    }

    /// Returns the input notes referenced by the summary.
    #[js_export(js_name = "inputNotes")]
    pub fn input_notes(&self) -> Result<InputNotes, JsErr> {
        Ok(self.0.input_notes().into())
    }

    /// Returns the output notes referenced by the summary.
    ///
    /// NOTE: for a single-signature account this includes the `TX_FEE` note on any chain whose
    /// `verification_base_fee` is non-zero. Its auth procedure pays the fee before it builds the
    /// summary, so the fee note is inside what the signer signs over. A UI that renders this list
    /// for confirmation shows the fee note alongside the notes the user asked for, and should
    /// label it rather than present it as one of theirs.
    ///
    /// The multisig auth procedures pay the fee after the signature check, so the summary of a
    /// multisig has no fee note. It binds a max fee instead, as the second of `userParams`.
    #[js_export(js_name = "outputNotes")]
    pub fn output_notes(&self) -> Result<OutputNotes, JsErr> {
        Ok(self.0.output_notes().into())
    }

    /// Returns the six user-defined elements bound by the summary commitment.
    ///
    /// The protocol assigns no meaning to these elements. A caller that uses some of them as a
    /// salt for replay protection reads back what it wrote.
    #[js_export(js_name = "userParams")]
    pub fn user_params(&self) -> Vec<Felt> {
        self.0.user_params().as_elements().iter().map(Into::into).collect()
    }

    /// Returns the number of the block bound by this summary. See `blockCommitment`.
    #[js_export(js_name = "blockNum")]
    pub fn block_num(&self) -> u32 {
        self.0.block_number().as_u32()
    }

    /// Returns the transaction logs bound by the summary commitment.
    pub fn logs(&self) -> TransactionLogs {
        self.0.logs().clone().into()
    }

    /// Returns the commitment of the block bound by this summary.
    ///
    /// Signed into the summary, so every signer commits to this block. It is the reference block
    /// of the execution, unless the auth procedure binds another block, as the multisig
    /// components do with the bound block of their auth args.
    #[js_export(js_name = "blockCommitment")]
    pub fn block_commitment(&self) -> Word {
        self.0.block_commitment().into()
    }

    /// Returns the number of blocks after the reference block within which the transaction
    /// must be included.
    ///
    /// Returns 0 when no expiration was set, meaning the transaction never expires — not that it
    /// expires immediately. Treat a deadline as `blockNum() + delta` only when `delta != 0`.
    #[js_export(js_name = "expirationDelta")]
    pub fn expiration_delta(&self) -> u16 {
        self.0.expiration_delta()
    }

    /// Computes the commitment to this `TransactionSummary`.
    #[js_export(js_name = "toCommitment")]
    pub fn to_commitment(&self) -> Word {
        self.0.to_commitment().into()
    }
}

// CONVERSIONS
// ================================================================================================

impl From<TransactionSummary> for NativeTransactionSummary {
    fn from(transaction_summary: TransactionSummary) -> Self {
        transaction_summary.0
    }
}

impl From<&TransactionSummary> for NativeTransactionSummary {
    fn from(transaction_summary: &TransactionSummary) -> Self {
        transaction_summary.0.clone()
    }
}

impl From<NativeTransactionSummary> for TransactionSummary {
    fn from(transaction_summary: NativeTransactionSummary) -> Self {
        TransactionSummary(transaction_summary)
    }
}

impl From<&NativeTransactionSummary> for TransactionSummary {
    fn from(transaction_summary: &NativeTransactionSummary) -> Self {
        TransactionSummary(transaction_summary.clone())
    }
}

impl_napi_from_value!(TransactionSummary);
