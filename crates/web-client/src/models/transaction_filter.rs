use alloc::vec::Vec;

use js_export_macro::js_export;
use miden_client::account::AccountId as NativeAccountId;
use miden_client::store::{TransactionFilter as NativeTransactionFilter, TransactionFilterQuery};
use miden_client::transaction::{TransactionId as NativeTransactionId, TransactionStatusVariant};

use super::transaction_id::TransactionId;
use crate::platform::{JsErr, from_str_err};

/// Filter used when querying stored transactions.
#[derive(Clone)]
#[js_export]
pub struct TransactionFilter(NativeTransactionFilter);

#[js_export]
impl TransactionFilter {
    /// Matches all transactions.
    pub fn all() -> TransactionFilter {
        TransactionFilter(NativeTransactionFilter::All)
    }

    /// Matches specific transaction IDs.
    pub fn ids(ids: Vec<TransactionId>) -> TransactionFilter {
        let native_transaction_ids: Vec<NativeTransactionId> =
            ids.into_iter().map(Into::into).collect();
        TransactionFilter(NativeTransactionFilter::Ids(native_transaction_ids))
    }

    /// Matches transactions that are not yet committed.
    pub fn uncommitted() -> TransactionFilter {
        TransactionFilter(NativeTransactionFilter::Uncommitted)
    }

    /// Matches the transactions executed by `account_id` (hex) in `status` (`"pending"`,
    /// `"committed"` or `"discarded"`), newest first, keeping at most `limit` of them. An omitted
    /// criterion matches every transaction.
    pub fn query(
        account_id: Option<String>,
        status: Option<String>,
        limit: Option<u32>,
    ) -> Result<TransactionFilter, JsErr> {
        let account_id = account_id
            .map(|hex| {
                NativeAccountId::from_hex(&hex)
                    .map_err(|err| from_str_err(&format!("Invalid account ID: {err}")))
            })
            .transpose()?;
        let status = status
            .map(|status| match status.as_str() {
                "pending" => Ok(TransactionStatusVariant::Pending),
                "committed" => Ok(TransactionStatusVariant::Committed),
                "discarded" => Ok(TransactionStatusVariant::Discarded),
                other => Err(from_str_err(&format!("Unknown transaction status: {other}"))),
            })
            .transpose()?;
        // The store applies the query: it selects by status, keeps the records of the account,
        // orders them from the newest to the oldest and keeps at most `limit` of them.
        Ok(TransactionFilter(NativeTransactionFilter::Query(TransactionFilterQuery {
            account_id,
            status,
            limit,
        })))
    }
}

// CONVERSIONS
// ================================================================================================

impl From<TransactionFilter> for NativeTransactionFilter {
    fn from(filter: TransactionFilter) -> Self {
        filter.0
    }
}

impl From<&TransactionFilter> for NativeTransactionFilter {
    fn from(filter: &TransactionFilter) -> Self {
        filter.0.clone()
    }
}

impl_napi_from_value!(TransactionFilter);
