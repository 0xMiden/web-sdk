use js_export_macro::js_export;
use miden_client::rpc::domain::account_vault::AccountVaultInfo as NativeAccountVaultInfo;

use super::RpcClient;
use crate::js_error_with_context;
use crate::models::account_id::AccountId;
use crate::models::account_patch::vault::AccountVaultPatch;
use crate::platform::{JsErr, from_str_err};

/// Account vault updates merged across a node-reported block range.
#[js_export]
pub struct AccountVaultInfo(NativeAccountVaultInfo);

#[js_export]
impl AccountVaultInfo {
    /// Returns the chain tip observed when the node processed the last page.
    #[js_export(js_name = "chainTip")]
    pub fn chain_tip(&self) -> u32 {
        self.0.chain_tip.as_u32()
    }

    /// Returns the last processed block number.
    #[js_export(js_name = "blockNum")]
    pub fn block_num(&self) -> u32 {
        self.0.block_number.as_u32()
    }

    /// Returns the absolute vault patch. The latest update or removal wins for each asset.
    #[js_export(js_name = "vaultPatch")]
    pub fn vault_patch(&self) -> AccountVaultPatch {
        (&self.0.vault_patch).into()
    }
}

#[js_export]
impl RpcClient {
    /// Fetches public account vault changes over an inclusive range, merging all response pages.
    /// The patch relies on trusting the node. Verify balances against authenticated account
    /// state when needed. The account ID remains usable and no local store is opened or updated.
    /// @param `block_from` - First block to scan, inclusive.
    /// @param `block_to` - Last inclusive block, between `block_from` and the node's chain tip.
    /// @param `account_id` - Public account whose vault changes to fetch.
    #[js_export(js_name = "syncAccountVault")]
    pub async fn sync_account_vault(
        &self,
        block_from: u32,
        block_to: u32,
        account_id: &AccountId,
    ) -> Result<AccountVaultInfo, JsErr> {
        if block_from > block_to {
            return Err(from_str_err("block_from must be less than or equal to block_to"));
        }

        self.inner
            .sync_account_vault(block_from.into(), block_to.into(), account_id.into())
            .await
            .map(AccountVaultInfo)
            .map_err(|err| js_error_with_context(err, "failed to sync account vault"))
    }
}
