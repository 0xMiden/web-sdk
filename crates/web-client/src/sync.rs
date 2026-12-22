use js_export_macro::js_export;
use miden_client::Client;
use miden_client::asset::{Asset as NativeAsset, FungibleAsset as NativeFungibleAsset};
use miden_client::note::{BlockNumber, SwapNote};

use crate::models::account_id::AccountId;
use crate::models::sync_summary::SyncSummary;
use crate::models::{NoteTag, NoteType};
use crate::platform::{JsErr, from_str_err, js_u64_to_u64, maybe_wrap_send};
use crate::{ClientAuth, WebClient, js_error_with_context};

#[js_export]
impl WebClient {
    #[js_export(js_name = "buildSwapTag")]
    pub fn build_swap_tag(
        note_type: NoteType,
        offered_asset_faucet_id: &AccountId,
        offered_asset_amount: JsU64,
        requested_asset_faucet_id: &AccountId,
        requested_asset_amount: JsU64,
    ) -> Result<NoteTag, JsErr> {
        let offered_asset_amount = js_u64_to_u64(offered_asset_amount)?;
        let offered_fungible_asset: NativeAsset =
            NativeFungibleAsset::new(offered_asset_faucet_id.into(), offered_asset_amount)
                .map_err(|err| {
                    js_error_with_context(err, "failed to create offered fungible asset")
                })?
                .into();

        let requested_asset_amount = js_u64_to_u64(requested_asset_amount)?;
        let requested_fungible_asset: NativeAsset =
            NativeFungibleAsset::new(requested_asset_faucet_id.into(), requested_asset_amount)
                .map_err(|err| {
                    js_error_with_context(err, "failed to create requested fungible asset")
                })?
                .into();

        let native_note_tag = SwapNote::create_tag(
            note_type.into(),
            &offered_fungible_asset,
            &requested_fungible_asset,
        );

        Ok(native_note_tag.into())
    }

    /// Internal implementation of `sync_state` (combined NTL + chain sync).
    ///
    /// This method performs the actual sync operation. Concurrent call coordination
    /// is handled at the JavaScript layer using the Web Locks API.
    ///
    /// **Note:** Do not call this method directly. Use `syncState()` from JavaScript instead,
    /// which provides proper coordination for concurrent calls.
    #[js_export(js_name = "syncStateImpl")]
    pub async fn sync_state_impl(&self) -> Result<SyncSummary, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;

        let sync_summary = maybe_wrap_send(client.sync_state())
            .await
            .map_err(|err| js_error_with_context(err, "failed to sync state"))?;
        prune_past_chain_anchors(client, sync_summary.block_num).await;

        Ok(sync_summary.into())
    }

    /// Internal implementation of `sync_chain` (on-chain-only sync). Use `syncChain()` from JS.
    #[js_export(js_name = "syncChainImpl")]
    pub async fn sync_chain_impl(&self) -> Result<SyncSummary, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;

        let sync_summary = maybe_wrap_send(client.sync_chain())
            .await
            .map_err(|err| js_error_with_context(err, "failed to sync chain"))?;
        prune_past_chain_anchors(client, sync_summary.block_num).await;

        Ok(sync_summary.into())
    }

    /// Internal implementation of `sync_note_transport`. Use `syncNoteTransport()` from JS.
    #[js_export(js_name = "syncNoteTransportImpl")]
    pub async fn sync_note_transport_impl(&self) -> Result<(), JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;

        maybe_wrap_send(client.sync_note_transport())
            .await
            .map_err(|err| js_error_with_context(err, "failed to sync note transport"))?;

        Ok(())
    }

    #[js_export(js_name = "getSyncHeight")]
    pub async fn get_sync_height(&self) -> Result<u32, JsErr> {
        let client = self.get_read_client()?;
        let sync_height = client
            .get_sync_height()
            .await
            .map_err(|err| js_error_with_context(err, "failed to get sync height"))?;

        Ok(sync_height.as_u32())
    }
}

/// Removes the chain MMR peaks that the store keeps for the sync heights before `sync_height`.
///
/// The store adds the peaks of each sync height that the client reaches and removes none on its
/// own. The client reads only the peaks of the current sync height, so without this a store
/// grows by one entry on every sync that advances. The store keeps the genesis peaks and the
/// peaks of the current sync height.
async fn prune_past_chain_anchors(client: &Client<ClientAuth>, sync_height: BlockNumber) {
    if let Err(err) = maybe_wrap_send(client.prune_chain_anchors(sync_height)).await {
        #[cfg(feature = "browser")]
        tracing::warn!(%err, %sync_height, "failed to prune past chain anchors after sync");
        #[cfg(feature = "nodejs")]
        eprintln!("failed to prune past chain anchors after sync at {sync_height}: {err}");
    }
}
