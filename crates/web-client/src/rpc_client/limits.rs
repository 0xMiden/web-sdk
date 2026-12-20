use js_export_macro::js_export;
use miden_client::rpc::RpcLimits as NativeRpcLimits;

use super::RpcClient;
use crate::js_error_with_context;
use crate::platform::JsErr;

/// Item limits for individual node RPC requests.
#[js_export]
pub struct RpcLimits(NativeRpcLimits);

#[js_export]
impl RpcLimits {
    /// Returns the maximum number of note IDs per `GetNotesById` request.
    #[js_export(js_name = "noteIdsLimit")]
    pub fn note_ids_limit(&self) -> u32 {
        self.0.note_ids_limit
    }

    /// Returns the maximum number of nullifier prefixes per `SyncNullifiers` request.
    #[js_export(js_name = "nullifiersLimit")]
    pub fn nullifiers_limit(&self) -> u32 {
        self.0.nullifiers_limit
    }

    /// Returns the maximum number of account IDs per `SyncTransactions` request.
    #[js_export(js_name = "accountIdsLimit")]
    pub fn account_ids_limit(&self) -> u32 {
        self.0.account_ids_limit
    }

    /// Returns the maximum number of note tags per `SyncNotes` request.
    #[js_export(js_name = "noteTagsLimit")]
    pub fn note_tags_limit(&self) -> u32 {
        self.0.note_tags_limit
    }

    /// Returns the maximum number of asset IDs per `GetAccount` vault request.
    #[js_export(js_name = "vaultAssetsLimit")]
    pub fn vault_assets_limit(&self) -> u32 {
        self.0.vault_assets_limit
    }
}

#[js_export]
impl RpcClient {
    /// Returns the node's per-request item limits, cached after the first successful query.
    #[js_export(js_name = "getRpcLimits")]
    pub async fn get_rpc_limits(&self) -> Result<RpcLimits, JsErr> {
        self.inner
            .get_rpc_limits()
            .await
            .map(RpcLimits)
            .map_err(|err| js_error_with_context(err, "failed to get RPC limits"))
    }
}
